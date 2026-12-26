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

const script = resolve(import.meta.dirname, "../.github/actions/passed-before/passed-before.sh");
const action = resolve(import.meta.dirname, "../.github/actions/passed-before/action.yml");

const REPOSITORY_ID = 4242;

let dir: string;
let repo: string;
let bin: string;

type Artifact = {
  name?: string;
  expired?: boolean;
  created_at?: string;
  run?: number;
  repository?: number;
  head?: number;
};

/** What the stubbed GitHub API answers: a list of artifacts, or a failed request. */
function api(artifacts: Artifact[] | "fails") {
  const body =
    artifacts === "fails"
      ? "echo 'curl: (22) The requested URL returned error: 403' >&2; exit 22"
      : `cat <<'JSON'\n${JSON.stringify({
          artifacts: artifacts.map((artifact) => ({
            name: artifact.name,
            expired: artifact.expired ?? false,
            created_at: artifact.created_at ?? "2026-12-20T10:00:00Z",
            workflow_run: {
              id: artifact.run ?? 7,
              repository_id: artifact.repository ?? REPOSITORY_ID,
              head_repository_id: artifact.head ?? REPOSITORY_ID,
            },
          })),
        })}\nJSON`;
  const path = join(bin, "curl");
  writeFileSync(path, `#!/usr/bin/env bash\necho "$*" >> "${dir}/curl.log"\n${body}\n`);
  chmodSync(path, 0o755);
}

function git(...args: string[]) {
  const result = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(result.stderr);
  }
}

function commit(files: Record<string, string>) {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(repo, name, ".."), { recursive: true });
    writeFileSync(join(repo, name), content);
  }
  git("add", "-A");
  git("commit", "-q", "-m", "change");
}

function run(mode: string, env: Record<string, string> = {}) {
  const outputPath = join(dir, "github-output");
  const envPath = join(dir, "github-env");
  writeFileSync(outputPath, "");
  writeFileSync(envPath, "");
  const result = spawnSync("bash", [script, mode], {
    cwd: repo,
    encoding: "utf8",
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: dir,
      RUNNER_TEMP: dir,
      RUNNER_OS: "Linux",
      RUNNER_ARCH: "X64",
      ImageOS: "ubuntu24",
      GITHUB_OUTPUT: outputPath,
      GITHUB_ENV: envPath,
      GITHUB_REPOSITORY: "owner/repo",
      GITHUB_REPOSITORY_ID: String(REPOSITORY_ID),
      GITHUB_RUN_ATTEMPT: "1",
      GH_TOKEN: "token",
      PASSED_CHECK: "unit tests",
      PASSED_PATHS: "src",
      ...env,
    },
  });
  const pairs = (path: string) =>
    Object.fromEntries(
      readFileSync(path, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
    );
  const asked = existsSync(join(dir, "curl.log"));
  return { ...result, outputs: pairs(outputPath), exported: pairs(envPath), asked };
}

const keyOf = (env: Record<string, string> = {}) => {
  const result = run("check", { PASSED_ENABLED: "false", ...env });
  expect(result.status, result.stderr).toBe(0);
  return result.outputs.key;
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "passed-before-test-"));
  repo = join(dir, "repo");
  bin = join(dir, "bin");
  mkdirSync(repo);
  mkdirSync(bin);
  git("init", "-q");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "Test");
  commit({ "src/a.ts": "a", "src/b.ts": "b", "docs/guide.md": "guide" });
  api([]);
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("passed-before action", () => {
  it("wires the lookup, the marker and its upload", () => {
    const source = readFileSync(action, "utf8");
    expect(source).toContain('bash "$GITHUB_ACTION_PATH/passed-before.sh" check');
    expect(source).toContain('bash "$GITHUB_ACTION_PATH/passed-before.sh" record');
    expect(source).toContain("steps.record.outputs.record == 'true'");
    expect(source).toContain("actions/upload-artifact@");
  });

  it("keys on the content of the listed paths, the check's name, the platform and the extra text", () => {
    const first = keyOf();
    expect(first).toMatch(/^passed-unit-tests-[0-9a-f]{64}$/);
    expect(keyOf()).toBe(first);
    expect(keyOf({ PASSED_CHECK: "other" })).not.toBe(first);
    expect(keyOf({ PASSED_EXTRA: "node 24" })).not.toBe(first);
    expect(keyOf({ RUNNER_OS: "macOS" })).not.toBe(first);

    commit({ "docs/guide.md": "a new guide" });
    expect(keyOf(), "a file outside the listed paths").toBe(first);
    expect(keyOf({ PASSED_PATHS: ".\n:(exclude)docs" })).toBe(keyOf({ PASSED_PATHS: "src" }));

    commit({ "src/a.ts": "changed" });
    const changed = keyOf();
    expect(changed, "a file inside the listed paths").not.toBe(first);

    commit({ "src/a.ts": "a" });
    expect(keyOf(), "the same content again, on a later commit").toBe(first);
  });

  it("refuses a key that could never change", () => {
    const misspelt = run("check", { PASSED_PATHS: "src\nscr/missing" });
    expect(misspelt.status).toBe(2);
    expect(misspelt.stderr).toContain("path 'scr/missing' matches no tracked file");

    const onlyExclusions = run("check", { PASSED_PATHS: ":(exclude)docs" });
    expect(onlyExclusions.status).toBe(2);
    expect(onlyExclusions.stderr).toContain("only exclusions");

    const nothing = run("check", { PASSED_PATHS: "", PASSED_EXTRA: "" });
    expect(nothing.status).toBe(2);
    expect(nothing.stderr).toContain("nothing to key on");

    expect(run("check", { PASSED_CHECK: "!!" }).status).toBe(2);
    expect(run("check", { PASSED_PATHS: "", PASSED_EXTRA: "digest" }).status).toBe(0);
    expect(run("verify").status).toBe(2);
  });

  it("reports a hit for a retained marker that a run of this repository stored", () => {
    const name = keyOf();
    rmSync(join(dir, "curl.log"), { force: true });
    api([
      { name, run: 11, created_at: "2026-12-19T08:00:00Z" },
      { name, run: 12, created_at: "2026-12-21T08:00:00Z" },
    ]);
    const result = run("check");
    expect(result.status, result.stderr).toBe(0);
    expect(result.outputs.hit).toBe("true");
    expect(result.outputs.key).toBe(name);
    expect(result.outputs.run_url).toBe("https://github.com/owner/repo/actions/runs/12");
    expect(result.exported[`PASSED_BEFORE_HIT_${name.slice(-64)}`]).toBe("true");
    expect(readFileSync(join(dir, "curl.log"), "utf8")).toContain(
      `/repos/owner/repo/actions/artifacts?name=${name}&per_page=30`,
    );
  });

  it("runs the check when the only markers are expired, from a fork, or under another name", () => {
    const name = keyOf();
    for (const artifact of [
      { name, expired: true },
      { name, head: 9999 },
      { name, repository: 9999, head: 9999 },
      { name: `${name}-other` },
    ]) {
      api([artifact]);
      const result = run("check");
      expect(result.status, result.stderr).toBe(0);
      expect(result.outputs.hit, JSON.stringify(artifact)).toBe("false");
      expect(result.exported).toEqual({});
    }
  });

  it("runs the check when the artifacts cannot be listed", () => {
    api("fails");
    const result = run("check");
    expect(result.status, result.stderr).toBe(0);
    expect(result.outputs.hit).toBe("false");
    expect(result.stderr).toContain("::warning::");
  });

  it("does not look for a marker when switched off or on a re-run", () => {
    const name = keyOf();
    api([{ name }]);
    rmSync(join(dir, "curl.log"), { force: true });
    const cases: Record<string, string>[] = [
      { PASSED_ENABLED: "false" },
      { GITHUB_RUN_ATTEMPT: "2" },
    ];
    for (const env of cases) {
      const result = run("check", env);
      expect(result.status, result.stderr).toBe(0);
      expect(result.outputs.hit).toBe("false");
      expect(result.outputs.key).toBe(name);
      expect(result.asked).toBe(false);
    }
  });

  it("is no hit once a cache that the check fills is gone", () => {
    const name = keyOf();
    const caches = {
      PASSED_CACHES: "v0-rust-tests-\nv0-rust-page-\n",
      GITHUB_REF: "refs/heads/main",
    };
    api([{ name }]);
    const list = readFileSync(join(bin, "curl"), "utf8").split("\n").slice(2).join("\n");
    /** Answers a question for a cache whose key contains `prefix` with `count`, any other with one. */
    const counting = (prefix: string, count: string) =>
      writeFileSync(
        join(bin, "curl"),
        `#!/usr/bin/env bash
echo "$*" >> "${dir}/curl.log"
case "$*" in
*actions/caches?key=${prefix}*) echo '{"total_count":${count}}'; exit ;;
*actions/caches?*) echo '{"total_count":1}'; exit ;;
esac
${list}
`,
      );
    counting("v0-rust-page-", "2");
    expect(run("check", caches).outputs.hit).toBe("true");
    expect(readFileSync(join(dir, "curl.log"), "utf8")).toContain(
      "actions/caches?key=v0-rust-page-&ref=refs/heads/main",
    );
    for (const count of ["0", "null"]) {
      counting("v0-rust-page-", count);
      const result = run("check", caches);
      expect(result.status, result.stderr).toBe(0);
      expect(result.outputs.hit, count).toBe("false");
      expect(result.exported).toEqual({});
    }
  });

  it("prepares a marker after a real pass and leaves the earlier one alone after a skip", () => {
    const name = keyOf();
    const passed = run("record", { PASSED_KEY: name, GITHUB_RUN_ID: "31", GITHUB_SHA: "abc" });
    expect(passed.status, passed.stderr).toBe(0);
    expect(passed.outputs.record).toBe("true");
    const marker = readFileSync(passed.outputs.path!, "utf8");
    expect(marker).toContain(`key=${name}\n`);
    expect(marker).toContain("run=31\n");

    const skipped = run("record", {
      PASSED_KEY: name,
      [`PASSED_BEFORE_HIT_${name.slice(-64)}`]: "true",
    });
    expect(skipped.status, skipped.stderr).toBe(0);
    expect(skipped.outputs.record).toBe("false");
    expect(skipped.outputs.path).toBeUndefined();

    expect(run("record", { PASSED_KEY: "passed-anything" }).status).toBe(2);
  });
});

describe("passed-before filter", () => {
  const matrix = {
    include: [
      { name: "kits", inputs: "digest-kits", timeout: 30 },
      { name: "oracles/tree", inputs: "digest-tree", timeout: 100 },
      { name: "recipes", inputs: "", timeout: 60 },
    ],
  };
  /** The key the job of one matrix entry computes in its own check step. */
  const keyOfJob = (name: string, inputs: string) =>
    keyOf({
      PASSED_CHECK: `blender-script-${name}`,
      PASSED_PATHS: "",
      PASSED_EXTRA: inputs,
    });
  const filter = (env: Record<string, string> = {}, input: unknown = matrix) =>
    run("filter", {
      PASSED_CHECK: "blender-script-",
      PASSED_PATHS: "",
      PASSED_MATRIX: JSON.stringify(input, null, 2),
      ...env,
    });
  const asked = () => readFileSync(join(dir, "curl.log"), "utf8").trim().split("\n");

  it("is wired into the action", () => {
    const source = readFileSync(action, "utf8");
    expect(source).toContain('bash "$GITHUB_ACTION_PATH/passed-before.sh" filter');
    expect(source).toContain("steps.filter.outputs.matrix");
    expect(source).toContain("steps.filter.outputs.remaining");
  });

  it("takes out the jobs whose own key already passed and keeps the others whole", () => {
    const tree = keyOfJob("oracles/tree", "digest-tree");
    rmSync(join(dir, "curl.log"), { force: true });
    api([{ name: tree, run: 21, created_at: "2026-12-22T09:00:00Z" }]);

    const result = filter();
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.outputs.matrix!)).toEqual({
      include: [matrix.include[0], matrix.include[2]],
    });
    expect(result.outputs.matrix).not.toContain("\n");
    expect(result.outputs.remaining).toBe("2");
    expect(JSON.parse(result.outputs.skipped!)).toEqual([
      {
        name: "oracles/tree",
        run_url: "https://github.com/owner/repo/actions/runs/21",
        created: "2026-12-22T09:00:00Z",
      },
    ]);
    expect(result.stdout).toContain("'blender-script-oracles/tree' already passed");
    // The entry without a digest has no key, so nothing is asked for it.
    expect(asked()).toHaveLength(2);
  });

  it("keeps a job whose digest differs from the one that passed", () => {
    api([{ name: keyOfJob("oracles/tree", "another-digest") }]);
    const result = filter();
    expect(result.status, result.stderr).toBe(0);
    expect(result.outputs.remaining).toBe("3");
    expect(result.outputs.skipped).toBe("[]");
  });

  it("reports an emptied matrix, which no job may start on", () => {
    const only = { include: [matrix.include[1]], extra: "kept" };
    api([{ name: keyOfJob("oracles/tree", "digest-tree") }]);
    const result = filter({}, only);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.outputs.matrix!)).toEqual({
      include: [],
      extra: "kept",
    });
    expect(result.outputs.remaining).toBe("0");

    const empty = filter({}, { include: [] });
    expect(empty.status, empty.stderr).toBe(0);
    expect(empty.outputs.remaining).toBe("0");
  });

  it("keeps every job when switched off or on a re-run, without asking", () => {
    api([
      { name: keyOfJob("oracles/tree", "digest-tree") },
      { name: keyOfJob("kits", "digest-kits") },
    ]);
    rmSync(join(dir, "curl.log"), { force: true });
    const cases: Record<string, string>[] = [
      { PASSED_ENABLED: "false" },
      { GITHUB_RUN_ATTEMPT: "2" },
    ];
    for (const env of cases) {
      const result = filter(env);
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.outputs.matrix!)).toEqual(matrix);
      expect(result.outputs.remaining).toBe("3");
      expect(result.asked).toBe(false);
    }
  });

  it("stops asking after one failed request and keeps the rest", () => {
    rmSync(join(dir, "curl.log"), { force: true });
    api("fails");
    const result = filter();
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.outputs.matrix!)).toEqual(matrix);
    expect(result.outputs.remaining).toBe("3");
    expect(result.stderr).toContain("stopped looking after a failed request");
    expect(asked()).toHaveLength(1);
  });

  it("does not match a job that runs on another platform than the planning job", () => {
    api([
      {
        name: keyOf({
          PASSED_CHECK: "blender-script-kits",
          PASSED_PATHS: "",
          PASSED_EXTRA: "digest-kits",
          RUNNER_OS: "macOS",
        }),
      },
    ]);
    expect(filter().outputs.remaining).toBe("3");
  });

  it("refuses a matrix it cannot read", () => {
    const text = run("filter", {
      PASSED_CHECK: "job-",
      PASSED_PATHS: "",
      PASSED_MATRIX: "[]",
    });
    expect(text.status).toBe(2);
    expect(text.stderr).toContain("'include' list");

    const unnamed = filter({}, { include: [{ inputs: "digest" }] });
    expect(unnamed.status).toBe(2);
    expect(unnamed.stderr).toContain("needs 'name'");
  });
});

describe("passed-before tree", () => {
  const workflow = ".github/workflows/ci.yml";
  const passedRun = {
    event: "pull_request",
    path: workflow,
    status: "completed",
    conclusion: "success" as string | null,
  };

  /** Answers the artifact list with one marker, and each question for a run with the next of `runs`. */
  function markerFrom(name: string, runs: (typeof passedRun)[]) {
    api([{ name, run: 51 }]);
    const list = readFileSync(join(bin, "curl"), "utf8").split("\n").slice(2).join("\n");
    runs.forEach((answer, index) =>
      writeFileSync(join(dir, `run-${index + 1}`), JSON.stringify(answer)),
    );
    writeFileSync(
      join(bin, "curl"),
      `#!/usr/bin/env bash
if [[ "$*" == */actions/runs/51/artifacts* ]]; then
  cat "${dir}/artifacts"
  exit
fi
if [[ "$*" == */actions/runs/51* ]]; then
  echo asked >> "${dir}/runs.log"
  cat "${dir}/run-$(wc -l < "${dir}/runs.log" | tr -d ' ')"
  exit
fi
${list}
`,
    );
    rmSync(join(dir, "runs.log"), { force: true });
  }

  const revision = (name = "HEAD") =>
    spawnSync("git", ["rev-parse", name], { cwd: repo, encoding: "utf8" }).stdout.trim();

  const tree = (env: Record<string, string> = {}, mode = "tree") =>
    run(mode, {
      PASSED_CHECK: "",
      PASSED_PATHS: "",
      PASSED_WAIT: "0",
      GITHUB_WORKFLOW_REF: `owner/repo/${workflow}@refs/heads/main`,
      GITHUB_EVENT_NAME: "push",
      GITHUB_SHA: revision(),
      ...env,
    });

  /** A pull request's run, on the merge of `head` into the checked out branch. */
  function pullRequest(head: string, env: Record<string, string> = {}) {
    git("merge", "-q", "--no-ff", "-m", "merge", head);
    const event = join(dir, "event.json");
    writeFileSync(event, JSON.stringify({ pull_request: { head: { sha: revision(head) } } }));
    return tree({ GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: event, ...env });
  }

  function branch() {
    git("checkout", "-q", "-b", "topic");
    commit({ "src/a.ts": "topic" });
    git("checkout", "-q", "-");
  }

  /** The key of a green pull request run, with its squash merge checked out. */
  function squashMerged() {
    branch();
    const base = revision();
    const { outputs } = pullRequest("topic");
    git("reset", "-q", "--hard", base);
    git("merge", "-q", "--squash", "topic");
    git("commit", "-q", "-m", "squashed");
    return outputs.key!;
  }

  it("finds the pull request run of the same tree after a squash merge", () => {
    const key = squashMerged();
    expect(key).toMatch(/^passed-tree-github-workflows-ci-yml-[0-9a-f]{64}$/);
    markerFrom(key, [passedRun]);
    const result = tree();
    expect(result.status, result.stderr).toBe(0);
    expect(result.outputs).toEqual({
      key,
      hit: "true",
      run_id: "51",
      run_url: "https://github.com/owner/repo/actions/runs/51",
    });
    markerFrom(key, [passedRun]);
    expect(
      tree({
        GITHUB_EVENT_NAME: "workflow_run",
        GITHUB_WORKFLOW_REF: "owner/repo/.github/workflows/pages.yml@refs/heads/main",
        PASSED_WORKFLOW: workflow,
      }).outputs.run_id,
      "asked by another workflow",
    ).toBe("51");
  });

  it("misses when the tree, the workflow or the extra text differs", () => {
    markerFrom(squashMerged(), [passedRun]);
    expect(tree({ PASSED_EXTRA: "other" }).outputs.hit).toBe("false");
    expect(tree({ PASSED_WORKFLOW: ".github/workflows/other.yml" }).outputs.hit).toBe("false");
    commit({ "docs/guide.md": "changed on main" });
    expect(tree().outputs.hit).toBe("false");
  });

  it.each([
    { conclusion: "failure" },
    { conclusion: "cancelled" },
    { event: "push" },
    { path: ".github/workflows/other.yml" },
  ])("does not trust a marker of a run with %o", (difference) => {
    markerFrom(squashMerged(), [{ ...passedRun, ...difference }]);
    const result = tree();
    expect(result.status, result.stderr).toBe(0);
    expect(result.outputs.hit).toBe("false");
  });

  it("waits for a run that is about to end, but not for ever", () => {
    const key = squashMerged();
    const running = { ...passedRun, status: "in_progress", conclusion: null };
    markerFrom(key, [running, passedRun]);
    expect(tree().outputs.hit).toBe("true");
    markerFrom(key, [running, running, running, running]);
    expect(tree().outputs.hit).toBe("false");
  });

  it("validates in full on a re-run, when switched off, on other events and when GitHub does not answer", () => {
    const key = squashMerged();
    const cases: Record<string, string>[] = [
      { GITHUB_RUN_ATTEMPT: "2" },
      { PASSED_ENABLED: "false" },
      { GITHUB_EVENT_NAME: "schedule" },
      { GITHUB_EVENT_NAME: "workflow_dispatch" },
    ];
    for (const env of cases) {
      markerFrom(key, [passedRun]);
      expect(tree(env).outputs.hit, JSON.stringify(env)).toBe("false");
    }
    api("fails");
    const result = tree();
    expect(result.status, result.stderr).toBe(0);
    expect(result.outputs.hit).toBe("false");
  });

  it("answers a merge queue only when the workflow asks for it, by the same rules", () => {
    const key = squashMerged();
    const queue = { GITHUB_EVENT_NAME: "merge_group" };
    const asked = { ...queue, PASSED_MERGE_QUEUE: "true" };
    const hit = (env: Record<string, string>, answer = passedRun) => {
      markerFrom(key, [answer]);
      const result = tree(env);
      expect(result.status, result.stderr).toBe(0);
      return result.outputs.hit;
    };
    expect(hit(queue)).toBe("false");
    expect(hit({ ...queue, PASSED_MERGE_QUEUE: "false" })).toBe("false");
    expect(hit(asked)).toBe("true");
    expect(hit({ ...asked, PASSED_EXTRA: "another live build" })).toBe("false");
    expect(hit({ ...asked, PASSED_ENABLED: "false" })).toBe("false");
    expect(hit({ ...asked, GITHUB_RUN_ATTEMPT: "2" })).toBe("false");
    expect(hit(asked, { ...passedRun, conclusion: "cancelled" })).toBe("false");
    expect(hit(asked, { ...passedRun, event: "merge_group" })).toBe("false");
    expect(hit({ ...asked, GITHUB_EVENT_NAME: "workflow_dispatch" })).toBe("false");
    commit({ "src/b.ts": "the queue's base moved on" });
    expect(hit(asked)).toBe("false");
  });

  it("finds that run for a job that takes a result from it, on any event and on a re-run", () => {
    const key = squashMerged();
    const cases: Record<string, string>[] = [
      { GITHUB_EVENT_NAME: "push" },
      { GITHUB_EVENT_NAME: "workflow_dispatch" },
      { GITHUB_RUN_ATTEMPT: "2" },
    ];
    for (const env of cases) {
      markerFrom(key, [passedRun]);
      const result = tree(env, "find");
      expect(result.status, result.stderr).toBe(0);
      // Without a key: this answer must not stand for a validated run.
      expect(result.outputs, JSON.stringify(env)).toEqual({
        key: "",
        hit: "true",
        run_id: "51",
        run_url: "https://github.com/owner/repo/actions/runs/51",
      });
    }
    markerFrom(key, [{ ...passedRun, conclusion: "failure" }]);
    expect(tree({}, "find").outputs.hit).toBe("false");
  });

  it.each(["tree", "find"])("mode %s wants a named artifact to be there still", (mode) => {
    const key = squashMerged();
    const hit = (artifacts: unknown) => {
      writeFileSync(join(dir, "artifacts"), JSON.stringify(artifacts));
      markerFrom(key, [passedRun]);
      return tree({ PASSED_ARTIFACT: "oracle-report" }, mode).outputs.hit;
    };
    expect(hit({ artifacts: [{ name: "oracle-report", expired: false }] })).toBe("true");
    expect(hit({ artifacts: [{ name: "oracle-report", expired: true }] })).toBe("false");
    expect(hit({ artifacts: [] })).toBe("false");
    expect(hit("not an answer")).toBe("false");
  });

  it("gives a pull request no answer, and a key only if its head has the tree of its merge result", () => {
    branch();
    const upToDate = pullRequest("topic");
    expect(upToDate.status, upToDate.stderr).toBe(0);
    expect(upToDate.outputs.key).toMatch(/^passed-tree-/);
    expect(upToDate.outputs.hit).toBe("false");
    expect(upToDate.asked).toBe(false);

    git("reset", "-q", "--hard", "HEAD^");
    commit({ "src/b.ts": "main moved on" });
    expect(pullRequest("topic").outputs.key, "behind its base").toBe("");
  });

  it("gives no key for a checkout that is not the merge result or lacks the head", () => {
    branch();
    expect(pullRequest("topic", { GITHUB_SHA: revision("topic") }).outputs.key).toBe("");
    const event = join(dir, "event.json");
    writeFileSync(event, JSON.stringify({ pull_request: { head: { sha: "f".repeat(40) } } }));
    const shallow = tree({ GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: event });
    expect(shallow.status, shallow.stderr).toBe(0);
    expect(shallow.outputs.key).toBe("");
    expect(shallow.stdout).toContain("fetch-depth: 2");
  });
});
