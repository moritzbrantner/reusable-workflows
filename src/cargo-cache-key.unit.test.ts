import { describe, expect, test } from "vitest";

import { readRepositoryWorkflowSources } from "../scripts/generate-workflow-manifest";

// Build output of another compiler is useless, and actions/cache never saves over an exact key match.
const cargoKeys = /^ +(?:key: )?\$\{\{ runner\.os \}\}-cargo-.*$/gm;
const rustVersion = "-cargo-${{ steps.cargo-cache-rust.outputs.version }}-";

describe("Cargo cache keys", () => {
  const keys = Object.entries(readRepositoryWorkflowSources()).flatMap(([path, source]) =>
    [...source.matchAll(cargoKeys)].map(([line]) => ({ path, line: line.trim() })),
  );

  test("name the Rust version in the key and in the restore prefix", () => {
    expect(keys).not.toEqual([]);
    expect(keys.filter(({ line }) => !line.includes(rustVersion))).toEqual([]);
  });
});
