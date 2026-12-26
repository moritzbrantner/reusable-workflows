# Ratchet

A ratchet is a number that may only move one way, with one deliberate way to move it back. This one counts, per suite, the tests that **ran and passed**. A filter that is too narrow, a skipped project, a moved file or a shard that selects nothing leaves CI green while tests stop running; here it fails the pull request.

- **The number:** test cases in the run's JUnit reports that were neither skipped nor failed.
- **The direction:** it may not be lower than on the default branch.
- **The way back:** a file in the same change that says how many fewer, and why.

## Use

Vitest, Playwright, Bun, cargo-nextest and pytest write JUnit reports. Let every test job upload its own, and add one step to the job that runs `merge-ready`, after it:

```yaml
merge-ready:
  if: ${{ always() }}
  needs: [unit, browser]
  runs-on: ubuntu-latest
  permissions:
    actions: read
    contents: read
  steps:
    - uses: moritzbrantner/reusable-workflows/.github/actions/merge-ready@<commit-sha> # main
      with: # ...
    - uses: moritzbrantner/reusable-workflows/.github/actions/ratchet@<commit-sha> # main
      if: ${{ !cancelled() }}
      with:
        artifacts: "*-artifacts"
        tests: |
          unit: unit.xml
          browser: browser-*.xml
```

`tests` names each suite and the file names of its reports. Reports of shards add up. A suite without a report fails, also on the first run.

`if: ${{ !cancelled() }}` keeps the verdict visible when `merge-ready` has already failed, for example on a flaky test in another suite. Without it GitHub skips this step, and a suite that vanished in the same run stays unnoticed until the other failure is repaired.

Run it on pull requests and on the default branch. Where a branch must be up to date before it merges, pull requests alone are enough.

**With skip on `main`** (`passed-before`, `mode: tree`), use `if: ${{ !cancelled() && needs.tree.outputs.hit != 'true' }}`. The numbers are stored under the Git tree, so those of the pull request are already the ones of `main`.

## Fewer tests on purpose

Add a file `.ratchet/<any-name>.json` in the change that removes the tests:

```json
{ "metric": "tests.browser", "by": 12, "reason": "The legacy canvas and its tests are gone." }
```

It allows this one step and nothing later, and it stays as the record of why. Each change adds its own file, so pull requests do not conflict. To rename a suite or remove it, declare its whole number.

Nobody edits a number to tighten it: tests that a change adds count from the moment it is merged.

## When something else failed

- **Tests failed:** they ran, so they are not missing. The table names them in a column of their own, and the message asks to repair them, not to declare a lower number.
- **A suite left no result:** it is listed as `no result` beside the verdicts of the other suites.
- **The run has any failure:** its numbers are not stored, so nothing later is compared with an incomplete run.

## How it finds the earlier number

A run that passes stores its numbers as the artifact `ratchet-<tree>` for 90 days. The next change takes the one of the nearest commit before it on the default branch, up to 50 back, together with the steps down declared since.

- **No earlier number** (the first run, or 90 days without a merge): the run passes with a warning and stores the first one.
- **GitHub does not answer:** the run fails, because a drop would go unnoticed.
- Numbers from forks are never used.

One repository has one ratchet step: a second one would store its numbers under the same name.

## What it does not see

It counts; it does not compare names. Removing one test and adding another leaves the number as it was. It does not say whether a test checks anything.

A repository whose pull requests leave out single suites on purpose cannot use it yet: a suite without a report fails.

## Cost

No extra job. The step downloads the reports, asks GitHub once or twice and stores one small file. Each test job uploads its report.

## Another number later

Candidates are job minutes per run and bundle size. Each needs three things here:

1. A reader that turns this run's output into a metric, beside `passed_tests` in `ratchet.py`. For bundle size that is the report of `coding-tooling performance size`.
2. Its direction. Stored numbers already carry `unit` and `direction`, but the comparison only knows "higher is better", which is all that tests need.
3. An allowance if the number is noisy. A test count is exact and job minutes are not, so the same commit would sometimes fail.

Declaring a step back and finding the earlier number stay as they are.

## Why not `.performance/contract.json`

`coding-tooling`'s performance contract can describe the number (`unit: tests`, `direction: higher`), but nothing there enforces it: budgets only have a maximum, `blocking` on a scenario is not evaluated, and its history only holds scores written by `runtime-profiler`. A contract with nothing but test counts would also satisfy the check that a repository describes its performance. So this shares the contract's words, and its storage follows `passed-before`.
