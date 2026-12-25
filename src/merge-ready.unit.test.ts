import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

import { describe, expect, test } from "vitest";
import { parse } from "yaml";

// Exercise the actual Actions runtime script, not a second implementation.
const action = parse(readFileSync(".github/actions/merge-ready/action.yml", "utf8"));
const script: string = action.runs.steps[0].with.script;

function evaluate(
  needs: unknown,
  required: unknown = ["test"],
  allowed: unknown = [],
  { event = "push", passedTree = "", complete = "", outputs = {} as Record<string, string> } = {},
) {
  const failures: string[] = [];
  runInNewContext(script, {
    process: {
      env: {
        MERGE_NEEDS: JSON.stringify(needs),
        MERGE_REQUIRED: JSON.stringify(required),
        MERGE_ALLOW_SKIPPED: JSON.stringify(allowed),
        MERGE_PASSED_TREE: passedTree,
        MERGE_PASSED_TREE_REQUIRED: complete,
        GITHUB_EVENT_NAME: event,
      },
    },
    core: {
      setFailed: (message: string) => failures.push(message),
      info: () => undefined,
      setOutput: (name: string, value: string) => {
        outputs[name] = value;
      },
    },
  });
  return failures;
}

describe("merge-ready action", () => {
  test("accepts successful required validation", () => {
    expect(evaluate({ test: { result: "success" } })).toEqual([]);
  });

  test.each(["failure", "cancelled", "skipped", "pending", undefined])(
    "blocks a required result of %s",
    (result) => {
      expect(evaluate({ test: { result } })).toHaveLength(1);
    },
  );

  test("blocks missing validation even if a skip is allowed", () => {
    expect(evaluate({}, ["test"], ["test"])).toHaveLength(1);
  });

  test("ignores explicitly optional dependencies", () => {
    expect(evaluate({ test: { result: "success" }, optional: { result: "skipped" } })).toEqual([]);
  });

  test("permits docs-only scope after successful classification", () => {
    expect(
      evaluate(
        { scope: { result: "success" }, test: { result: "skipped" } },
        ["scope", "test"],
        ["test"],
      ),
    ).toEqual([]);
  });

  test.each(["failure", "cancelled"])("skip permission never hides %s", (result) => {
    expect(evaluate({ test: { result } }, ["test"], ["test"])).toHaveLength(1);
  });

  test.each([{ required: [] }, { required: ["test", "test"] }, { required: [""] }])(
    "rejects invalid required jobs $required",
    ({ required }) => {
      expect(() => evaluate({}, required)).toThrow();
    },
  );

  test("rejects unknown skip exceptions", () => {
    expect(() => evaluate({}, ["test"], ["typo"])).toThrow();
  });

  test("rejects malformed results", () => {
    expect(() => evaluate(null)).toThrow();
  });

  describe("with a passed tree", () => {
    const plan = (hit: string, result = "success") => ({
      plan: { result, outputs: { hit, key: "passed-tree-ci", run_url: "" } },
    });
    const check = (needs: object, event: string, allowed: string[] = [], complete = "") => {
      const outputs: Record<string, string> = {};
      const failures = evaluate(needs, ["test", "lint"], allowed, {
        event,
        passedTree: "plan",
        complete,
        outputs,
      });
      return { failures, stored: outputs.key };
    };
    const success = { result: "success" };
    const skipped = { result: "skipped" };

    test("accepts skipped jobs after a merge only on a hit", () => {
      const needs = { test: skipped, lint: skipped };
      expect(check({ ...plan("true"), ...needs }, "push").failures).toEqual([]);
      expect(check({ ...plan("false"), ...needs }, "push").failures).toHaveLength(1);
      expect(check({ ...plan("true"), ...needs }, "pull_request").failures).toHaveLength(1);
    });

    test.each(["failure", "cancelled"])("a hit never hides %s", (result) => {
      const needs = { ...plan("true"), test: { result }, lint: skipped };
      expect(check(needs, "push").failures).toHaveLength(1);
    });

    test("remembers only a complete pull request run", () => {
      const complete = { ...plan("false"), test: success, lint: success };
      expect(check(complete, "pull_request").stored).toBe("passed-tree-ci");
      expect(check(complete, "push").stored).toBeUndefined();

      const partial = check({ ...complete, lint: skipped }, "pull_request", ["lint"]);
      expect(partial).toEqual({ failures: [], stored: undefined });
      const failed = check({ ...complete, lint: { result: "failure" } }, "pull_request");
      expect(failed.stored).toBeUndefined();
    });

    test("remembers a run that left out only jobs the run after the merge leaves out too", () => {
      const needs = { ...plan("false"), test: success, lint: skipped };
      const stored = (complete: string) => check(needs, "pull_request", ["lint"], complete).stored;
      expect(stored('["test"]')).toBe("passed-tree-ci");
      expect(stored('["test", "lint"]')).toBeUndefined();
      expect(() => stored("[]")).toThrow("subset");
      expect(() => stored('["typo"]')).toThrow("subset");
    });

    test.each(["failure", "cancelled", "skipped"])("rejects a tree job that was %s", (result) => {
      expect(() =>
        check({ ...plan("true", result), test: success, lint: success }, "push"),
      ).toThrow("did not succeed");
    });
  });
});
