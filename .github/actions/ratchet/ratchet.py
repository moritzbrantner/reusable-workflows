#!/usr/bin/env python3
"""ratchet: fail when a number is worse than it was on the default branch.

The numbers are tests that ran and passed, one per suite, counted from the JUnit reports of the run.

Every run that passes stores its numbers under the Git tree it checked out. The earlier number is the one stored for
the nearest commit before this one on the default branch, whichever run stored it: a pull request's run on the same
tree counts, so nothing is missing where `main` skips what the pull request validated.

It gives its verdict also when the job has already failed for another reason, but only a run without failures stores its
numbers. Tests that failed did run, so they are named as failed and never as missing.

A number is lowered on purpose by a file that the change adds, `.ratchet/<name>.json`:
    {"metric": "tests.browser", "by": 12, "reason": "The legacy canvas and its tests are gone."}
"""

import io
import json
import os
import subprocess
import sys
import time
import zipfile
from pathlib import Path
from xml.etree import ElementTree

SCHEMA = "ratchet/v1"
# How many commits on the default branch are searched for a stored number.
WINDOW = 50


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


def count(suite, pattern, reports):
    """How many tests of a suite passed, and how many failed."""
    files = sorted(reports.rglob(pattern))
    if not files:
        raise Failure(f"tests.{suite}: no report matches '{pattern}'. The suite did not run, or left no report.")
    passed = failed = 0
    for file in files:
        try:
            root = ElementTree.parse(file).getroot()
        except ElementTree.ParseError as error:
            raise Failure(f"tests.{suite}: {file.name} is not a JUnit report ({error}).") from error
        for case in root.iter("testcase"):
            if case.find("failure") is not None or case.find("error") is not None:
                failed += 1
            elif case.find("skipped") is None:
                passed += 1
    if passed == 0:
        also = f"; {failed} failed" if failed else ""
        raise Failure(f"tests.{suite}: the report has no test that ran and passed{also}.")
    return passed, failed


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
    if record.get("schema") != SCHEMA:
        raise Failure(f"The numbers stored for tree {tree} have the unknown format {record.get('schema')!r}.")
    return {metric: entry["value"] for metric, entry in record["metrics"].items()}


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
    """The deliberate steps down that were added after a commit: metric -> [(by, reason, file)]."""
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


def compare(now, failed, unread, base, before, steps):
    """One table row per metric, and what is wrong with the numbers that could be read."""
    rows, failures = [], []
    for metric in sorted(now.keys() | unread | before.keys()):
        value, old, broken = now.get(metric, 0), before.get(metric), failed.get(metric, 0)
        allowed = sum(by for by, _, _ in steps.get(metric, []))
        if metric in unread:
            value, verdict = "-", "**no result**"
        elif old is None:
            verdict = "new"
        elif value >= old:
            verdict = "ok"
        elif value >= old - allowed:
            verdict = "lowered: " + "; ".join(f"{reason} ({file})" for _, reason, file in steps[metric])
        elif value + broken >= old - allowed:
            verdict = "**tests failed**"
            failures.append(
                f"{metric}: {value} tests passed, but {old} on the default branch ({base[:9]}), because {broken} failed."
                " None is missing, so repair these instead of declaring a lower number."
            )
        else:
            verdict = "**too low**"
            example = json.dumps({"metric": metric, "by": old - value - broken, "reason": "..."})
            failures.append(
                f"{metric}: {value} tests passed, but {old} on the default branch ({base[:9]})"
                + (f"; {broken} failed and the others did not run" if broken else "")
                + (f", and only {allowed} fewer are declared" if allowed else "")
                + f". If that is on purpose, add .ratchet/<name>.json with {example}."
            )
        rows.append(f"| {metric} | {'-' if old is None else old} | {value} | {broken} | {verdict} |")
    return rows, failures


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
    now, failed, unread, failures = {}, {}, set(), []
    for suite, pattern in suites(os.environ["RATCHET_TESTS"]).items():
        metric = f"tests.{suite}"
        try:
            now[metric], failed[metric] = count(suite, pattern, reports)
        except Failure as failure:
            unread.add(metric)
            failures.append(str(failure))

    try:
        base, before = earlier()
        steps = lowered(base) if base else {}
    except Failure as failure:
        raise Failure("\n".join([*failures, str(failure)])) from failure
    if before is None:
        print("::warning::ratchet: no earlier numbers for this branch, so only a suite without a result can fail.")
    rows, lower = compare(now, failed, unread, base, before or {}, steps)
    failures += lower
    report(rows, failures)
    if failures:
        raise Failure("\n".join(failures))

    # A later change must not be compared with a run that was not complete.
    if any(failed.values()) or os.environ.get("RATCHET_JOB") in ("failure", "cancelled"):
        print("ratchet: this run has failures, so its numbers are not stored.")
        return
    tree = git("rev-parse", "HEAD^{tree}")
    record = {
        "schema": SCHEMA,
        "tree": tree,
        "commit": os.environ.get("GITHUB_SHA", ""),
        "run": os.environ.get("GITHUB_RUN_ID", ""),
        "metrics": {
            metric: {"value": value, "unit": "tests", "direction": "higher"} for metric, value in now.items()
        },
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
