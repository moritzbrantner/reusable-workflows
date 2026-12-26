import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";

interface Step {
  id?: string;
  run?: string;
  env?: Record<string, string>;
}

const root = resolve(import.meta.dirname, "..");
const load = (path: string) => parse(readFileSync(join(root, path), "utf8"));
const steps: Record<string, Step[]> = {
  build: load(".github/workflows/build-artifact.yml").jobs["build-artifact"].steps,
  consume: load(".github/actions/consume-build-artifact/action.yml").runs.steps,
};

describe("durations of the build artifact steps", () => {
  it.each([
    ["reuse_lookup_ms", "build", "reuse-timing-start", "reuse-timing"],
    ["setup_ms", "build", "producer-timing-start", "timing-setup"],
    ["build_ms", "build", "timing-setup", "timing-build"],
    ["upload_ms", "build", "timing-upload-start", "timing-upload"],
    ["consume_ms", "consume", "timing-start", "metrics"],
  ])("%s is never negative, also when the wall clock is set back", (name, file, start, end) => {
    const directory = mkdtempSync(join(tmpdir(), "build-timing-"));
    try {
      // Every call of `date` answers with an earlier time than the call before.
      const date = join(directory, "date");
      const clock = join(directory, "clock");
      writeFileSync(clock, "1800000000000");
      writeFileSync(
        date,
        `#!/usr/bin/env bash\nnow=$(( $(cat "${clock}") - 50 ))\necho "$now" | tee "${clock}"\n`,
      );
      chmodSync(date, 0o755);

      const outputs: Record<string, string> = {};
      for (const id of [start, end]) {
        const step = steps[file].find((candidate) => candidate.id === id);
        const output = join(directory, `output-${id}`);
        writeFileSync(output, "");
        const env = Object.fromEntries(
          Object.entries(step?.env ?? {}).map(([key, value]) => [
            key,
            value.replace(
              /\$\{\{ steps\.[\w-]+\.outputs\.(\w+) \}\}/,
              (_, field) => outputs[field] ?? "0",
            ),
          ]),
        );
        const result = spawnSync("bash", ["-e", "-c", step?.run ?? "exit 9"], {
          encoding: "utf8",
          env: {
            ...env,
            DESTINATION_PATH: directory,
            GITHUB_OUTPUT: output,
            PATH: `${directory}:${process.env.PATH}`,
          },
        });
        expect(result.status, result.stderr).toBe(0);
        for (const line of readFileSync(output, "utf8").trim().split("\n")) {
          const [key, value] = line.split("=");
          outputs[key] = value;
        }
      }
      expect(outputs[name]).toMatch(/^[0-9]+$/);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
