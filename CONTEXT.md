# Workflow Capability Context

This repository owns optional GitHub Actions adapter capabilities. It does not own the development model of consumer repositories.

## Language

**Workflow Capability**  
A callable `.github/workflows/*.yml` unit that provides one GitHub-hosted responsibility. Capabilities are independently adoptable and should not require a repository to adopt a larger workflow family.

**Caller Workflow**  
A repository-local workflow that invokes a Workflow Capability with `jobs.<id>.uses`.

**Consumer Repository**  
A repository that chooses to invoke one or more Workflow Capabilities.

**Repository-owned validation**  
Commands, configuration, and deterministic tooling that define what a repository considers valid. These should work locally without requiring this repository or an orchestrator.

**Validation Capability**  
A semantic check such as linting, tests, E2E, accessibility, or benchmarking. It says what is checked, not when it runs.

**Validation Tier / Depth**  
A consumer-owned composition of deterministic validation capabilities, such as `fast`, `standard`, `deep`, or `release`.

**Repository Lifecycle**  
Caller-owned policy for when validation, qualification, promotion, or delivery runs.

**Command Validation Adapter**  
`command-validation.yml`, the runtime-neutral hosted adapter around one optional repository-owned setup command and one repository-owned validation command. It deliberately does not create reusable validation evidence.

**Browser Command Adapter**  
`browser-command-validation.yml`, the hosted browser runtime (Bun/Node, Playwright browsers and their system packages, optional Xvfb, optional verified prebuilt-artifact restore, evidence upload) around one repository-owned command. It carries no test-kind inputs; E2E, Storybook, accessibility, visual and link semantics live in the repository command.

**Coding Tooling Adapter**  
`coding-tooling-validation.yml`, the hosted adapter that delegates operation/tier/report semantics to `coding-tooling`. Failure artifacts are diagnostic only and cannot make a later revision green.

**Coding Tooling Score History Adapter**  
`coding-tooling-score-history.yml`, a persistent-evidence adapter that checks out the current `coding-tooling` branch once under the discovery-ignored, git-excluded `.tooling/coding-tooling` path (so the producer never becomes a consumer component) and runs validation, scoring, and attribution from that checkout.

**Public Contract Adapter**  
`public-contract-validation.yml`, a thin transport wrapper around canonical public-contract evidence.

**Environment Setup Smoke**
`environment-v1-canary.yml`, which optionally runs the standard environment-v1 setup command without verifying the runner or environment identity.

**Build Artifact Adapter**  
`build-artifact.yml`, an ordinary-CI producer for one exact source SHA. It runs a caller-owned build command exactly once, preserves the artifact with its archive digest, binds caller-owned semantic identity plus runner/build context into deterministic identity evidence, and emits Execution Receipt v1. It does not qualify a release, promote, publish, or deploy.

**Runtime Evidence Adapter**
`runtime-evidence.yml` transports exact-PR-head vs exact-base runtime-profiler captures and optional pinned Moonlight evaluation. Its opt-in Chromium mode provisions Playwright, serves separately built reference/candidate sites, and requires `compare-browser` comparability. Consumers own scenario files, workload preparation, browser correctness commands, profiler/Moonlight revisions, and evidence interpretation. A revision/toolchain-keyed binary cache accelerates reruns where GitHub cache scope permits; it is not a release artifact or a cross-PR reuse guarantee.

**Release Qualification Adapter**  
`release-qualification.yml`, which qualifies one exact consumer commit, builds the candidate once, and transports the artifact plus exact-source provenance and Execution Receipt v1. It may accept one opaque `build_token`; that secret is exposed only to the repository-owned build command as `RELEASE_BUILD_TOKEN`. The adapter does not know what external builder or credential the consumer maps that token to.

**Artifact Promotion Adapter**  
`artifact-promotion.yml`, a read-only promotion-by-reference adapter. It consumes a successful qualification receipt, resolves the immutable original artifact, verifies archive digest and signed qualification provenance, then records the selected candidate in a promotion receipt. It does not rebuild, repack, publish, or deploy.

**Qualified Pages Delivery Adapter**  
`deploy-qualified-pages.yml`, a terminal Pages delivery adapter that consumes a successful promotion receipt, re-verifies the original artifact and qualification signer, and deploys without rebuilding.

**Qualified Expo Store Delivery Adapter**  
`deliver-qualified-expo-stores.yml`, a terminal mobile-store delivery adapter. It consumes a successful promotion receipt, re-verifies the original qualification archive and signed source provenance, verifies one `mobile-release.json` plus exact `.ipa`/`.aab` digests, checks out the exact source only for app-owned EAS configuration, and submits those binaries with `eas submit --path`. It never builds and never resolves a latest build. The caller/app owns submit profiles, store tracks/groups, rollout state, and final public-release authorization.

**Source-first development**  
Development against repository sources, including exact sibling sources where appropriate, without requiring publication or hosted cross-repository access as a prerequisite.

**Compatibility Release**  
The immutable `workflow-standard-v1.3` tag and historical contract snapshot.

**Capability Release**  
An optional immutable ref for one or more compatible capability changes. New work does not require a monolithic Workflow Standard release.

**Generated Capability Manifest**  
Machine-readable metadata derived from current workflow YAML; interface metadata is not manually duplicated as an authoritative contract.

## Ownership rules

1. Workflow YAML owns the current hosted interface.
2. Consumer repositories and `coding-tooling` own semantic validation; caller workflows own lifecycle timing.
3. `command-validation.yml` stays runtime-neutral and must not grow framework/test-kind inputs. `browser-command-validation.yml` may own hosted browser/display mechanics but, likewise, must not grow test-kind inputs.
4. `coding-tooling-validation.yml` reproduces a repository-owned `coding-tooling` operation/tier on GitHub; GitHub is never a prerequisite for the local path.
5. `coding-tooling-score-history.yml` may persist descriptive score evidence but must not add score thresholds or release policy.
6. `public-contract-validation.yml` standardizes transport/location, not evidence meaning.
7. `environment-v1-canary.yml` owns only the hosted setup smoke and must use the standard environment-v1 setup seam.
8. `fast-validation.yml` remains a stable Node/Bun convenience adapter for existing callers (compatibility class), not the generic abstraction; new callers use `command-validation.yml`.
9. `build-artifact.yml` may build and preserve one exact-source ordinary-CI artifact, but it must not acquire validation semantics, release qualification, promotion, publication, or deployment policy. Reuse consumers must verify the preserved identity instead of silently rebuilding.
10. `runtime-profiler` or repository tooling owns performance meaning; GitHub workflows transport evidence.
11. Publication and release workflows are terminal optional operations, not development prerequisites.
12. `release-qualification.yml` binds repository-owned qualification/build commands to one exact source SHA and candidate. Its only optional credential seam is `build_token`, scoped to the build step; it must not acquire product-specific publication authority.
13. `artifact-promotion.yml` selects only a previously successful qualified artifact by exact run/receipt reference and must verify the original archive and qualification provenance before promotion.
14. `deploy-qualified-pages.yml` deploys only the artifact identified by a successful promotion receipt and cannot accept build/runtime/install inputs.
15. `deliver-qualified-expo-stores.yml` delivers only a promoted artifact containing a verified mobile release manifest and exact binary digests. It may install an exact EAS CLI for submission but cannot invoke `eas build`, accept a build command, or use `--latest`.
16. Store identity, App Store Connect/Play Console metadata, EAS build/submit profiles, TestFlight groups, Play tracks/rollouts, and final public exposure remain caller/application policy.
17. Concurrency policy belongs in caller workflows unless an API/persistent writer requires capability-local serialization.
18. `runtime-evidence.yml` never decides performance thresholds or correctness policy. Baselines use the candidate's identical workload contract and measurements retain their original exact-source identities; its cache cannot be treated as cross-revision validation reuse. Chromium mode runs caller-owned correctness checks without weakening strict browser comparability.

## Capability classes

### Preferred core validation

- `command-validation.yml`
- `browser-command-validation.yml`
- `coding-tooling-validation.yml`
- `coding-tooling-score-history.yml`
- `public-contract-validation.yml`
- `environment-v1-canary.yml`
- `build-artifact.yml`
- `runtime-evidence.yml`

`command-validation.yml` is the single preferred generic adapter; `coding-tooling-validation.yml` is the preferred adapter for `coding-tooling` consumers. `browser-command-validation.yml` is the preferred hosted runtime when a repository command needs browsers or a display, and the migration target for `e2e-validation.yml`, `storybook-validation.yml` and `link-validation.yml`.

### Specialized / transitional validation

- `integration-validation.yml`
- `e2e-validation.yml`
- `storybook-validation.yml`
- `link-validation.yml`
- `performance-validation.yml`

### Release qualification and promotion

- `release-qualification.yml`
- `artifact-promotion.yml`

The qualification capability builds once and binds the artifact to exact source provenance. The promotion capability verifies that same candidate and records the lifecycle selection without copying or rebuilding it.

### Delivery

- `deploy-qualified-pages.yml`
- `deliver-qualified-expo-stores.yml`
- `deploy-pages.yml`

`package-publish.yml` is retired on `main` (npm publishing paused); tag/SHA-pinned callers keep the released file.

For Expo delivery, the qualification artifact is expected to carry a repository-produced `mobile-release.json` that binds source SHA, EAS Build IDs, binary paths, and binary SHA-256 digests. The terminal workflow re-hashes the actual `.ipa` and `.aab` before exact-path submission. This creates one inspectable chain:

```text
source SHA
  -> qualified GitHub artifact digest + signed provenance
  -> mobile-release.json
  -> IPA/AAB digests + EAS Build IDs
  -> exact-path TestFlight / Google Play submission
```

The chain deliberately stops short of silently releasing to public users. Android production can remain draft/staged until caller policy authorizes exposure, and Apple public App Store release remains an App Store Connect lifecycle decision.

### Specialized / legacy lifecycle and release support

- `external-pull.yml`
- `release-template.yml`
- `stage-validation.yml`
- `promote-branches.yml`

### Compatibility only

- `validate-repo.yml`
- `fast-validation.yml`

`contracts/capability-classes.json` records these classes. Specialized, legacy and compatibility workflows have frozen input and secret sets; growing one requires a deliberate edit there.

Repository-local `validate.yml` (including its conditional smoke jobs) and `deploy-docs-pages.yml` validate this repository itself and are not reusable capability APIs.

## Compatibility policy

**Owner decision — 2026-10-13, /steer question 1: A (stable, versioned contracts).**

Published reusable workflow contracts are stable for their supported consumers. Compatible changes may update a capability's implementation or add optional interface elements, but must preserve existing callable paths, input and output contracts, and observable caller behavior.

Breaking changes must be published under a separately versioned capability contract, with documented changes and an explicit consumer migration. Existing supported contracts remain available during migration. Do not silently change the meaning of an existing published contract or automatically move consumers across a breaking boundary.

Capabilities are versioned independently; there is no new monolithic Workflow Standard. The historical `workflow-standard-v1.3` tag and `contracts/workflows.json` snapshot remain frozen.

Consumers pin tested immutable revisions, rather than using the moving `main` branch as a stability reference. Workflow YAML remains the contract source of truth, with manifests generated from it.

`scripts/check-contract-compatibility.ts` enforces the static part of this policy in CI: it compares every callable workflow's generated contract against the published revision the change branched from and rejects removed/renamed workflow paths, inputs, secrets and outputs, new required inputs or secrets, and changed input types, defaults or requiredness. Optional additions pass. A breaking interface ships as a new versioned file (for example `name-v2.yml`) beside the old one; an old path is removed only after migration, recorded with its replacement and migration guidance in `contracts/retired-workflows.json`. The check proves interface shape only — behavioral changes still need explicit review.

**Passed before**  
`.github/actions/passed-before` lets one job skip its expensive steps when the exact content it reads has already passed in the same repository. The key is a hash of the listed paths' blobs, the check's name, the runner platform and caller-supplied text; a pass is a small artifact named after the key that expires after `retention_days`. Its `filter` mode takes the entries of a planned matrix that already passed out of it, so those jobs never wait for a runner. Its `tree` mode tells a run after a merge whether a pull request run of the same workflow passed on the same Git tree, so that the validation is not repeated; `merge-ready` stores that pass. With `merge_queue` it tells a merge queue's run the same. Open to every repository since 2026-12-25 by owner decision (README, "Validation reuse").

**Final merge check**  
`.github/actions/merge-ready` is a composite action evaluated inside one caller-owned `merge-ready` job. The caller owns required job IDs and explicit scope-based skip exceptions. It consumes same-run `needs` results without fetching unrelated checks or introducing a nested workflow check name.
