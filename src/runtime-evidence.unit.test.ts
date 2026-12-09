import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, test } from "vitest";
import { parse } from "yaml";

type WorkflowStep = {
  name?: string;
  run?: string;
  uses?: string;
  if?: string;
};

type RuntimeEvidenceWorkflow = {
  on: { workflow_call: { inputs: Record<string, { required?: boolean; default?: unknown }> } };
  jobs: { "runtime-evidence": { steps: WorkflowStep[] } };
};

const source = readFileSync(
  new URL("../.github/workflows/runtime-evidence.yml", import.meta.url),
  "utf8",
);
const workflow = parse(source) as RuntimeEvidenceWorkflow;
const steps = workflow.jobs["runtime-evidence"].steps;

describe("callable runtime evidence transport", () => {
  test("requires exact profiler pin and caller-owned comparable workloads", () => {
    const inputs = workflow.on.workflow_call.inputs;
    for (const name of ["workloads", "workload_files", "profiler_revision"]) {
      expect(inputs[name]?.required).toBe(true);
    }
    expect(inputs.prime_command?.required).not.toBe(true);
    expect(inputs.moonlight_revision?.required).not.toBe(true);
    expect(inputs.browser).toMatchObject({ required: false, default: false });
    for (const name of [
      "browser_bun_version",
      "browser_site_directory",
      "browser_server_log_id",
      "browser_preflight_command",
      "browser_build_command",
      "browser_server_acceptance_command",
      "browser_artifact_paths",
    ]) {
      expect(inputs[name]?.required).not.toBe(true);
    }
    expect(source).toContain('[[ "$BASE_SHA" =~ ^[0-9a-f]{40}$');
    expect(source).toContain('[[ "$RUNTIME_PROFILER_REV" =~ ^[0-9a-f]{40}$');
  });

  test("captures both exact checkouts, scores, and retains diagnostics on failure", () => {
    const checkouts = steps.filter((step) => step.uses?.startsWith("actions/checkout@"));
    expect(checkouts).toHaveLength(3);
    expect(source).toContain("github.event.pull_request.head.sha");
    expect(source).toContain("github.event.pull_request.base.sha");
    expect(source).toContain('git -C reference add -- "$relative_path"');
    expect(source).toContain(
      'runtime-profiler validate --bundle "$RUNNER_TEMP/reference-$workload"',
    );
    expect(source).toContain(
      'runtime-profiler validate --bundle "$RUNNER_TEMP/candidate-$workload"',
    );
    expect(source).toContain("runtime-profiler score");
    expect(steps.find((step) => step.name === "Capture and compare runtime evidence")?.if).toBe(
      "${{ !inputs.browser }}",
    );
    expect(steps.find((step) => step.name === "Upload evidence for exact candidate")?.if).toBe(
      "${{ always() && !inputs.browser }}",
    );
  });

  test("browser mode provisions Chromium, serves both exact sites, and fails non-comparable captures", () => {
    expect(source).toContain("npx --no-install playwright install --with-deps chromium");
    expect(source).toContain("inputs.browser_build_command");
    expect(source).toContain("inputs.browser_preflight_command");
    expect(source).toContain("inputs.browser_server_acceptance_command");
    expect(source).toContain('capture_side reference "$workload" "$scenario"');
    expect(source).toContain('capture_side candidate "$workload" "$scenario"');
    expect(source).toContain('runtime-profiler validate --bundle "$RUNNER_TEMP/$side-$workload"');
    expect(source).toContain("runtime-profiler compare-browser");
    expect(source).toContain("jq -e '.status == \"comparable\"'");
    expect(source).toContain('grep -Fq "Serving HTTP on 127.0.0.1 port $BROWSER_PORT "');
    expect(source).toContain('kill -0 "$server_pid" 2>/dev/null');
    expect(source).toContain('cp -- "$RUNNER_TEMP/moonlight.md" "$staging/moonlight.md"');
    expect(source).toContain("trap - EXIT");
    expect(
      steps.find((step) => step.name === "Upload browser evidence for exact candidate")?.if,
    ).toBe("${{ always() && inputs.browser }}");
  });

  test("keeps optional Moonlight and artifact identity owned by consumers", () => {
    expect(steps.find((step) => step.name === "Check out pinned Moonlight")?.if).toContain(
      "moonlight_revision != ''",
    );
    expect(source).toContain("inputs.artifact_name");
    expect(source).toContain("inputs.job_name");
    expect(source).toContain("inputs.artifact_retention_days");
  });

  test.each([
    "cached",
    "published",
    "missing",
    "incompatible",
    "wrong-architecture",
    "corrupt-cache",
  ])(
    "acquires the exact profiler revision via the %s path",
    (scenario) => {
      const step = steps.find((entry) => entry.name === "Install pinned runtime-profiler");
      expect(step?.run).toBeDefined();
      const directory = mkdtempSync(join(tmpdir(), "profiler-acquisition-"));
      try {
        const tools = join(directory, "tools");
        const runner = join(directory, "runner");
        const binary = join(runner, "runtime-profiler-tools", "bin", "runtime-profiler");
        const log = join(directory, "calls");
        const pathOutput = join(directory, "github-path");
        const revision = "a".repeat(40);
        mkdirSync(tools);
        mkdirSync(runner);
        const stub = (name: string, script: string) => {
          writeFileSync(join(tools, name), "#!/usr/bin/env bash\nset -euo pipefail\n" + script + "\n", {
            mode: 0o755,
          });
        };
        const valid = join(directory, "valid-profiler");
        writeFileSync(valid, "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
        const cached = scenario === "cached" || scenario === "corrupt-cache";
        if (cached) {
          mkdirSync(join(runner, "runtime-profiler-tools", "bin"), { recursive: true });
          writeFileSync(
            binary,
            scenario === "corrupt-cache"
              ? "#!/usr/bin/env bash\nexit 1\n"
              : readFileSync(valid, "utf8"),
            { mode: 0o755 },
          );
        }
        stub(
          "uname",
          'if [[ "$SCENARIO" == wrong-architecture ]]; then echo aarch64; else echo x86_64; fi',
        );
        stub(
          "curl",
          [
            'printf "curl %s\\n" "$*" >> "$CALLS"',
            '[[ "$SCENARIO" != missing ]] || exit 22',
            'while [[ "$1" != --output ]]; do shift; done',
            'if [[ "$SCENARIO" == incompatible ]]; then',
            '  printf "#!/usr/bin/env bash\\nexit 1\\n" > "$2"',
            'else',
            '  cp "$VALID" "$2"',
            'fi',
          ].join("\n"),
        );
        stub(
          "cargo",
          [
            'printf "cargo %s\\n" "$*" >> "$CALLS"',
            'while [[ "$1" != --root ]]; do shift; done',
            'install -D -m 755 "$VALID" "$2/bin/runtime-profiler"',
          ].join("\n"),
        );
        writeFileSync(log, "");
        const result = spawnSync("bash", ["-c", step?.run ?? ""], {
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: tools + ":" + process.env.PATH,
            RUNNER_TEMP: runner,
            GITHUB_PATH: pathOutput,
            RUNTIME_PROFILER_REV: revision,
            PROFILER_CACHE_HIT: cached ? "true" : "false",
            SCENARIO: scenario,
            CALLS: log,
            VALID: valid,
          },
        });
        expect(result.status, result.stderr).toBe(0);
        const calls = readFileSync(log, "utf8");
        expect(calls.includes("curl ")).toBe(
          scenario !== "cached" && scenario !== "wrong-architecture",
        );
        if (calls.includes("curl ")) {
          expect(calls).toContain(
            "https://github.com/moritzbrantner/runtime-profiler/releases/download/cli-artifacts/runtime-profiler-linux-x86_64-" +
              revision,
          );
        }
        const builds = ["missing", "incompatible", "wrong-architecture"].includes(scenario);
        expect(calls.includes("cargo ")).toBe(builds);
        if (builds) {
          expect(calls).toContain("--rev " + revision + " --locked");
        }
        expect(readFileSync(binary, "utf8")).toBe(readFileSync(valid, "utf8"));
        expect(readFileSync(pathOutput, "utf8").trim()).toBe(
          join(runner, "runtime-profiler-tools", "bin"),
        );
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  test("all hosted shell steps parse with bash", () => {
    for (const step of steps) {
      if (!step.run) continue;
      const bash = spawnSync("bash", ["-n"], {
        input: step.run.replaceAll(/\$\{\{[^}]+\}\}/g, "expression"),
        encoding: "utf8",
      });
      expect(bash.status, `${step.name}: ${bash.stderr}`).toBe(0);
    }
  });
});
