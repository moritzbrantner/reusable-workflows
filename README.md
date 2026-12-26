# Reusable GitHub Workflow Capabilities

This repository provides small GitHub Actions adapters plus the canonical workflow profiles used to normalize maintained repositories across the fleet.

It is the source of truth for GitHub workflow topology and reusable GitHub mechanics. It is **not** the source of truth for repository-owned validation semantics, product behavior, or local development commands.

The ownership boundary is:

1. `coding-agent-conventions` describes preferred repository behavior.
2. Repository-owned commands and `coding-tooling` implement deterministic checks locally.
3. Source workspaces may compose sibling repositories directly and remain usable without GitHub.
4. This repository defines the canonical workflow profile and reproduces selected checks or release operations on GitHub-hosted runners.
5. `platform-upgrader` reconciles maintained repositories to those profiles and `coding-tooling` reports profile drift.
6. Agent contracts, profilers, and orchestrators may consume results, but are not prerequisites for these workflows.

Maintained repositories select one canonical profile from `profiles/workflow-profiles.json` and enable only the roles they need. Extra workflow files require an explicit repository-local exception. See [WORKFLOW_PROFILES.md](WORKFLOW_PROFILES.md).

## Validation architecture

Keep three decisions separate:

1. A **validation capability** describes what is checked: linting, tests, E2E, accessibility, benchmarks, and so on.
2. A **validation tier/depth** composes deterministic capabilities into the confidence a repository wants, such as `fast`, `standard`, `deep`, or `release`.
3. A **repository lifecycle** decides when a tier runs: local handoff, pull request, `main`, nightly, release candidate, or stable release.

The preferred shape lets an agent and hosted CI run the same repository-owned command. GitHub workflows transport execution and evidence; they do not redefine repository semantics.

```text
local agent handoff -> fast
pull request        -> fast
main                -> broader confidence suite
nightly             -> expensive/deep checks
release candidate   -> qualify an exact commit/artifact
stable release      -> promote/deliver the same qualified artifact
```

Prefer qualifying and promoting an exact immutable candidate over a long-lived `develop -> nightly -> beta -> staging -> production` branch chain.

## Compatibility and capability releases

`workflow-standard-v1.3` is frozen for existing consumers. Its tag and `contracts/workflows.json` snapshot remain immutable. Do not publish `workflow-standard-v1.4` or build a monolithic `workflow-standard-v2`.

**Owner decision (2026-10-13): stable, independently versioned capability contracts.** Published capabilities retain compatible callable interfaces. Breaking changes require a separate versioned contract, migration guidance, and explicit consumer updates. The authoritative policy is in [CONTEXT.md](CONTEXT.md#compatibility-policy).

Pin consumers to an immutable, reviewed revision. The moving `main` branch is not a stability pin. Capability YAML remains the interface source; generated metadata describes the current interfaces.

## Source-first boundary

Hosted CI is not responsible for recreating every local source workspace. Local source development may use exact sibling sources, including private or intentionally unpublished packages. Publication is a later explicit concern:

```text
source development -> local validation -> done
                                      \
                                       -> optional qualification -> promotion -> delivery
```

## Current capabilities

### Default validation

- `command-validation.yml` — runtime-neutral adapter that checks out the repository, optionally runs one repository-owned setup command, then runs one repository-owned validation command. It emits no reusable validation receipt.
- `browser-command-validation.yml` — hosted browser runtime around one repository-owned command. It provides only GitHub-side mechanics: Bun/Node setup, dependency installation, Playwright browsers with their Linux packages (through `install-system-packages`) and a cached browser payload, optional Xvfb, optional verified restore of a `build-artifact.yml` artifact, and evidence upload. What gets checked (E2E, Storybook interaction, accessibility, visual, links) is the repository command's business, so the workflow has no per-test-kind inputs.
- `coding-tooling-validation.yml` — invokes `coding-tooling` directly for a declared operation/tier. Failed runs may upload reports or repository evidence for diagnosis, but those artifacts are never used to skip or validate a later run.
- `coding-tooling-score-history.yml` — persists descriptive score evidence while keeping score semantics in `coding-tooling`.
- `public-contract-validation.yml` — thin wrapper for canonical public-contract evidence transport.
- `environment-v1-canary.yml` — optionally checks whether the repository's environment-v1 setup command succeeds. It does not verify runner or environment identity.
- `build-artifact.yml` — ordinary-CI producer that checks out one exact source SHA and returns one source-bound artifact plus Execution Receipt v1. By default it builds and uploads normally; opt-in `reuse_across_runs` first resolves a still-retained artifact with the same exact build identity and returns its original `producer_run_id` without rerunning setup or the build. It has no release, promotion, or deployment authority.
- `runtime-evidence.yml` — exact-PR-base versus candidate profiling adapter. Pass newline-separated scenario paths and candidate workload files, a pinned runtime-profiler SHA, an optional repository-owned priming command, and an optional pinned Moonlight SHA. The default native mode captures, validates and scores both sides. The opt-in `browser: true` mode installs repository-pinned Playwright Chromium, runs consumer-owned correctness/build commands, serves each static site, and rejects non-comparable browser evidence; callers provide `browser_site_directory`, `browser_build_command`, optional acceptance commands, and extra artifact paths. Both modes retain exact-head evidence under caller-owned artifact names and leave performance interpretation to consumers. Its isolated profiler binary cache is revision/toolchain-specific, but GitHub PR cache scoping normally limits reuse to reruns of the same PR; cross-PR savings require a base-branch cache seed or separately published binary.

### Validation reuse

The reusable validation workflows run the repository-owned validation command for the revision being checked and do not reuse results. The former validation-impact and validation-evidence workflows were removed because they added routing and trust state without external consumers.

**Owner decision (2026-12-25): skip validation on `main` when the pull request already passed on the same files.** This ends the trial of `passed-before` that began in `asset-tooling` on 2026-12-23: any repository may use it. The decision of 2026-10-13 against a generic success-evidence framework ([docs/exact-head-artifact-dag.md](docs/exact-head-artifact-dag.md)) still holds for the reusable workflows themselves: this is one opt-in action, not a routing or evidence layer.

Measured over a week in 18 repositories, about a third of all CI minutes went to runs after a merge, most of them on files the pull request had just tested. `.github/actions/passed-before` avoids that for a whole run (`mode: tree`), for one job, or for the jobs of a matrix.

**A whole run after a merge.** One job asks, every other job waits for it, and `merge-ready` gets its name:

```yaml
jobs:
  tree:
    runs-on: ubuntu-latest
    permissions:
      actions: read
      contents: read
    outputs:
      hit: ${{ steps.passed.outputs.hit }}
      key: ${{ steps.passed.outputs.key }}
      run_url: ${{ steps.passed.outputs.run_url }}
    steps:
      - uses: actions/checkout@<sha>
        with:
          fetch-depth: 2
      - id: passed
        uses: moritzbrantner/reusable-workflows/.github/actions/passed-before@<commit-sha>
        with:
          mode: tree
  validate:
    needs: tree
    if: needs.tree.outputs.hit != 'true'
    # ...
  merge-ready:
    if: ${{ always() }}
    needs: [tree, validate]
    # ...
    steps:
      - uses: moritzbrantner/reusable-workflows/.github/actions/merge-ready@<commit-sha>
        with:
          needs: ${{ toJSON(needs) }}
          required: '["validate"]'
          passed-tree: tree
```

- **What counts as passed:** a finished, successful pull request run of the same workflow file on the same Git tree, in which every required job succeeded. A run that failed, was cancelled, came from a fork or skipped a required job never counts. The workflow file, its pins and its inputs are part of the tree.
- **Where pull requests leave out required jobs on purpose** (`allow-skipped`), name every job that the run after the merge would start in `passed-tree-required`. A pass is stored when those succeeded.
- **Only a branch that is up to date with its base leaves a pass.** Otherwise the merge result differs from the branch's head, and after the merge everything runs. The checkout needs `fetch-depth: 2` and no `ref`, to compare the two.
- **Pull requests are always validated in full.** So is a run on a schedule, by hand or again ("Re-run all jobs"), and any run where GitHub does not answer. A pass is valid for 7 days.
- **A merge queue's run validates in full** unless the workflow sets `merge_queue: "true"`. The same rules then apply to it: the queue's commit must have exactly the files the pull request passed on, so a branch behind the queue's base runs in full. Jobs that only the queue runs stay outside: do not give them the `if`.
- **What the jobs read from outside the repository** (a published build without a fixed version, the latest release of a tool) belongs in `extra`. Set `enabled` to `false` when it cannot be read.
- **`merge-ready` still reports** after the merge and accepts skipped jobs only on a hit, never failed or cancelled ones.
- **Deployments and publishing** stay outside: do not give them the `if`. Another workflow finds the run to take a result from with `mode: find` and `workflow: .github/workflows/<file>.yml`; the output is `run_id`, also on a re-run and a run started by hand. It checks out the commit in question first. With `artifact`, a run that no longer has that artifact is no hit; a workflow that publishes a report instead of making it again sets it on `mode: tree` too.
- **Caches that only `main` writes** go stale when `main` skips. Pull requests cannot replace them for each other. Such a repository also keys what the cache depends on with `mode: check`, stores that pass from full runs on `main`, and sets `enabled` of `mode: tree` to its `hit`. `caches` lists the key prefixes, so that `main` also runs in full after GitHub evicted one.

**One job.** The action lets one job skip its expensive steps when the exact content it reads has already passed:

```yaml
permissions:
  actions: read
  contents: read
steps:
  - uses: actions/checkout@<sha>
  - id: passed
    uses: moritzbrantner/reusable-workflows/.github/actions/passed-before@<commit-sha>
    with:
      check: unit-tests-${{ matrix.os }}
      paths: |
        .
        :(exclude)docs
      extra: ${{ matrix.shard }}
      enabled: ${{ github.event_name == 'pull_request' || github.event_name == 'push' }}
  - if: steps.passed.outputs.hit != 'true'
    run: bun test
  - if: steps.passed.outputs.hit != 'true'
    uses: moritzbrantner/reusable-workflows/.github/actions/passed-before@<commit-sha>
    with:
      mode: record
      key: ${{ steps.passed.outputs.key }}
```

- **The key is content, not a commit.** It hashes the blobs of the listed paths as git has them (`git ls-files -s`, so LFS pointers and submodule commits count), the check's name, the runner's OS, architecture and image, and `extra`. A pull request's merge result and the merge commit share a key when the files are the same; so does a later push that leaves the listed paths alone.
- **The job still runs and reports its own result**, so required check names stay as they are. Only the steps the caller guards are skipped, and the job's summary links the run that passed.
- **A pass is a small artifact** named after the key, kept for `retention_days` (7 by default). A skipped job does not renew it, so every check runs for real at least that often.
- **Nothing is skipped** on a re-run of a workflow, with `enabled: false` (use it for scheduled and manually requested full runs), when the artifacts cannot be listed, or when the only marker comes from a fork.
- **The caller owns the list of inputs.** A path that matches no tracked file fails the step, because a misspelt path would freeze the key. Anything the check reads that is not in the repository (an unpinned tool, a service) belongs in `extra` or is covered only by the retention limit and the full runs. If the list is incomplete the check stays green when it should not; when unsure, list `.`.
- **Trust.** A marker is accepted from any workflow run of the repository's own branches. Someone who can push a branch can therefore store a marker, which is the same trust as editing the workflow on that branch.

**Leaving a job out before it waits for a runner (owner decision, 2026-12-24).** A skipped job still waits for a runner to say so; in `asset-tooling` jobs waited 5 to 32 minutes for one. Where one job plans a matrix for the others, `mode: filter` takes the entries that already passed out of that matrix:

```yaml
plan:
  outputs:
    jobs: ${{ steps.passed.outputs.matrix }}
    any: ${{ steps.passed.outputs.remaining != '0' }}
  steps:
    - id: plan
      run: ... # writes jobs={"include":[{"name":"kits","inputs":"<digest>",...}]}
    - id: passed
      uses: moritzbrantner/reusable-workflows/.github/actions/passed-before@<commit-sha>
      with:
        mode: filter
        matrix: ${{ steps.plan.outputs.jobs }}
        check: unit-tests-
        enabled: ${{ github.event_name == 'pull_request' || github.event_name == 'push' }}
tests:
  needs: plan
  if: needs.plan.outputs.any == 'true'
  strategy:
    matrix: ${{ fromJSON(needs.plan.outputs.jobs) }}
```

- **Each entry is asked for under its job's own key:** `check` followed by the entry's `name`, with the entry's `inputs` as `extra` (`name_key` and `extra_key` name other fields). The job keeps its own check and record steps unchanged; they are what stores the marker.
- **Only jobs on the planning job's runner image can match**, because the key carries the platform of the job that computes it. Entries for other platforms stay in the matrix and look for themselves. For the same reason a new runner image reaches a left-out job only when the planning job runs on it too, or when the marker expires.
- **Stays in the matrix:** an entry without a digest, everything on a re-run or with `enabled: false`, and everything after the first request that fails.
- **A left-out job reports nothing**, so nothing may require it by name: gate the merge on a job that reads the plan. The planning job's summary lists what was left out and links the runs that passed.
- **An emptied matrix** has `remaining` 0, and a job must not start on it.

### Ratchets

`.github/actions/ratchet` fails a pull request in which fewer tests ran and passed, or more were skipped, than on the default branch. It is one step after `merge-ready`, tightens by itself and has one deliberate way back. See [its README](.github/actions/ratchet/README.md).

### Canonical profile composition

Reusable capabilities remain independently callable, but maintained fleet repositories should normally expose only the canonical caller files selected by their workflow profile: `validate.yml`, plus the profile's explicitly enabled `pages.yml`, `evidence.yml`, `publish.yml`, `deploy.yml`, or `release.yml` roles. Prefer adding jobs or matrices inside those callers over creating another top-level workflow file.

For repositories where Pages is an important application surface, `validate.yml` should produce the Pages artifact on pull requests and `main`. Use `build-artifact.yml` when the artifact needs to feed multiple hosted checks or a later workflow. The `pages.yml` role should normally wait for successful `main` validation, resolve/reuse that exact source-bound artifact, and pass it to `deploy-pages.yml` without reinstalling dependencies or rebuilding. This keeps Pages verification in the ordinary completion gate while making deployment a thin delivery step.

### Specialized / transitional validation

- `integration-validation.yml`
- `e2e-validation.yml`
- `storybook-validation.yml`
- `link-validation.yml`
- `performance-validation.yml`

These remain callable for existing consumers. Prefer repository or `coding-tooling` semantics through the core adapters for new architecture.

Browser-backed checks migrate to `browser-command-validation.yml` by moving the semantic command slots into one repository script:

| Specialized workflow       | Its semantic inputs                                                                                  | Becomes                                                           |
| -------------------------- | ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `e2e-validation.yml`       | `build_command`, `pre_command`, `e2e_command`, `post_command`, `install_playwright*`, `install_xvfb` | `command: bun run test:e2e`, `playwright_browsers`, `xvfb`        |
| `storybook-validation.yml` | `storybook_build_command`, `storybook_test_command`, `accessibility_command`, `visual_command`       | one script that builds Storybook and runs those checks in order   |
| `link-validation.yml`      | `start_command`, `link_check_url`, `link_check_command`                                              | one script that crawls the built site (`playwright_browsers: ""`) |

Prebuilt artifact coordinates keep their names, so jobs that consume a `build-artifact.yml` output move over unchanged. This repository's own `validate.yml` runs its E2E, Storybook and link checks this way (`test:e2e:dist`, `test:storybook:dist`, `test:links:dist`).

### Release qualification and promotion

- `release-qualification.yml` — qualifies one exact consumer SHA, runs repository-owned qualification/build commands, uploads the candidate once, and emits exact-source provenance plus Execution Receipt v1. It accepts one optional opaque `build_token`, exposed only to the build command as `RELEASE_BUILD_TOKEN`; this supports credentialed remote builders without teaching the generic capability about Expo, registries, or another product-specific service.
- `artifact-promotion.yml` — promotes by immutable reference. It consumes a successful qualification receipt, resolves the original GitHub artifact, verifies its archive digest and signed exact-source provenance, and emits a new promotion receipt. It does not rebuild, repack, or publish the candidate.

Qualification does not make the release decision. Promotion records that a previously qualified candidate was selected; it still does not deliver the candidate. Cross-run ordinary-CI reuse is deliberately not applied implicitly to `release-qualification.yml`; qualification remains an explicit lifecycle operation and promotion is the reuse-by-reference boundary for qualified candidates.

### Delivery

- `deploy-qualified-pages.yml` — consumes a successful promotion receipt, re-verifies the original qualified Pages artifact and signer provenance, then deploys it without checkout, dependency installation, or rebuilding.
- `deliver-qualified-expo-stores.yml` — terminal Expo store delivery. It consumes a successful promotion receipt, re-verifies the original qualified archive and `release-qualification.yml` provenance, safely extracts one `mobile-release.json`, verifies the recorded `.ipa` and `.aab` SHA-256 digests, checks out the exact source only to read app-owned `eas.json`, and submits the exact binaries with `eas submit --path`. It never uses `--latest` and never rebuilds. The caller supplies the app-owned EAS Submit profile and an Expo token; TestFlight/Play tracks and final public-release policy remain outside this capability.
- `deploy-pages.yml` — existing build-and-deploy Pages convenience workflow retained for compatibility/transitional callers.

`package-publish.yml` (npm/Cargo publication) is retired on `main`: npm publishing is paused. Owner packages are consumed as commit-pinned git dependencies (`git+https://github.com/moritzbrantner/<repo>.git#<sha>`) with a self-installing `prepare` build. Callers pinned to `workflow-standard-v1.2`/`v1.3` tags or SHAs keep resolving the old file; do not add new callers.

A mobile qualified artifact for `deliver-qualified-expo-stores.yml` must contain exactly one `mobile-release.json` with `schemaVersion: 1`, the exact source SHA, build profile, exact EAS CLI version, and one iOS plus one Android entry. Each platform entry records its EAS Build ID, relative binary path, app version/build version, and SHA-256 digest. Store delivery re-hashes the binaries before submission.

### Specialized / legacy lifecycle and release support

- `external-pull.yml` — notify an external deployment host.
- `release-template.yml` — repository-specific release skeleton. It no longer wires `NPM_TOKEN`/`node_auth_token` or requests `packages`/`id-token` write; do not use it for npm publishing.
- `stage-validation.yml` — legacy support for consumers that already select commands from a stage/branch model.
- `promote-branches.yml` — exact-tested-SHA branch promotion for consumers that genuinely need promotion branches.

`promote-branches.yml` uses only the built-in `GITHUB_TOKEN`. The caller job must explicitly grant `contents: write` and `actions: write`; reusable workflows cannot elevate the caller's token permissions. Branch protection must permit this promotion. Workflow files under `.github/workflows` must already match the tested commit on the target branch: the token cannot push workflow-file changes, so preflight rejects that diff before promotion. Synchronize those files through the repository's normal reviewed workflow first.

```yaml
jobs:
  promote:
    permissions:
      contents: write
      actions: write
    uses: moritzbrantner/reusable-workflows/.github/workflows/promote-branches.yml@15e2a80f13e16d29e432ab761891b5d520622360
    with:
      source_branch: staging
      target_branch: production
      tested_sha: ${{ github.sha }}
      dispatch_workflows: deploy.yml
```

Pushes with this token do not start push-triggered workflows. Each optional `dispatch_workflows` entry must exist on the repository default branch and support `workflow_dispatch` on both the default and target branches, with a default for every required input; this interface supplies no input values. A failed dispatch emits a warning and continues with the remaining workflows after the promotion has completed.

### Compatibility only

- `validate-repo.yml` — combined scaffold-v2 compatibility workflow. Do not adopt it in new repositories. A repository that calls it more than once with `cache_cargo` sets a different `cargo_cache_key` on each call; otherwise the calls share one Cargo cache and only the first to finish stores it.
- `fast-validation.yml` — Node/Bun convenience adapter retained with a stable interface for existing callers. New callers use `command-validation.yml`, the single preferred generic adapter.

`contracts/capability-classes.json` is the machine-readable form of these classes. Specialized, legacy and compatibility workflows have frozen input and secret sets there: new validation semantics go behind a repository command or `coding-tooling`, and growing one of those interfaces requires a deliberate edit to that file.

Repository-local `validate.yml` (including its conditional smoke jobs) and `deploy-docs-pages.yml` exercise this repository itself; they are not part of the reusable API.

## Generic validation usage

A generic consumer can delegate to one repository-owned command. The SHA below illustrates an immutable reference; select and validate the compatible capability revision for your consumer:

```yaml
jobs:
  fast:
    permissions:
      contents: read
    uses: moritzbrantner/reusable-workflows/.github/workflows/command-validation.yml@15e2a80f13e16d29e432ab761891b5d520622360
    with:
      setup_command: bun install --frozen-lockfile
      command: bun run validate:fast
```

For repositories using `coding-tooling`, prefer `coding-tooling-validation.yml` so hosted execution delegates to the same semantic interface used locally.

Validation results are not reused across source changes. If a repository needs validation, the hosted adapter runs the repository-owned command for that revision.

`build-artifact.yml` is intentionally separate from validation semantics. A caller supplies an exact source SHA, a stable artifact key, preparation if needed, the one build command, and the paths to preserve. Its deterministic identity covers those coordinates plus the runner identity. With `reuse_across_runs: true`, the workflow searches retained build receipts for that identity, verifies the full receipt/source/run/artifact coordinates, and skips setup/build/upload only on a proven hit. Lookup or verification uncertainty falls back to a normal build. Callers that enable reuse must pass the returned `producer_run_id` together with artifact name, digest, receipt name, source SHA, artifact key, and identity digest to downstream consumers rather than assuming `github.run_id`.

## Immutable release usage

The generic lifecycle is:

```text
exact source SHA
    |
release-qualification.yml
    |  build once + SHA-256 + signed exact-source provenance
    v
qualified artifact
    |
artifact-promotion.yml
    |  verify by reference; no rebuild/repack
    v
promoted reference
    |
terminal delivery capability
```

For Expo apps, the repository-owned build command may translate `RELEASE_BUILD_TOKEN` into the credential expected by its remote build provider, but that mapping stays inside the consumer. The resulting `mobile-release.json` is part of the qualified artifact and binds the remote build IDs to the downloaded `.ipa`/`.aab` digests.

A caller then invokes `deliver-qualified-expo-stores.yml` with the promotion run/receipt coordinates, the repository's `submit_profile`, and `expo_token`. Delivery installs only the exact requested `eas-cli` version and submits the already-qualified binary files by path.

Do not use this capability to make a hidden production decision. A generated app should normally begin with a TestFlight/Google Play internal profile. An Android production profile can remain draft or staged until an outer lifecycle decision authorizes exposure; Apple public App Store release remains an App Store Connect lifecycle decision after TestFlight/submission evidence is clean.

## Environment-v1 canary

`environment-v1-canary.yml` runs the repository-standard `bash scripts/codex-environment.sh setup` entrypoint as an optional smoke test. Its former evidence outputs are empty for compatibility; success means only that setup returned successfully.

## Contracts and generated metadata

Workflow YAML is the source of truth for current capability interfaces. `contracts/workflows.json` is only the frozen v1.3 compatibility snapshot.

`contracts/execution-receipt-v1.schema.json` defines the shared execution/evidence transport envelope. `contracts/artifact-provenance-v1.schema.json` defines exact-source artifact provenance for qualified candidates.

Generate current capability metadata with:

```bash
bun run contracts:generate
```

Validate interfaces and architecture with:

```bash
bun run validate:contracts
```

## Caller-owned concerns

Keep these in the caller or consumer repository rather than growing reusable workflow inputs. The workflow profile still bounds which top-level caller files exist:

- concurrency policy;
- semantic validation tiers and commands;
- source-workspace layout;
- local-only dependency resolution;
- profiler thresholds and benchmark interpretation;
- release authorization;
- application/store identity and metadata;
- EAS build/submit profiles, TestFlight groups, Play tracks/rollout policy, and final production exposure;
- agent/orchestrator behavior.

Reusable workflows own GitHub-specific mechanics: exact checkout, bounded command execution, permissions, provenance/evidence transport, immutable-artifact verification, and terminal delivery APIs where the capability is explicitly scoped.

## Dependency updates and toolchains

Dependency automation is separate from workflow architecture. Dependabot or Renovate may propose updates while repository-owned validation decides whether they are acceptable.

Toolchains track the latest stable release (owner decision 2026-10-23). Every `bun_version` input defaults to `latest` (omit it rather than passing an exact version), and `rust_toolchain` should be `stable`. Repositories declare no Bun version at all (BUN-001, owner decision 2026-11-23): no `packageManager` in `package.json`, and every `setup-bun` step here names `bun-version` explicitly, so a caller's leftover `packageManager` is never read as a pin. An explicit `bun_version` from a caller still wins. A `rust-toolchain.toml` declaration is a minimum, not a CI pin, and coding-tooling conformance does not fail on a declared-versus-installed difference.

## Repository validation

For this repository:

```bash
bun install --frozen-lockfile
bun run validate:fast
```

`validate.yml` keeps pull requests deliberately small: the fast semantic gate, workflow syntax, and the deployable Pages artifact are the default blockers. Browser, link, Storybook, and performance lanes run after merge on `main`, by manual dispatch, or when a pull request explicitly carries the matching `ci:*` label. The Pages artifact enables exact-source deployment reuse; ordinary validation results are still not reused across revisions.

The conditional smoke jobs in `validate.yml` dogfood the generic command/public-contract/build-artifact/reuse/release-qualification/promotion path. Branch pushes do not run a duplicate smoke suite when a pull request already provides the PR smoke boundary; push smoke is reserved for `main`. The repository's ordinary `validate.yml` now produces the reference Pages artifact for every pull request and `main`; `deploy-docs-pages.yml` resolves/reuses the successful `main` artifact and deploys it without rebuilding. Release qualification/promotion remains covered by these smoke jobs for consumers that genuinely need an immutable release lifecycle. Credentialed Expo store delivery remains consumer-canary-only because this repository does not own a real App Store/Google Play product or store credentials.

### Final merge check

`.github/actions/merge-ready` evaluates results without rerunning validation or querying other runs. Keep one caller job named `merge-ready`, use `if: always()`, and put every required validation in its direct `needs`. Pin the action to a full commit SHA:

```yaml
merge-ready:
  name: merge-ready
  if: ${{ always() }}
  needs: [validate]
  runs-on: ubuntu-latest
  permissions: {}
  steps:
    - uses: moritzbrantner/reusable-workflows/.github/actions/merge-ready@<commit-sha>
      with:
        needs: ${{ toJSON(needs) }}
        required: '["validate"]'
```

`required` is a non-empty JSON array of job IDs. Missing, failed, cancelled, unknown, or unexpectedly skipped required results fail. Dependencies omitted from `required` are explicitly optional. `allow-skipped` permits only `skipped`, never missing, failure, or cancellation; compute it from the same explicit scope conditions that select validation. For docs-only exceptions, require the successful scope-classification job and permit validation skips only when its output proves docs-only. Never derive exceptions from a failed dependency or from its result being `skipped`.

The caller must run on every relevant PR without workflow-level path filters. Consolidate existing conditional validation into that caller where needed, preserving its scope and test commands. Deployment-only jobs do not belong in the merge gate. `needs` binds results to the current run and source revision; do not aggregate by check name across heads. Check GitHub's observed job names and source before requiring exactly `merge-ready` from GitHub Actions (app ID 15368). Preserve unrelated protections, review policy, and force-push/deletion restrictions. Enable repository auto-merge and opt into Renovate platform auto-merge only after the required gate is observed and enforced. Do not enable native automerge globally while unprotected consumers remain.
