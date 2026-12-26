import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";

const directory = resolve(import.meta.dirname, "../.github/actions/ratchet");
const REPOSITORY_ID = 4242;

let dir: string;
let repo: string;
let reports: string;

function command(name: string, args: string[], cwd = repo) {
  const result = spawnSync(name, args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(result.stderr);
  }
  return result.stdout.trim();
}

const git = (...args: string[]) => command("git", args);
const treeOf = (revision: string) => git("rev-parse", `${revision}^{tree}`);

function commit(files: Record<string, string>) {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(repo, name, ".."), { recursive: true });
    writeFileSync(join(repo, name), content);
  }
  git("add", "-A");
  git("commit", "-q", "-m", "change");
}

const declaration = (
  by: unknown,
  reason: unknown = "The legacy canvas is gone.",
  metric = "tests.unit",
) => JSON.stringify({ metric, by, reason });

/** The numbers a run stored for the tree of a revision. */
function store(revision: string, tests: Record<string, number>, { head = REPOSITORY_ID } = {}) {
  const tree = treeOf(revision);
  const metrics = Object.entries(tests).map(([suite, value]) => [
    `tests.${suite}`,
    { value, unit: "tests", direction: "higher" },
  ]);
  const record = { schema: "ratchet/v1", metrics: Object.fromEntries(metrics) };
  writeFileSync(join(dir, "ratchet.json"), JSON.stringify(record));
  command("python3", ["-m", "zipfile", "-c", `zip-${tree}`, "ratchet.json"], dir);
  const artifact = {
    id: tree,
    name: `ratchet-${tree}`,
    expired: false,
    created_at: "2026-12-26T10:00:00Z",
    workflow_run: { repository_id: REPOSITORY_ID, head_repository_id: head },
  };
  writeFileSync(join(dir, `list-ratchet-${tree}`), JSON.stringify({ artifacts: [artifact] }));
}

const FAILED = '<testcase name="x"><failure/></testcase>';

/** A JUnit report in the artifact of one job. */
function report(name: string, passed: number, others = "") {
  const cases = Array.from({ length: passed }, (_, index) => `<testcase name="t${index}"/>`);
  mkdirSync(join(reports, `${name}-artifacts`), { recursive: true });
  writeFileSync(
    join(reports, `${name}-artifacts`, `${name}.xml`),
    `<testsuites><testsuite>${cases.join("")}${others}</testsuite></testsuites>`,
  );
}

function ratchet(tests = "unit: unit*.xml", job = "success") {
  const output = join(dir, "output");
  writeFileSync(output, "");
  const result = spawnSync("python3", [join(directory, "ratchet.py")], {
    cwd: repo,
    encoding: "utf8",
    env: {
      PATH: `${join(dir, "bin")}:${process.env.PATH}`,
      HOME: dir,
      RUNNER_TEMP: dir,
      GITHUB_OUTPUT: output,
      GITHUB_REPOSITORY: "owner/repo",
      GITHUB_REPOSITORY_ID: String(REPOSITORY_ID),
      RATCHET_CHECKOUT: ".",
      RATCHET_JOB: job,
      RATCHET_REPORTS: reports,
      RATCHET_TESTS: tests,
      RATCHET_WAIT: "0",
    },
  });
  const path = join(dir, "ratchet", "ratchet.json");
  return {
    status: result.status,
    log: result.stdout + result.stderr,
    output: readFileSync(output, "utf8"),
    stored: existsSync(path) ? JSON.parse(readFileSync(path, "utf8")).metrics : undefined,
  };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ratchet-test-"));
  repo = join(dir, "repo");
  reports = join(dir, "reports");
  for (const path of [repo, reports, join(dir, "bin")]) {
    mkdirSync(path);
  }
  const gh = join(dir, "bin", "gh");
  writeFileSync(
    gh,
    `#!/usr/bin/env bash
[[ ! -e "${dir}/down" ]] || { echo "HTTP 502" >&2; exit 1; }
case "$2" in
repos/owner/repo/actions/artifacts\\?name=*)
  name=\${2#*name=}
  cat "${dir}/list-\${name%%&*}" 2>/dev/null || echo '{"artifacts":[]}' ;;
repos/owner/repo/actions/artifacts/*/zip)
  id=\${2%/zip}
  cat "${dir}/zip-\${id##*/}" ;;
*) echo "unexpected: $*" >&2; exit 1 ;;
esac
`,
  );
  chmodSync(gh, 0o755);
  git("init", "-q");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "Test");
  commit({ "a.ts": "on main" });
  commit({ "a.ts": "the change" });
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("ratchet action", () => {
  it("passes on an equal number and stores it for this tree", () => {
    store("HEAD^", { unit: 5 });
    report("unit", 5);
    const result = ratchet();
    expect(result.status, result.log).toBe(0);
    expect(result.log).toContain("| tests.unit | 5 | 5 | 0 | ok |");
    expect(result.output).toContain(`name=ratchet-${treeOf("HEAD")}\n`);
    expect(result.stored).toEqual({
      "tests.unit": { value: 5, unit: "tests", direction: "higher" },
    });
  });

  it("tightens by itself: a higher number is what the next change is compared with", () => {
    store("HEAD^", { unit: 5 });
    report("unit", 7);
    const higher = ratchet();
    expect(higher.status, higher.log).toBe(0);

    store("HEAD", { unit: higher.stored["tests.unit"].value });
    commit({ "a.ts": "the next change" });
    report("unit", 6);
    expect(ratchet().status).toBe(1);
  });

  it("fails on a lower number, says how to declare it and stores nothing", () => {
    store("HEAD^", { unit: 5 });
    report("unit", 3);
    const result = ratchet();
    expect(result.status).toBe(1);
    expect(result.log).toContain("::error::ratchet: tests.unit: 3 tests passed, but 5");
    expect(result.log).toContain('{"metric": "tests.unit", "by": 2, "reason": "..."}');
    expect(result.output).toBe("");
    expect(result.stored).toBeUndefined();
  });

  it("does not count tests that were skipped", () => {
    store("HEAD^", { unit: 5 });
    report("unit", 4, '<testcase name="off"><skipped/></testcase>');
    expect(ratchet().log).toContain('"by": 1');
  });

  it("names failed tests as failed, and asks for no declaration", () => {
    store("HEAD^", { unit: 5 });
    report("unit", 3, FAILED + FAILED);
    const result = ratchet();
    expect(result.status).toBe(1);
    expect(result.log).toContain("| tests.unit | 5 | 3 | 2 | **tests failed** |");
    expect(result.log).toContain("because 2 failed. None is missing");
    expect(result.log).not.toContain(".ratchet/<name>.json");
  });

  it("still sees missing tests beside failed ones, and asks to declare only those", () => {
    store("HEAD^", { unit: 9 });
    report("unit", 3, FAILED + FAILED);
    const result = ratchet();
    expect(result.status).toBe(1);
    expect(result.log).toContain("2 failed and the others did not run");
    expect(result.log).toContain('"by": 4');
  });

  it("reports a missing suite beside a failed one, with or without an earlier number", () => {
    const tests = "unit: unit*.xml\nbrowser: browser*.xml";
    report("unit", 3, FAILED);
    const first = ratchet(tests, "failure");
    expect(first.status).toBe(1);
    expect(first.log).toContain("Ratchet: failed");
    expect(first.log).toContain("| tests.browser | - | - | 0 | **no result** |");
    expect(first.log).toContain("::error::ratchet: tests.browser: no report matches");

    store("HEAD^", { unit: 4, browser: 9 });
    const later = ratchet(tests, "failure");
    expect(later.status).toBe(1);
    expect(later.log).toContain("| tests.browser | 9 | - | 0 | **no result** |");
    expect(later.log).toContain("| tests.unit | 4 | 3 | 1 | **tests failed** |");
  });

  it("stores nothing from a run with a failure, in its tests or elsewhere in the job", () => {
    report("unit", 5, FAILED);
    const failedTest = ratchet();
    report("unit", 5);
    for (const result of [failedTest, ratchet(undefined, "failure")]) {
      expect(result.status, result.log).toBe(0);
      expect(result.log).toContain("its numbers are not stored");
      expect(result.output).toBe("");
      expect(result.stored).toBeUndefined();
    }
  });

  it("passes on a lower number that the change declares with a reason", () => {
    store("HEAD^", { unit: 5 });
    commit({ ".ratchet/legacy-canvas.json": declaration(2) });
    git("reset", "-q", "--soft", "HEAD~2");
    git("commit", "-q", "-m", "the change with its declaration");
    report("unit", 3);
    const result = ratchet();
    expect(result.status, result.log).toBe(0);
    expect(result.log).toContain(
      "lowered: The legacy canvas is gone. (.ratchet/legacy-canvas.json)",
    );
    expect(result.stored["tests.unit"].value).toBe(3);

    report("unit", 2);
    expect(ratchet().log).toContain("only 2 fewer are declared");
  });

  it("counts a declaration once: later changes start from the lower number", () => {
    commit({ ".ratchet/legacy-canvas.json": declaration(2) });
    store("HEAD", { unit: 3 });
    commit({ "a.ts": "a later change" });
    report("unit", 2);
    expect(ratchet().status).toBe(1);
  });

  it("looks further back where a commit stored nothing, and takes the steps down since then", () => {
    store("HEAD^", { unit: 5 });
    commit({ ".ratchet/legacy-canvas.json": declaration(2) });
    commit({ "a.ts": "a later change" });
    report("unit", 3);
    const result = ratchet();
    expect(result.status, result.log).toBe(0);
    report("unit", 2);
    expect(ratchet().status).toBe(1);
  });

  it.each([
    ["no reason", declaration(2, " ")],
    ["no number", declaration("all")],
    ["a step up", declaration(-2)],
    ["not JSON", "two fewer"],
  ])("refuses a declaration with %s", (_, content) => {
    store("HEAD^", { unit: 5 });
    commit({ ".ratchet/step.json": content });
    report("unit", 5);
    const result = ratchet();
    expect(result.status).toBe(1);
    expect(result.log).toContain(".ratchet/step.json");
  });

  it("fails without a report, with or without an earlier number", () => {
    const tests = "unit: unit*.xml\nbrowser: browser*.xml";
    report("unit", 5);
    for (const known of [false, true]) {
      if (known) {
        store("HEAD^", { unit: 5, browser: 9 });
      }
      const result = ratchet(tests);
      expect(result.status).toBe(1);
      expect(result.log).toContain("tests.browser: no report matches 'browser*.xml'");
    }
  });

  it("fails on a report in which nothing passed or that cannot be read", () => {
    report("unit", 0);
    expect(ratchet().log).toContain("no test that ran and passed");
    writeFileSync(join(reports, "unit-artifacts", "unit.xml"), "<testsuites>");
    const broken = ratchet();
    expect(broken.status).toBe(1);
    expect(broken.log).toContain("not a JUnit report");
  });

  it("fails when a suite is taken out of the workflow without a declaration", () => {
    store("HEAD^", { unit: 5, browser: 9 });
    report("unit", 5);
    const result = ratchet();
    expect(result.status).toBe(1);
    expect(result.log).toContain("tests.browser: 0 tests passed, but 9");

    commit({
      ".ratchet/browser.json": declaration(9, "Moved to its own repository.", "tests.browser"),
    });
    expect(ratchet().status).toBe(0);
  });

  it("adds up the reports of shards", () => {
    store("HEAD^", { unit: 5 });
    report("unit-1", 2);
    report("unit-2", 3);
    const result = ratchet();
    expect(result.status, result.log).toBe(0);
    expect(result.stored["tests.unit"].value).toBe(5);
  });

  it("starts without an earlier number, and never takes one from a fork", () => {
    report("unit", 5);
    store("HEAD^", { unit: 99 }, { head: 9999 });
    const result = ratchet();
    expect(result.status, result.log).toBe(0);
    expect(result.log).toContain("::warning::ratchet: no earlier numbers");
    expect(result.stored["tests.unit"].value).toBe(5);
  });

  it("fails when GitHub does not answer, because a drop would go unnoticed", () => {
    report("unit", 5);
    writeFileSync(join(dir, "down"), "");
    const result = ratchet("unit: unit*.xml\nbrowser: browser*.xml");
    expect(result.status).toBe(1);
    expect(result.log).toContain("HTTP 502");
    expect(result.log).toContain("tests.browser: no report matches");
  });

  it("refuses a list of suites it cannot read", () => {
    for (const tests of ["", "unit", "unit: a.xml\nunit: b.xml"]) {
      expect(ratchet(tests).status, tests).toBe(1);
    }
  });

  it("stores under the names the script looks for", () => {
    const action = parse(readFileSync(join(directory, "action.yml"), "utf8"));
    const [checkout, , compare, upload] = action.runs.steps;
    expect(compare.env.RATCHET_JOB).toBe("${{ job.status }}");
    expect(upload.if).toBe("${{ steps.compare.outputs.name != '' }}");
    // One more commit than the script searches: the first is the change itself.
    expect(readFileSync(join(directory, "ratchet.py"), "utf8")).toContain(
      `WINDOW = ${checkout.with["fetch-depth"] - 1}\n`,
    );
    expect(upload.with.name).toBe(`\${{ steps.${compare.id}.outputs.name }}`);
    expect(upload.with.path).toBe(`\${{ steps.${compare.id}.outputs.path }}`);
  });
});
