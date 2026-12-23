#!/usr/bin/env bash
# passed-before: skip a check when the exact content it reads has already passed in this repository.
#
#   check   prints the key of the check's inputs and whether a marker for that key exists
#   record  prepares the marker file that the action uploads after the check passed for real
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

# Prints "<run id> <created at>" of the newest marker that is still retained and was uploaded by a run of this
# repository's own branches, or nothing. A run from a fork may name its artifacts as it likes, so it is never
# trusted. Any failure to ask is a miss: the check then simply runs.
lookup() {
  local name=$1 response
  if ! command -v jq >/dev/null 2>&1; then
    echo "::warning::passed-before: jq is not installed, so earlier results cannot be read; running the check." >&2
    return 0
  fi
  if ! response=$(curl --fail --silent --show-error --max-time 30 --retry 2 --retry-max-time 60 \
    -H "Authorization: Bearer ${GH_TOKEN:-}" \
    -H "Accept: application/vnd.github+json" \
    -H "X-GitHub-Api-Version: 2022-11-28" \
    "${GITHUB_API_URL:-https://api.github.com}/repos/${GITHUB_REPOSITORY}/actions/artifacts?name=${name}&per_page=30"); then
    echo "::warning::passed-before: could not list artifacts (does the job grant 'actions: read'?); running the check." >&2
    return 0
  fi
  jq -r --arg repository "${GITHUB_REPOSITORY_ID:-}" --arg name "$name" '
    [.artifacts[]?
      | select(.name == $name and .expired == false)
      | select((.workflow_run.repository_id | tostring) == $repository)
      | select((.workflow_run.head_repository_id | tostring) == $repository)]
    | sort_by(.created_at) | last
    | if . then "\(.workflow_run.id) \(.created_at)" else empty end' <<<"$response" || {
    echo "::warning::passed-before: could not read the artifact list; running the check." >&2
    return 0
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

  found=$(lookup "$name")
  if [[ -z "$found" ]]; then
    echo "passed-before: no earlier pass for $name; the check runs."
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

case "${1:-}" in
key) key ;;
check) check ;;
record) record ;;
*) fail "mode must be 'check' or 'record', got '${1:-}'." ;;
esac
