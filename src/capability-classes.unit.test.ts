import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, test } from "vitest";

import classification from "../contracts/capability-classes.json";
import {
  generateCapabilityManifest,
  readRepositoryWorkflowSources,
} from "../scripts/generate-workflow-manifest";

type ClassId = keyof typeof classification.classes;

const root = path.resolve(import.meta.dirname, "..");
const manifest = generateCapabilityManifest(readRepositoryWorkflowSources());
const classes = classification.classes as Record<ClassId, string[]>;
const frozenInterfaces = classification.frozen_interfaces as Record<
  string,
  { inputs: string[]; secrets: string[] }
>;

// Documentation headings that list each class. README and CONTEXT name the core class differently.
const sectionHeadings: Record<ClassId, { readme: string; context: string }> = {
  core: { readme: "Default validation", context: "Preferred core validation" },
  specialized: {
    readme: "Specialized / transitional validation",
    context: "Specialized / transitional validation",
  },
  release: {
    readme: "Release qualification and promotion",
    context: "Release qualification and promotion",
  },
  delivery: { readme: "Delivery", context: "Delivery" },
  legacy: {
    readme: "Specialized / legacy lifecycle and release support",
    context: "Specialized / legacy lifecycle and release support",
  },
  compatibility: { readme: "Compatibility only", context: "Compatibility only" },
};

function listedWorkflows(markdown: string, heading: string): string[] {
  const lines = markdown.split("\n");
  const start = lines.indexOf(`### ${heading}`);
  expect(start, `missing "### ${heading}" section`).toBeGreaterThanOrEqual(0);
  const listed: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,3} /.test(line)) {
      break;
    }
    const match = /^- `([\w.-]+\.yml)`/.exec(line);
    if (match) {
      listed.push(`.github/workflows/${match[1]}`);
    }
  }
  return listed.sort();
}

describe("capability classes", () => {
  test("classifies every callable workflow exactly once", () => {
    const classified = Object.values(classes).flat();
    expect(new Set(classified).size).toBe(classified.length);
    expect([...classified].sort()).toEqual(Object.keys(manifest.workflows).sort());
  });

  test("names one preferred generic adapter and one preferred coding-tooling adapter", () => {
    expect(classes.core).toContain(classification.preferred_generic_adapter);
    expect(classes.core).toContain(classification.preferred_coding_tooling_adapter);
    expect(classes.core).not.toContain(".github/workflows/fast-validation.yml");
    expect(classes.compatibility).toContain(".github/workflows/fast-validation.yml");
  });

  test("does not grow the interfaces of specialized, legacy, or compatibility workflows", () => {
    const frozen = classification.frozen_classes.flatMap((id) => classes[id as ClassId]);
    expect(Object.keys(frozenInterfaces).sort()).toEqual([...frozen].sort());

    for (const workflowPath of frozen) {
      const current = manifest.workflows[workflowPath];
      const message = `${workflowPath} is frozen: move new semantics behind a repository command or coding-tooling, or update contracts/capability-classes.json deliberately`;
      expect(Object.keys(current.inputs).sort(), message).toEqual(
        [...frozenInterfaces[workflowPath].inputs].sort(),
      );
      expect(Object.keys(current.secrets).sort(), message).toEqual(
        [...frozenInterfaces[workflowPath].secrets].sort(),
      );
    }
  });

  test.each(["README.md", "CONTEXT.md"] as const)("%s lists each class as classified", (file) => {
    const markdown = readFileSync(path.join(root, file), "utf8");
    for (const [id, headings] of Object.entries(sectionHeadings) as [
      ClassId,
      { readme: string; context: string },
    ][]) {
      const heading = file === "README.md" ? headings.readme : headings.context;
      expect(listedWorkflows(markdown, heading), `${file} "${heading}"`).toEqual(
        [...classes[id]].sort(),
      );
    }
  });
});
