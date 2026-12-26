#!/usr/bin/env python3
"""ratchet: fail when a number is worse than it was on the default branch.

Two numbers per suite, counted from the JUnit reports of the run: `tests.<suite>`, the tests that ran and passed, may
not fall, and `skipped.<suite>`, the tests that were switched off, may not rise.

Every run that passes stores its numbers under the Git tree it checked out. The earlier number is the one stored for
the nearest commit before this one on the default branch, whichever run stored it: a pull request's run on the same
tree counts, so nothing is missing where `main` skips what the pull request validated.

A suite may only be left out when the workflow says that it did not select it. No report is never a reason. The suite
then keeps its numbers, so the next run of it is compared with its last one.

It gives its verdict also when the job has already failed for another reason, but only a run without failures stores its
numbers. Tests that failed did run, so they are named as failed and never as missing.

A number is made worse on purpose by a file that the change adds, `.ratchet/<name>.json`:
    {"metric": "tests.browser", "by": 12, "reason": "The legacy canvas and its tests are gone."}
"""

import io
import json
import os
import subprocess
import sys
import time
import zipfile
from datetime import datetime, timedelta, timezone
from pathlib import Path
from xml.etree import ElementTree

SCHEMA = "ratchet/v2"
# v1 has no skipped tests and does not say which run counted a number.
READABLE = {"ratchet/v1", SCHEMA}
# How many commits on the default branch are searched for a stored number.
WINDOW = 50
# How far the clocks of a runner and of GitHub may differ.
CLOCKS = timedelta(minutes=1)


class Failure(Exception):
    pass


def git(*args):
    return subprocess.run(["git", *args], check=True, capture_output=True, text=True).stdout.strip()


def github(path):
    """The answer of the GitHub API. Without it a drop would go unnoticed, so no answer is a failure."""
    for attempt in range(3):
        if attempt:
            time.sleep(float(os.environ.get("RATCHET_WAIT", "5")))
        answer = subprocess.run(
            ["gh", "api", f"repos/{os.environ['GITHUB_REPOSITORY']}/{path}"], capture_output=True
        )
        if answer.returncode == 0:
            return answer.stdout
    error = answer.stderr.decode(errors="replace").strip()
    raise Failure(f"GitHub did not give the earlier numbers ({error}). Run this job again.")


def suites(text):
    """The caller's `<suite>: <file name pattern>` lines."""
    found = {}
    for line in filter(None, map(str.strip, text.splitlines())):
        suite, _, pattern = (part.strip() for part in line.partition(":"))
        if not suite or not pattern or suite in found:
            raise Failure(f"'{line}' is not '<suite>: <file name pattern>', or names a suite twice.")
        found[suite] = pattern
    if not found:
        raise Failure("tests lists no suite.")
    return found


def selection(text, known):
    """The caller's `<suite>: true|false` lines: whether the workflow selected the suite for this run."""
    selected = {}
    for line in filter(None, map(str.strip, text.splitlines())):
        suite, _, value = (part.strip() for part in line.partition(":"))
        if suite not in known or suite in selected:
            raise Failure(f"selected: '{suite}' is not in tests, or is named twice.")
        # An output that is missing or misspelt is empty. That must not pass for a decision to leave the suite out.
        if value not in ("true", "false"):
            raise Failure(f"selected: '{suite}' must be true or false, but is '{value}'. Did the selecting job fail?")
        selected[suite] = value == "true"
    return selected


def count(suite, files):
    """How many tests of a suite passed, were skipped, and failed."""
    passed = skipped = failed = 0
    # Every shard of cargo-nextest lists all ignored tests, and a second run may be there to run just these. So an
    # ignored test counts once, and only if it ran nowhere.
    ran, ignored = set(), set()
    for file in files:
        try:
            root = ElementTree.parse(file).getroot()
        except ElementTree.ParseError as error:
            raise Failure(f"tests.{suite}: {file.name} is not a JUnit report ({error}).") from error
        nextest = root.get("name") == "nextest-run"
        for case in root.iter("testcase"):
            if nextest:
                off = case.find("skipped") is not None
                (ignored if off else ran).add((case.get("classname"), case.get("name")))
                if off:
                    continue
            if case.find("failure") is not None or case.find("error") is not None:
                failed += 1
            elif case.find("skipped") is not None:
                skipped += 1
            else:
                passed += 1
    skipped += len(ignored - ran)
    if passed == 0:
        also = f"; {failed} failed" if failed else ""
        raise Failure(f"tests.{suite}: the report has no test that ran and passed{also}.")
    return passed, skipped, failed


def written(files):
    """When the oldest of these reports was written, as far as the runners say so, or None."""
    oldest = None
    for file in files:
        times = []
        for element in ElementTree.parse(file).getroot().iter():
            if element.tag in ("testsuites", "testsuite") and element.get("timestamp"):
                try:
                    moment = datetime.fromisoformat(element.get("timestamp"))
                except ValueError:
                    continue
                # Runners use UTC, so a time without a zone is in UTC.
                times.append(moment if moment.tzinfo else moment.replace(tzinfo=timezone.utc))
        if times:
            oldest = min(filter(None, (oldest, max(times))))
    return oldest


def created():
    """When this run was created. A repeated attempt keeps the reports, and this time, of the first."""
    run = json.loads(github(f"actions/runs/{os.environ['GITHUB_RUN_ID']}"))
    return datetime.fromisoformat(run["created_at"])


def stored(tree):
    """The numbers stored for a tree by a run of this repository's own branches, or None."""
    name = f"ratchet-{tree}"
    repository = os.environ["GITHUB_REPOSITORY_ID"]
    artifacts = [
        artifact
        for artifact in json.loads(github(f"actions/artifacts?name={name}&per_page=30"))["artifacts"]
        if artifact["name"] == name
        and not artifact["expired"]
        # A fork may name its artifacts as it likes, so its runs are never trusted.
        and str(artifact["workflow_run"]["repository_id"]) == repository
        and str(artifact["workflow_run"]["head_repository_id"]) == repository
    ]
    if not artifacts:
        return None
    newest = max(artifacts, key=lambda artifact: artifact["created_at"])
    with zipfile.ZipFile(io.BytesIO(github(f"actions/artifacts/{newest['id']}/zip"))) as archive:
        record = json.loads(archive.read("ratchet.json"))
    if record.get("schema") not in READABLE:
        raise Failure(f"The numbers stored for tree {tree} have the unknown format {record.get('schema')!r}.")
    return {
        metric: {"value": entry["value"], "run": entry.get("run", record.get("run", ""))}
        for metric, entry in record["metrics"].items()
    }


def earlier():
    """The nearest earlier commit on the default branch with stored numbers, and these; or None twice."""
    # The first parent of a pull request's merge result is the tip of its base branch.
    if subprocess.run(["git", "rev-parse", "--verify", "--quiet", "HEAD^1"], capture_output=True).returncode:
        return None, None
    for commit in git("rev-list", "--first-parent", f"--max-count={WINDOW}", "HEAD^1").split():
        numbers = stored(git("rev-parse", f"{commit}^{{tree}}"))
        if numbers is not None:
            return commit, numbers
    return None, None


def lowered(since):
    """The deliberate steps that were added after a commit: metric -> [(by, reason, file)]."""
    steps = {}
    added = git("diff", "--no-renames", "--diff-filter=A", "--name-only", since, "HEAD", "--", ":(glob).ratchet/*.json")
    for file in added.splitlines():
        try:
            step = json.loads(git("show", f"HEAD:{file}"))
            metric, by, reason = step["metric"], step["by"], step["reason"]
        except (ValueError, KeyError, TypeError) as error:
            raise Failure(f"{file} must be a JSON object with metric, by and reason.") from error
        if type(by) is not int or by < 1 or not isinstance(reason, str) or not reason.strip():
            raise Failure(f"{file} needs a positive whole number in 'by' and a reason.")
        steps.setdefault(metric, []).append((by, reason.strip(), file))
    return steps


def example(metric, by):
    step = json.dumps({"metric": metric, "by": by, "reason": "..."})
    return f"If that is on purpose, add .ratchet/<name>.json with {step}."


def compare(suite, counted, before, base, steps):
    """Two table rows, what is wrong, and the two values, for a suite that ran or that the workflow no longer has."""
    tests, skips = f"tests.{suite}", f"skipped.{suite}"
    passed, skipped, failed = counted
    old_passed, old_skipped = (before.get(metric, {}).get("value") for metric in (tests, skips))
    declared = {metric: sum(by for by, _, _ in steps.get(metric, [])) for metric in (tests, skips)}
    where = f"on the default branch ({base[:9]})" if base else ""
    failures = []

    def verdict(metric, old, worse):
        if old is None:
            return "new"
        if worse <= 0:
            return "ok"
        used = steps.get(metric, []) + (steps.get(skips, []) if metric == tests and more > 0 else [])
        return "declared: " + "; ".join(f"{reason} ({file})" for _, reason, file in used)

    more = 0 if old_skipped is None else skipped - old_skipped
    undeclared = max(more - declared[skips], 0)
    skips_verdict = verdict(skips, old_skipped, more) if not undeclared else "**too many**"
    if undeclared and failed:
        skips_verdict = "**tests failed**"
        failures.append(
            f"{skips}: {skipped} tests were skipped, but {old_skipped} {where}. {failed} tests failed, and a runner can"
            " list the tests it did not reach after that as skipped, so repair these first."
        )
    elif undeclared:
        failures.append(
            f"{skips}: {skipped} tests were skipped, but {old_skipped} {where}"
            + (f", and only {declared[skips]} more are declared" if declared[skips] else "")
            + f". {example(skips, undeclared)}"
        )

    fewer = 0 if old_passed is None else old_passed - passed
    # A test that is switched off also no longer passes. Declaring the skip is enough.
    missing = fewer - declared[tests] - min(declared[skips], max(more, 0))
    tests_verdict = verdict(tests, old_passed, fewer) if missing <= 0 else "**too low**"
    if 0 < missing <= failed:
        tests_verdict = "**tests failed**"
        failures.append(
            f"{tests}: {passed} tests passed, but {old_passed} {where}, because {failed} failed."
            " None is missing, so repair these instead of declaring a lower number."
        )
    elif 0 < missing <= failed + undeclared:
        tests_verdict = "**now skipped**"
    elif missing > 0:
        failures.append(
            f"{tests}: {passed} tests passed, but {old_passed} {where}"
            + (f"; {failed} failed and the others did not run" if failed else "")
            + (f", and only {declared[tests]} fewer are declared" if declared[tests] else "")
            + f". {example(tests, missing - failed - undeclared)}"
        )

    def row(metric, old, now, broken, text):
        return f"| {metric} | {'-' if old is None else old} | {now} | {broken} | {text} |"

    rows = [
        row(tests, old_passed, passed, failed, tests_verdict),
        row(skips, old_skipped, skipped, "", skips_verdict),
    ]
    return rows, failures, {tests: passed, skips: skipped}


def left_out(suite, before, steps):
    """The rows and the numbers to keep for a suite that the workflow did not select."""
    rows, kept = [], {}
    tests, skips = f"tests.{suite}", f"skipped.{suite}"
    more = sum(by for by, _, _ in steps.get(skips, []))
    fewer = sum(by for by, _, _ in steps.get(tests, [])) + more
    for metric, step in ((tests, -fewer), (skips, more)):
        entry = before.get(metric)
        if entry is None:
            rows.append(f"| {metric} | - | - | | not selected, no number yet |")
            continue
        # A step declared here is not found again from the next commit, so the kept number already includes it.
        kept[metric] = {**entry, "value": max(entry["value"] + step, 0)}
        text = f"not selected, keeps {kept[metric]['value']} of run {entry['run']}"
        rows.append(f"| {metric} | {entry['value']} | - | | {text} |")
    return rows, kept


def report(rows, failures):
    table = ["| Number | Before | Now | Failed | |", "| --- | ---: | ---: | ---: | --- |", *rows]
    text = "\n".join([f"Ratchet: {'failed' if failures else 'passed'}", "", *table])
    print(text)
    if summary := os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(summary, "a") as file:
            file.write("\n".join([text, "", *(f"- {failure}" for failure in failures)]) + "\n")


def main():
    os.chdir(os.environ["RATCHET_CHECKOUT"])
    reports = Path(os.environ["RATCHET_REPORTS"])
    patterns = suites(os.environ["RATCHET_TESTS"])
    selected = selection(os.environ.get("RATCHET_SELECTED", ""), patterns)
    counts, ages, unselected, unread, failures = {}, {}, set(), set(), []
    for suite, pattern in patterns.items():
        files = sorted(reports.rglob(pattern))
        if not files and not selected.get(suite, True):
            unselected.add(suite)
            continue
        try:
            if not files:
                raise Failure(
                    f"tests.{suite}: no report matches '{pattern}'. The suite did not run, or left no report."
                )
            counts[suite] = count(suite, files)
            ages[suite] = written(files)
        except Failure as failure:
            unread.add(suite)
            failures.append(str(failure))

    try:
        base, before = earlier()
        steps = lowered(base) if base else {}
        began = created()
    except Failure as failure:
        raise Failure("\n".join([*failures, str(failure)])) from failure
    for suite, age in ages.items():
        if age and age < began - CLOCKS:
            del counts[suite]
            unread.add(suite)
            failures.append(
                f"tests.{suite}: a report was written at {age:%Y-%m-%d %H:%M} UTC, before this run was created."
                " It is left over from an earlier run, probably from a cache. Write reports outside cached folders."
            )
    if before is None:
        print("::warning::ratchet: no earlier numbers for this branch, so only a suite without a result can fail.")
        before = {}

    run = os.environ.get("GITHUB_RUN_ID", "")
    rows, metrics = [], {}
    # A suite that the workflow no longer lists counts as one without tests.
    for suite in sorted(patterns.keys() | {metric.partition(".")[2] for metric in before}):
        if suite in unread:
            old = before.get(f"tests.{suite}", {}).get("value", "-")
            rows.append(f"| tests.{suite} | {old} | - | | **no result** |")
        elif suite in unselected:
            more_rows, kept = left_out(suite, before, steps)
            rows += more_rows
            metrics |= kept
        else:
            more_rows, wrong, values = compare(suite, counts.get(suite, (0, 0, 0)), before, base, steps)
            rows += more_rows
            failures += wrong
            if suite in counts:
                metrics |= {metric: {"value": value, "run": run} for metric, value in values.items()}
    report(rows, failures)
    if failures:
        raise Failure("\n".join(failures))

    # A later change must not be compared with a run that was not complete.
    if any(failed for _, _, failed in counts.values()) or os.environ.get("RATCHET_JOB") in ("failure", "cancelled"):
        print("ratchet: this run has failures, so its numbers are not stored.")
        return
    tree = git("rev-parse", "HEAD^{tree}")
    for metric, entry in metrics.items():
        entry |= {"unit": "tests", "direction": "higher" if metric.startswith("tests.") else "lower"}
    record = {
        "schema": SCHEMA,
        "tree": tree,
        "commit": os.environ.get("GITHUB_SHA", ""),
        "run": run,
        "metrics": metrics,
    }
    path = Path(os.environ["RUNNER_TEMP"], "ratchet", "ratchet.json")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(record, indent=2) + "\n")
    with open(os.environ["GITHUB_OUTPUT"], "a") as file:
        file.write(f"name=ratchet-{tree}\npath={path}\n")


if __name__ == "__main__":
    try:
        main()
    except Failure as failure:
        for line in str(failure).splitlines():
            print(f"::error::ratchet: {line}")
        sys.exit(1)
