# Adopting Workflow Capabilities

Maintained repositories first select a canonical workflow profile from `profiles/workflow-profiles.json`, then enable only the GitHub-hosted roles they currently need. Local development and repository-owned validation still come first.

## Start by separating validation from lifecycle

A validation capability says what is checked. A validation tier/depth composes deterministic capabilities into a repository-owned command such as `fast`, `standard`, `deep`, or `release`. A lifecycle says when the caller runs that command.

Keep the direction of ownership explicit:

```text
repository and coding-tooling define capabilities + tiers
        |
        +--> humans and coding agents locally
        |
        `--> reusable workflow adapter on GitHub
                 |
                 `--> caller selects pull request, main, nightly, or release timing
```

This lets local agents and hosted CI run the same deterministic tier. `nightly`, `beta`/release candidate, and stable are normally lifecycle/release concepts, not extra validation capabilities.

## 1. Establish local validation

Before adding a reusable workflow, make the desired check runnable from the repository itself.

For a generic repository this may be `bun run validate:fast`, `cargo test`, or `dotnet test`. For repositories using `coding-tooling`, prefer a semantic tier that is usable directly by humans and agents:

```bash
coding-tooling run --tier fast --strict --report .artifacts/coding-tooling/report.json --json
```

The hosted workflow should never become the only place where validation semantics exist.

## 2. Select the canonical workflow profile

Use `application`, `library`, `engine-lab`, `service`, or `template`. The profile bounds top-level workflow files and canonical names; it does not move semantic validation into YAML.

`platform-upgrader workflow-profile-v1` resolves the selected profile into `.github/workflow-profile.json`. `coding-tooling workflow-profile audit` reports missing canonical callers and undeclared extras.

## 3. Choose the smallest hosted adapter

The example workflow calls below use an immutable illustrative SHA. Replace it with the tested compatible revision selected for each consumer; do not treat `main` as a stable consumer ref.

### Generic or public repository

Use `fast-validation.yml` around one repository-owned command:

```yaml
name: Validate

on:
  pull_request:
  push:
    branches: [main]

concurrency:
  group: ${{ github.workflow }}-${{ github.ref }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}

jobs:
  fast:
    permissions:
      contents: read
      packages: read
    uses: moritzbrantner/reusable-workflows/.github/workflows/fast-validation.yml@15e2a80f13e16d29e432ab761891b5d520622360
    with:
      command: bun run validate:fast
```

### Private repository using coding-tooling

If the private consumer has GitHub Actions access to `moritzbrantner/coding-tooling`, prefer `coding-tooling-validation.yml`:

```yaml
name: Validate

on:
  pull_request:
  push:
    branches: [main]

concurrency:
  group: ${{ github.workflow }}-${{ github.ref }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}

jobs:
  fast:
    permissions:
      contents: read
    uses: moritzbrantner/reusable-workflows/.github/workflows/coding-tooling-validation.yml@15e2a80f13e16d29e432ab761891b5d520622360
    with:
      tier: fast
      strict: true
```

The adapter checks out the consumer, invokes the current `coding-tooling` Action, writes a job summary, and propagates the tooling result. Failed runs may preserve diagnostic files.

The `coding-tooling` Action is private. Public consumers should use `fast-validation.yml` or other public command-driven capabilities instead.

### Validation reuse

Do not skip ordinary validation because another commit or workflow produced a matching validation artifact. Run the repository-owned command again for the revision being checked. The former impact/evidence adapters have been removed from the supported workflow surface.

## 4. Choose lifecycle timing in the caller

Lifecycle guidance is progressive rather than prescriptive:

```text
local agent handoff -> fast
pull request        -> fast
main                -> broader confidence suite
nightly             -> expensive or deep checks
release candidate   -> qualify an exact commit or artifact
stable release      -> publish or promote that qualified immutable candidate
```

The names above are not required tier names or a branching strategy. Prefer exact commit/artifact qualification and promotion over a required long-lived branch chain. Put triggers, schedules, concurrency, path filters, and required-check policy in the caller workflow.

## 5. Add capabilities only when evidence requires them

Possible additions are independent:

- `integration-validation.yml` for services, migrations, package checks, or integration suites;
- `e2e-validation.yml` for browser, desktop, mobile, or application-level tests;
- `storybook-validation.yml` for component-library checks;
- `link-validation.yml` for built-site crawling;
- `performance-validation.yml` for remote performance execution and evidence transport;
- `deploy-pages.yml` for GitHub Pages.

The semantic workflows above remain usable, especially for existing consumers. For new architecture, prefer exposing repository or `coding-tooling` semantics through the preferred core adapters instead of widening their YAML interfaces. New top-level workflow files should fit the selected canonical profile or be recorded as explicit exceptions.

## 6. Reuse important Pages builds instead of rebuilding for deployment

When GitHub Pages is an important application surface, treat its build as validation evidence rather than as deployment-only work.

The preferred caller topology is:

```text
pull request / main
  -> validate.yml
       -> repository validation
       -> build-artifact.yml (Pages artifact)
            -> optional browser/site checks

successful main validation
  -> pages.yml
       -> build-artifact.yml with the same exact identity and reuse_across_runs=true
       -> deploy-pages.yml consuming the verified prebuilt artifact
```

The second `build-artifact.yml` call is an artifact resolver on the successful path: with the same source SHA, artifact key, runtimes, setup/build commands, artifact paths, and runner identity, it verifies and returns the retained producer coordinates instead of rebuilding. If reuse cannot be proven, it falls back to a normal build.

Keep the repository-specific Pages build command in the consumer. Do not add a generic Pages build language to the profile. Do not reuse a pull-request artifact for a different merge SHA merely because the source looks similar; ordinary validation remains revision-specific.

For small repositories where validation and Pages really are the same build, prefer one artifact-producing build job and let downstream validation/deployment consume its output rather than running the same build command in independent jobs.

## 7. Keep source-first work local when appropriate

Hosted CI does not need to reconstruct every sibling-source workspace.

If a repository uses exact sibling sources during development, validate those relationships locally with repository tooling. The presence of `coding-tooling-validation.yml` does not change that boundary: do not introduce package publication or credential-dependent remote source checkout merely so a GitHub runner can imitate the local workspace.

CI can still run a tier that is valid for its isolated checkout. Release qualification may separately verify published dependency paths when publication becomes relevant.

## 8. npm publishing is retired

npm/registry publishing is retired for now: `package-publish.yml` has been removed from `main`, and `release-template.yml` no longer wires npm credentials. Owner packages are consumed as commit-pinned git dependencies (`git+https://github.com/moritzbrantner/<repo>.git#<sha>`) whose `prepare` script builds the package on install. A repository must be able to continue normal source development without any publication.

`release-template.yml` remains a terminal capability for repository-specific release commands that do not publish to a registry.

Recommended shape:

```text
local/source development
        |
        +-> coding-tooling / repository validation
        |
        +-> optional GitHub reproduction
        |
        `-> optional release qualification -> release
```

## Compatibility callers

Existing repositories pinned to `workflow-standard-v1.3` keep the released v1.3 interfaces, including the older multi-input `fast-validation.yml` and `validate-repo.yml` compatibility surface.

Existing callers may deliberately migrate to a compatible versioned capability contract, pinning a reviewed immutable revision. Breaking changes require a separate contract and explicit migration guidance; keep frozen compatibility pins until the caller is migrated rather than replacing them with the moving `main` branch.

## Advanced capabilities

Use `stage-validation.yml`, `promote-branches.yml`, `external-pull.yml`, and `release-template.yml` only when the repository actually has those operational requirements. They are not part of a default repository setup.

`stage-validation.yml` is specialized legacy support for a consumer that already maps branch/stage names to commands; do not use it to establish the normal lifecycle architecture. `promote-branches.yml` is an advanced option for genuine promotion-branch users, not a requirement for moving a qualified release candidate to stable.

## Contract metadata

The current YAML files are the source of truth. Generate current machine-readable metadata when needed:

```bash
bun run contracts:generate
```

`contracts/workflows.json` remains the frozen v1.3 compatibility snapshot for the existing reference/adoption UI. It is intentionally not synchronized with the capability line on `main`.

## Dependency automation

Renovate or Dependabot proposes dependency changes; repository-owned validation qualifies them. Keep one updater responsible for a given ecosystem. Private consumers may use `coding-tooling-validation.yml` with a `dependency-update` tier; this is a validation choice, not a dependency on the updater itself. See `DEPENDENCY_UPDATES.md`.
