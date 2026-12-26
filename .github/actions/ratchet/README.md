# Ratchet

A ratchet is a number that may only move one way, with one deliberate way to move it back. This one keeps two numbers per suite, both from the run's JUnit reports:

| Number            | Counts                       | May not |
| ----------------- | ---------------------------- | ------- |
| `tests.<suite>`   | tests that ran and passed    | fall    |
| `skipped.<suite>` | tests that were switched off | rise    |

A filter that is too narrow, a skipped project, a moved file or a shard that selects nothing leaves CI green while tests stop running. So does a test switched to `skip` in a change that also adds tests, which the first number alone would not show. Here both fail the pull request, unless a file in the same change says how many, and why.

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

**Before you adopt it:**

- **Compare the repository's test files with the suites you list.** A suite that nobody lists stays invisible.
- **Write reports outside every folder that CI restores from a cache**, such as `target/`. Otherwise the report of an earlier run is still there when the tests stop running, and counts as this run's. A report that gives its time, as those of Bun, Vitest, Playwright and cargo-nextest do, is refused when it is older than the run. The rule also covers the others.
- **Let cargo-nextest list ignored tests**, which it does not do by default. This needs version 0.9.143 or later:

  ```toml
  # .config/nextest.toml
  [store]
  dir = "test-reports/nextest" # Not in target/, which CI restores from a cache.

  [profile.ci.junit]
  path = "rust.xml"
  report-skipped = "ignored" # Otherwise an ignored test is in no number.
  ```

`if: ${{ !cancelled() }}` keeps the verdict visible when `merge-ready` has already failed, for example on a flaky test in another suite. Without it GitHub skips this step, and a suite that vanished in the same run stays unnoticed until the other failure is repaired.

Run it on pull requests and on the default branch. Where a branch must be up to date before it merges, pull requests alone are enough.

**With skip on `main`** (`passed-before`, `mode: tree`), use `if: ${{ !cancelled() && needs.tree.outputs.hit != 'true' }}`. The numbers are stored under the Git tree, so those of the pull request are already the ones of `main`.

## Suites that only run for some changes

A workflow may leave out a suite whose files a pull request does not touch. The ratchet accepts that only from the workflow's own decision, the output that the suite's job depends on:

```yaml
selected: |
  browser: ${{ needs.scope.outputs.browser }}
```

| `selected`                | Report       | Result                                                                                      |
| ------------------------- | ------------ | ------------------------------------------------------------------------------------------- |
| `false`                   | none         | Left out. The suite keeps its stored numbers, and the table names the run that counted them |
| `true`, or not listed     | none         | Fails: the suite should have run                                                            |
| any                       | there is one | Counted and compared, whatever `selected` says                                              |
| anything else, also empty | any          | Fails: an output that is missing or misspelt is no decision                                 |

Do not pass the result of the suite's own job (`needs.browser.result`): a job that was skipped by accident would then count as left out. The next run that selects the suite is compared with the numbers it kept, on a pull request or on the default branch.

The ratchet does not judge the selection. If its path list is wrong, the suite stays left out, and the table keeps naming the same old run.

## Fewer or skipped tests on purpose

Add a file `.ratchet/<any-name>.json` in the change that removes the tests:

```json
{ "metric": "tests.browser", "by": 12, "reason": "The legacy canvas and its tests are gone." }
```

It allows this one step and nothing later, and it stays as the record of why. Each change adds its own file, so pull requests do not conflict. To rename a suite or remove it, declare its whole number.

For tests that are switched off, declare only the skip, as `"metric": "skipped.browser"`. `by` is then how many more are skipped, and the same number may be missing from the passed tests.

Nobody edits a number to tighten it: tests that a change adds, and skips that it removes, count from the moment it is merged.

## Skips must be the same for the same code

Skips that depend on the browser project or the platform are fine, because the same jobs run every time. A skip that depends on the moment, such as an unreachable service or the date, makes the number move by itself and the ratchet fail without a cause. There is no setting to ignore that: make the condition depend on the code or the job.

One runner moves the number itself: after a failure, Playwright lists the tests it did not reach in a serial group as skipped. So a rise beside failed tests asks to repair those, not to declare anything.

Without `report-skipped = "ignored"`, cargo-nextest leaves `#[ignore]` tests out of its report, and the ratchet cannot tell. With it, every shard lists all of them, so the ratchet counts each one once, and not at all if a second run of the suite, such as one with `--run-ignored only`, ran it. A repository that already has ignored tests declares them once, in the change that adds the setting:

```json
{ "metric": "skipped.rust", "by": 3, "reason": "cargo-nextest now lists the ignored tests." }
```

## When something else failed

- **Tests failed:** they ran, so they are not missing. The table names them in a column of their own, and the message asks to repair them, not to declare a lower number.
- **A suite left no result, or one from an earlier run:** it is listed as `no result` beside the verdicts of the other suites.
- **The run has any failure:** its numbers are not stored, so nothing later is compared with an incomplete run.

## How it finds the earlier number

A run that passes stores its numbers as the artifact `ratchet-<tree>` for 90 days. The next change takes the one of the nearest commit before it on the default branch, up to 50 back, together with the steps declared since.

- **No earlier number** (the first run, or 90 days without a merge): the run passes with a warning and stores the first one.
- **GitHub does not answer:** the run fails, because a drop would go unnoticed.
- Numbers from forks are never used.

One repository has one ratchet step: a second one would store its numbers under the same name.

## What it does not see

It counts; it does not compare names. Removing one test and adding another leaves the number as it was. It does not say whether a test checks anything.

## Cost

No extra job. The step downloads the reports, asks GitHub two or three times and stores one small file. Each test job uploads its report.

## Another number later

Candidates are job minutes per run and bundle size. Each needs three things here:

1. A reader that turns this run's output into a metric, beside `count` in `ratchet.py`. For bundle size that is the report of `coding-tooling performance size`.
2. Its direction. Stored numbers carry `unit` and `direction`, but the comparison is written for a suite's two numbers.
3. An allowance if the number is noisy. A test count is exact and job minutes are not, so the same commit would sometimes fail.

Declaring a step back and finding the earlier number stay as they are.

## Why not `.performance/contract.json`

`coding-tooling`'s performance contract can describe the number (`unit: tests`, `direction: higher`), but nothing there enforces it: budgets only have a maximum, `blocking` on a scenario is not evaluated, and its history only holds scores written by `runtime-profiler`. A contract with nothing but test counts would also satisfy the check that a repository describes its performance. So this shares the contract's words, and its storage follows `passed-before`.
