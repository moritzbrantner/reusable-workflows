#!/usr/bin/env bash
# passed-before: skip a check when the exact content it reads has already passed in this repository.
#
#   check   prints the key of the check's inputs and whether a marker for that key exists
#   record  prepares the marker file that the action uploads after the check passed for real
#   filter  takes the jobs of a matrix that already passed out of it, so they never wait for a runner
#   tree    tells a run after a merge whether a pull request's run passed on the whole same tree
#   find    names that run for a job that only takes a result from it and skips nothing
#
# The key covers content, not commits: the blobs of the listed paths as git has them, the check's name, the runner
# platform and any extra text the caller mixes in. A pull request's merge result and the merge commit that follows
# share a key when the files are the same, and so does a second push that leaves the listed paths alone.
set -euo pipefail

fail() {
  echo "::error::passed-before: $*" >&2
  exit 2
}

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum | cut -d' ' -f1
  else
    shasum -a 256 | cut -d' ' -f1
  fi
}

output() {
  echo "$1=$2" >>"$GITHUB_OUTPUT"
}

# The check's name as part of an artifact name: lower case, digits and dashes, at most 60 characters.
slug() {
  printf '%s' "$1" | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9' '-' | sed -e 's/--*/-/g' -e 's/^-//' -e 's/-$//' | cut -c1-60
}

is_exclusion() {
  case "$1" in
  ':!'* | ':^'* | ':(exclude'*) return 0 ;;
  *) return 1 ;;
  esac
}

# Prints the marker's name for the configured check. Every listed path has to match a tracked file: a misspelt
# path would otherwise leave the key constant, and the check would stay skipped whatever changed.
key() {
  local name specs=() includes=0 line
  name=$(slug "${PASSED_CHECK:-}")
  [[ -n "$name" ]] || fail "check must name the check with at least one letter or digit."

  while IFS= read -r line; do
    line="${line#"${line%%[![:space:]]*}"}"
    line="${line%"${line##*[![:space:]]}"}"
    [[ -z "$line" || "$line" == '#'* ]] && continue
    specs+=("$line")
    if ! is_exclusion "$line"; then
      includes=$((includes + 1))
      [[ -n "$(git ls-files -- "$line" | head -n 1)" ]] || fail "path '$line' matches no tracked file."
    fi
  done <<<"${PASSED_PATHS:-}"

  if ((${#specs[@]} > 0 && includes == 0)); then
    fail "paths lists only exclusions; name at least one path the check reads."
  fi
  if ((${#specs[@]} == 0)) && [[ -z "${PASSED_EXTRA:-}" ]]; then
    fail "nothing to key on: give paths, extra or both."
  fi

  local digest
  digest=$(
    {
      printf 'passed-before v1\0%s\0%s\0%s\0%s\0%s\0' \
        "$name" "${RUNNER_OS:-}" "${RUNNER_ARCH:-}" "${ImageOS:-}" "${PASSED_EXTRA:-}"
      if ((${#specs[@]} > 0)); then
        git ls-files -s -z -- "${specs[@]}"
      fi
    } | sha256
  )
  [[ "$digest" =~ ^[0-9a-f]{64}$ ]] || fail "could not hash the check's inputs."
  echo "passed-$name-$digest"
}

request() {
  curl --fail --silent --show-error --max-time 30 --retry 2 --retry-max-time 60 \
    -H "Authorization: Bearer ${GH_TOKEN:-}" \
    -H "Accept: application/vnd.github+json" \
    -H "X-GitHub-Api-Version: 2022-11-28" \
    "${GITHUB_API_URL:-https://api.github.com}/repos/${GITHUB_REPOSITORY}/$1"
}

# Prints "<run id> <created at>" of the newest marker that is still retained and was uploaded by a run of this
# repository's own branches, or nothing. A run from a fork may name its artifacts as it likes, so it is never
# trusted. Any failure to ask prints nothing and returns 3: the caller treats it as a miss, so the check simply runs.
lookup() {
  local name=$1 response
  if ! command -v jq >/dev/null 2>&1; then
    echo "::warning::passed-before: jq is not installed, so earlier results cannot be read; running the check." >&2
    return 3
  fi
  if ! response=$(request "actions/artifacts?name=${name}&per_page=30"); then
    echo "::warning::passed-before: could not list artifacts (does the job grant 'actions: read'?); running the check." >&2
    return 3
  fi
  jq -r --arg repository "${GITHUB_REPOSITORY_ID:-}" --arg name "$name" '
    [.artifacts[]?
      | select(.name == $name and .expired == false)
      | select((.workflow_run.repository_id | tostring) == $repository)
      | select((.workflow_run.head_repository_id | tostring) == $repository)]
    | sort_by(.created_at) | last
    | if . then "\(.workflow_run.id) \(.created_at)" else empty end' <<<"$response" || {
    echo "::warning::passed-before: could not read the artifact list; running the check." >&2
    return 3
  }
}

check() {
  local name found run created url
  name=$(key)
  output key "$name"
  output hit false
  output run_url ""

  if [[ "${PASSED_ENABLED:-true}" != "true" ]]; then
    echo "passed-before: lookup is switched off for this run; the check runs. Key: $name"
    return 0
  fi
  if [[ "${GITHUB_RUN_ATTEMPT:-1}" != "1" ]]; then
    echo "passed-before: this is a re-run (attempt $GITHUB_RUN_ATTEMPT), so the check runs again. Key: $name"
    return 0
  fi

  found=$(lookup "$name") || found=""
  if [[ -z "$found" ]]; then
    echo "passed-before: no earlier pass for $name; the check runs."
    return 0
  fi
  if ! cached; then
    return 0
  fi
  run=${found%% *}
  created=${found#* }
  url="${GITHUB_SERVER_URL:-https://github.com}/${GITHUB_REPOSITORY}/actions/runs/${run}"
  {
    echo "hit=true"
    echo "run_url=$url"
  } >>"$GITHUB_OUTPUT"
  # record reads this, so a skipped check never renews its own marker and the marker still expires.
  echo "PASSED_BEFORE_HIT_${name##*-}=true" >>"$GITHUB_ENV"
  echo "::notice::passed-before: '${PASSED_CHECK}' already passed on the same inputs on ${created} (${url}); skipping it."
  if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
    echo "**${PASSED_CHECK}** skipped: the same inputs passed on ${created} in [run ${run}](${url})." >>"$GITHUB_STEP_SUMMARY"
  fi
}

# Whether this ref still holds a cache for each listed key prefix. The marker of a check that also fills caches
# outlives them when GitHub evicts one; the check has to run again then.
cached() {
  local prefix count
  while read -r prefix; do
    [[ -n "$prefix" ]] || continue
    count=$(request "actions/caches?key=${prefix}&ref=${GITHUB_REF:-}&per_page=1" | jq -r '.total_count') || count=""
    if [[ ! "$count" =~ ^[1-9][0-9]*$ ]]; then
      echo "passed-before: no cache '$prefix' was found on ${GITHUB_REF:-this ref}; the check runs."
      return 1
    fi
  done <<<"${PASSED_CACHES:-}"
}

record() {
  local name=${PASSED_KEY:-} hit directory
  [[ "$name" =~ ^passed-[a-z0-9-]+-[0-9a-f]{64}$ ]] || fail "key must be the key output of the check step, got '$name'."
  hit="PASSED_BEFORE_HIT_${name##*-}"
  if [[ "${!hit:-}" == "true" ]]; then
    echo "passed-before: the check was skipped in this job, so the earlier marker is kept as it is."
    output record false
    return 0
  fi
  directory="${RUNNER_TEMP:?}/passed-before/$name"
  mkdir -p "$directory"
  {
    echo "key=$name"
    echo "repository=${GITHUB_REPOSITORY:-}"
    echo "run=${GITHUB_RUN_ID:-}"
    echo "attempt=${GITHUB_RUN_ATTEMPT:-}"
    echo "job=${GITHUB_JOB:-}"
    echo "sha=${GITHUB_SHA:-}"
    echo "event=${GITHUB_EVENT_NAME:-}"
    echo "recorded=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  } >"$directory/passed.txt"
  output record true
  output path "$directory/passed.txt"
}

# Whether a pull request's run passed on the whole tree of this run, with the same workflow file.
#
# A pull request's run only gets the key; merge-ready stores the marker once every required job succeeded. Some jobs
# test the merge result and some the branch's head, and the workflow itself comes from the merge result, so there is a
# key only if both are the same tree, which is the case for a branch that is up to date.
# A push, or a run that another workflow's end started, gets the answer, and so does a merge queue's run where the
# caller asks for it: the queue is the last run before the merge, so that is not the default. Everything else
# validates in full.
#
# `find` asks the same for a job that takes a result from that run, such as a report to publish. Nothing is skipped
# on its answer, so it also answers a re-run and a run started by hand.
tree() {
  local mode=$1 event=${GITHUB_EVENT_NAME:-} workflow=${PASSED_WORKFLOW:-} tree head tested name found run created url
  output key ""
  output hit false
  output run_id ""
  output run_url ""

  if [[ -z "$workflow" ]]; then
    workflow=${GITHUB_WORKFLOW_REF:-}
    workflow=${workflow%%@*}
    workflow=${workflow#"${GITHUB_REPOSITORY:-}/"}
  fi
  [[ "$workflow" == .github/workflows/* ]] || fail "workflow must be a path under .github/workflows, got '$workflow'."

  tree=$(git rev-parse --verify --quiet 'HEAD^{tree}') || fail "the job needs a checkout of the repository."
  name=$(PASSED_CHECK="tree $workflow" PASSED_PATHS="" PASSED_EXTRA="$workflow $tree ${PASSED_EXTRA:-}" key)

  if [[ "$mode" == tree && "$event" == pull_request ]]; then
    if [[ "$(git rev-parse HEAD)" != "${GITHUB_SHA:-}" ]]; then
      echo "::warning::passed-before: check out the pull request's merge result (no 'ref') for mode tree; this pass will not be reused."
      return 0
    fi
    head=$(jq -r '.pull_request.head.sha // ""' "${GITHUB_EVENT_PATH:?}" 2>/dev/null) || head=""
    tested=$(git rev-parse --verify --quiet "${head:-missing}^{tree}") || tested=""
    if [[ -z "$tested" ]]; then
      echo "::warning::passed-before: the pull request's head is not in the checkout (set 'fetch-depth: 2'); this pass will not be reused."
    elif [[ "$tested" != "$tree" ]]; then
      echo "passed-before: the branch is behind its base, so a merge leaves another tree; this pass will not be reused."
    else
      output key "$name"
      echo "passed-before: this run validates tree $tree."
    fi
    return 0
  fi

  if [[ "$mode" == tree ]]; then
    case "$event:${PASSED_MERGE_QUEUE:-false}" in
    push:* | workflow_run:* | merge_group:true) ;;
    *)
      echo "passed-before: a run started by '$event' validates in full."
      return 0
      ;;
    esac
  fi
  if [[ "${PASSED_ENABLED:-true}" != "true" ]]; then
    echo "passed-before: lookup is switched off for this run; everything runs."
    return 0
  fi
  if [[ "$mode" == tree && "${GITHUB_RUN_ATTEMPT:-1}" != "1" ]]; then
    echo "passed-before: this is a re-run (attempt $GITHUB_RUN_ATTEMPT), so everything runs."
    return 0
  fi

  found=$(lookup "$name") || found=""
  if [[ -z "$found" ]]; then
    echo "passed-before: no pull request run passed on tree $tree; everything runs."
    return 0
  fi
  run=${found%% *}
  created=${found#* }
  if ! validated "$run" "$workflow"; then
    echo "passed-before: run $run is not a successful pull request run of $workflow; everything runs."
    return 0
  fi
  if ! holds "$run"; then
    echo "passed-before: run $run no longer has the artifact '$PASSED_ARTIFACT'; everything runs."
    return 0
  fi
  url="${GITHUB_SERVER_URL:-https://github.com}/${GITHUB_REPOSITORY}/actions/runs/${run}"
  [[ "$mode" == find ]] || output key "$name"
  output hit true
  output run_id "$run"
  output run_url "$url"
  if [[ "$mode" == find ]]; then
    echo "passed-before: tree ${tree} passed in a pull request on ${created} (${url})."
    return 0
  fi
  echo "::notice::passed-before: tree ${tree} already passed in a pull request on ${created} (${url}); it is not validated again."
  if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
    echo "Not validated again: the same files passed on ${created} in [run ${run}](${url})." >>"$GITHUB_STEP_SUMMARY"
  fi
}

# Whether a run is a finished, successful pull request run of the workflow. The marker is stored by the run's last
# job, so a merge right after it can find the run seconds before it ends; that is waited for, briefly.
validated() {
  local run=$1 workflow=$2 response state try
  for try in 1 2 3 4; do
    response=$(request "actions/runs/$run") || return 1
    state=$(jq -r --arg workflow "$workflow" '
      if .event != "pull_request" or (.path | split("@")[0]) != $workflow then "other"
      elif .status != "completed" then "running"
      else .conclusion end' <<<"$response") || return 1
    [[ "$state" == running ]] || break
    ((try == 4)) || sleep "${PASSED_WAIT:-10}"
  done
  [[ "$state" == success ]]
}

# Whether a run still has the artifact the caller takes from it, if it names one.
holds() {
  local count
  [[ -n "${PASSED_ARTIFACT:-}" ]] || return 0
  count=$(request "actions/runs/$1/artifacts?name=${PASSED_ARTIFACT}" |
    jq -r '[.artifacts[]? | select(.expired == false)] | length') || return 1
  [[ "$count" =~ ^[1-9][0-9]*$ ]]
}

# Takes the jobs whose inputs already passed out of a matrix, before any of them waits for a runner. An entry of
# the matrix's `include` list is one job: its check is PASSED_CHECK followed by the entry's name, and its extra text
# is the entry's own digest, exactly as that job's check step is configured. The key carries this job's runner
# platform, so only jobs on the same runner image as the planning job can match; the others stay in the matrix and
# look for themselves. An entry without a digest of its own has nothing to key on and stays as well.
filter() {
  local matrix=${PASSED_MATRIX:-} prefix=${PASSED_CHECK:-}
  local name_key=${PASSED_NAME_KEY:-name} extra_key=${PASSED_EXTRA_KEY:-inputs}
  local entry name extra marker found run created url kept="" skipped="" asking=true kept_json skipped_json

  if ! command -v jq >/dev/null 2>&1; then
    echo "::warning::passed-before: jq is not installed, so the matrix is left as it is." >&2
    output matrix "$(printf '%s' "$matrix" | tr -d '\n')"
    output remaining ""
    output skipped "[]"
    return 0
  fi
  jq -e 'type == "object" and (.include | type == "array")' >/dev/null 2>&1 <<<"$matrix" ||
    fail "matrix must be a JSON object with an 'include' list."

  if [[ "${PASSED_ENABLED:-true}" != "true" ]]; then
    echo "passed-before: lookup is switched off for this run; every job stays in the matrix."
    asking=false
  elif [[ "${GITHUB_RUN_ATTEMPT:-1}" != "1" ]]; then
    echo "passed-before: this is a re-run (attempt $GITHUB_RUN_ATTEMPT), so every job stays in the matrix."
    asking=false
  fi

  while IFS= read -r entry <&3; do
    name=$(jq -r --arg key "$name_key" '.[$key] // "" | tostring' <<<"$entry")
    [[ -n "$name" ]] || fail "every matrix entry needs '$name_key' to name its check."
    extra=$(jq -r --arg key "$extra_key" '.[$key] // "" | tostring' <<<"$entry")
    found=""
    if [[ "$asking" == true && -n "$extra" ]]; then
      marker=$(PASSED_CHECK="$prefix$name" PASSED_EXTRA="$extra" key)
      # One failed request ends the asking: a planning job must not wait out a time limit per entry.
      if ! found=$(lookup "$marker"); then
        asking=false
        found=""
        echo "::warning::passed-before: stopped looking after a failed request; the remaining jobs stay in the matrix." >&2
      fi
    fi
    if [[ -z "$found" ]]; then
      kept+="$entry"$'\n'
      continue
    fi
    run=${found%% *}
    created=${found#* }
    url="${GITHUB_SERVER_URL:-https://github.com}/${GITHUB_REPOSITORY}/actions/runs/${run}"
    skipped+="$(jq -c -n --arg name "$name" --arg run_url "$url" --arg created "$created" \
      '{name: $name, run_url: $run_url, created: $created}')"$'\n'
    echo "::notice::passed-before: '${prefix}${name}' already passed on the same inputs on ${created} (${url}); it is left out of this run."
  done 3< <(jq -c '.include[]' <<<"$matrix")

  kept_json=$(jq -c -s '.' <<<"$kept")
  skipped_json=$(jq -c -s '.' <<<"$skipped")
  output matrix "$(jq -c --argjson include "$kept_json" '.include = $include' <<<"$matrix")"
  output remaining "$(jq 'length' <<<"$kept_json")"
  output skipped "$skipped_json"
  if [[ -n "${GITHUB_STEP_SUMMARY:-}" && "$skipped_json" != "[]" ]]; then
    {
      echo "**Left out, because the same inputs already passed:**"
      echo
      jq -r --arg prefix "$prefix" '.[] | "- \($prefix)\(.name): passed on \(.created) in [this run](\(.run_url))"' <<<"$skipped_json"
    } >>"$GITHUB_STEP_SUMMARY"
  fi
}

case "${1:-}" in
key) key ;;
check) check ;;
record) record ;;
filter) filter ;;
tree | find) tree "$1" ;;
*) fail "mode must be 'check', 'record', 'filter', 'tree' or 'find', got '${1:-}'." ;;
esac
