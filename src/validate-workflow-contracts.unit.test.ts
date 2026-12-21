import { describe, expect, test } from "vitest";

import { validateWorkflowContractsState } from "../scripts/validate-workflow-contracts";

const fastWorkflow = `
on:
  workflow_call:
    inputs:
      working_directory:
        required: false
        type: string
        default: "."
      node_version:
        required: false
        type: string
        default: "24"
      bun_version:
        required: false
        type: string
        default: "1.3.14"
      install_command:
        required: false
        type: string
        default: "bun install --frozen-lockfile"
      command:
        required: true
        type: string
      timeout_minutes:
        required: false
        type: number
        default: 20
jobs:
  fast-validation:
    permissions:
      contents: read
      packages: read
`;

const compatibilitySnapshot = {
  workflow_standard: "workflow-standard-v1.3",
  workflows: {
    ".github/workflows/fast-validation.yml": {
      inputs: {
        format_command: {},
        unit_test_command: {},
      },
    },
  },
};

function validate(customWorkflow: string) {
  return validateWorkflowContractsState({
    docs: {
      "README.md": "fast-validation.yml custom.yml",
      "CONTEXT.md": "fast-validation.yml custom.yml",
    },
    compatibilitySnapshot,
    workflowSources: {
      ".github/workflows/fast-validation.yml": fastWorkflow,
      ".github/workflows/custom.yml": customWorkflow,
    },
  });
}

describe("workflow capability validator", () => {
  test("accepts callable workflows with explicit permissions", () => {
    const errors = validate(`
on:
  workflow_call:
jobs:
  first:
    permissions:
      contents: read
  second:
    permissions:
      contents: read
`);

    expect(errors).toEqual([]);
  });

  test("fails when a callable job omits explicit permissions", () => {
    const errors = validate(`
on:
  workflow_call:
jobs:
  first:
    permissions:
      contents: read
  second:
    runs-on: ubuntu-latest
`);

    expect(errors).toContain(
      ".github/workflows/custom.yml job second must declare explicit permissions",
    );
  });

  test("keeps the released v1.3 compatibility snapshot explicit", () => {
    const errors = validateWorkflowContractsState({
      docs: {
        "README.md": "fast-validation.yml",
        "CONTEXT.md": "fast-validation.yml",
      },
      compatibilitySnapshot: {
        workflow_standard: "workflow-standard-v2",
        workflows: compatibilitySnapshot.workflows,
      },
      workflowSources: {
        ".github/workflows/fast-validation.yml": fastWorkflow,
      },
    });

    expect(errors).toContain(
      "contracts/workflows.json must remain the frozen workflow-standard-v1.3 snapshot",
    );
  });

  test("requires the current coding-tooling Action branch", () => {
    const codingToolingWorkflow = `
on:
  workflow_call:
    inputs:
      operation:
        required: false
        type: string
        default: run
      tier:
        required: false
        type: string
        default: fast
jobs:
  coding-tooling:
    permissions:
      contents: read
    steps:
      - uses: moritzbrantner/coding-tooling@old-release
`;
    const errors = validateWorkflowContractsState({
      docs: {
        "README.md": "fast-validation.yml coding-tooling-validation.yml",
        "CONTEXT.md": "fast-validation.yml coding-tooling-validation.yml",
      },
      compatibilitySnapshot,
      workflowSources: {
        ".github/workflows/fast-validation.yml": fastWorkflow,
        ".github/workflows/coding-tooling-validation.yml": codingToolingWorkflow,
      },
    });

    expect(errors).toContain(
      "coding-tooling-validation.yml must use the current coding-tooling branch",
    );
  });

  test("requires the coding-tooling operation input", () => {
    const codingToolingWorkflow = `
on:
  workflow_call:
    inputs:
      tier:
        required: false
        type: string
        default: fast
jobs:
  coding-tooling:
    permissions:
      contents: read
    steps:
      - uses: moritzbrantner/coding-tooling@c8682a4804397f82099bd7f567ac4a6e8a18658e
`;
    const errors = validateWorkflowContractsState({
      docs: {
        "README.md": "fast-validation.yml coding-tooling-validation.yml",
        "CONTEXT.md": "fast-validation.yml coding-tooling-validation.yml",
      },
      compatibilitySnapshot,
      workflowSources: {
        ".github/workflows/fast-validation.yml": fastWorkflow,
        ".github/workflows/coding-tooling-validation.yml": codingToolingWorkflow,
      },
    });

    expect(errors).toContain(
      "coding-tooling-validation.yml must expose the coding-tooling operation input",
    );
  });

  test("requires caller-pushed source context for coding-tooling validation", () => {
    const codingToolingWorkflow = `
on:
  workflow_call:
    inputs:
      operation:
        required: false
        type: string
        default: run
jobs:
  coding-tooling:
    permissions:
      contents: read
    steps:
      - uses: moritzbrantner/coding-tooling@c8682a4804397f82099bd7f567ac4a6e8a18658e
`;
    const errors = validateWorkflowContractsState({
      docs: {
        "README.md": "fast-validation.yml coding-tooling-validation.yml",
        "CONTEXT.md": "fast-validation.yml coding-tooling-validation.yml",
      },
      compatibilitySnapshot,
      workflowSources: {
        ".github/workflows/fast-validation.yml": fastWorkflow,
        ".github/workflows/coding-tooling-validation.yml": codingToolingWorkflow,
      },
    });

    expect(errors).toContain(
      "coding-tooling-validation.yml must expose caller-pushed source_sha context",
    );
  });

  test("locks the execution receipt schema identity and transport fields", () => {
    const errors = validateWorkflowContractsState({
      docs: {
        "README.md": "fast-validation.yml",
        "CONTEXT.md": "fast-validation.yml",
      },
      compatibilitySnapshot,
      workflowSources: {
        ".github/workflows/fast-validation.yml": fastWorkflow,
      },
      executionReceiptSchema: {
        required: ["schemaVersion"],
        properties: {
          schemaVersion: { const: 2 },
          kind: { const: "other/receipt" },
        },
      },
    });

    expect(errors).toContain("execution receipt v1 schema must lock schema version and kind");
    expect(errors).toContain("execution receipt v1 schema must require capability");
    expect(errors).toContain("execution receipt v1 schema must require evidence");
    expect(errors).toContain(
      "execution receipt v1 schema must define optional attestation transport metadata",
    );
    expect(errors).toContain(
      "execution receipt v1 schema must define optional upstream execution references",
    );
  });

  test("locks exact-source artifact provenance fields", () => {
    const errors = validateWorkflowContractsState({
      docs: {
        "README.md": "fast-validation.yml",
        "CONTEXT.md": "fast-validation.yml",
      },
      compatibilitySnapshot,
      workflowSources: {
        ".github/workflows/fast-validation.yml": fastWorkflow,
      },
      artifactProvenanceSchema: {
        required: ["schemaVersion"],
        properties: {
          schemaVersion: { const: 2 },
        },
      },
    });

    expect(errors).toContain("artifact provenance v1 schema must lock schema version 1");
    expect(errors).toContain("artifact provenance v1 schema must require source");
    expect(errors).toContain("artifact provenance v1 schema must require artifact");
    expect(errors).toContain("artifact provenance v1 schema must require qualification");
  });

  test("keeps command validation runtime-neutral", () => {
    const commandWorkflow = `
on:
  workflow_call:
    inputs:
      working_directory:
        type: string
      setup_command:
        type: string
      command:
        type: string
      timeout_minutes:
        type: number
      node_version:
        type: string
jobs:
  command-validation:
    permissions:
      contents: read
    steps:
      - run: echo validate
`;
    const errors = validateWorkflowContractsState({
      docs: {
        "README.md": "fast-validation.yml command-validation.yml",
        "CONTEXT.md": "fast-validation.yml command-validation.yml",
      },
      compatibilitySnapshot,
      workflowSources: {
        ".github/workflows/fast-validation.yml": fastWorkflow,
        ".github/workflows/command-validation.yml": commandWorkflow,
      },
    });

    expect(errors).toContain(
      "command-validation.yml must stay runtime-neutral: setup command, validation command, timeout, and working directory only",
    );
  });

  test("keeps test-kind semantics out of the browser command adapter", () => {
    const browserWorkflow = `
on:
  workflow_call:
    inputs:
      command:
        type: string
      playwright_browsers:
        type: string
      accessibility_command:
        type: string
jobs:
  browser-command-validation:
    permissions:
      contents: read
    steps:
      - run: echo validate
`;
    const errors = validateWorkflowContractsState({
      docs: {},
      compatibilitySnapshot,
      workflowSources: {
        ".github/workflows/fast-validation.yml": fastWorkflow,
        ".github/workflows/browser-command-validation.yml": browserWorkflow,
      },
    });

    expect(errors).toEqual([
      "browser-command-validation.yml must not grow test-kind input accessibility_command; put that check in the repository command",
    ]);
  });

  test("keeps artifact promotion reference-only and provenance-verified", () => {
    const promotionWorkflow = `
on:
  workflow_call:
    inputs:
      qualification_run_id:
        type: string
      qualification_receipt_artifact_name:
        type: string
      timeout_minutes:
        type: number
      artifact_retention_days:
        type: number
      promotion_command:
        type: string
    outputs:
      qualification_run_id:
        value: run
      source_sha:
        value: source
      artifact_name:
        value: artifact
      artifact_digest:
        value: digest
      receipt_artifact_name:
        value: receipt
      receipt_path:
        value: receipt.json
jobs:
  artifact-promotion:
    permissions:
      actions: read
      contents: read
    steps:
      - uses: actions/download-artifact@main
      - name: Write promotion execution receipt
        run: echo reusable-workflows/execution-receipt
`;
    const errors = validateWorkflowContractsState({
      docs: {
        "README.md": "fast-validation.yml artifact-promotion.yml",
        "CONTEXT.md": "fast-validation.yml artifact-promotion.yml",
      },
      compatibilitySnapshot,
      workflowSources: {
        ".github/workflows/fast-validation.yml": fastWorkflow,
        ".github/workflows/artifact-promotion.yml": promotionWorkflow,
      },
    });

    expect(errors).toContain(
      "artifact-promotion.yml must use an actions/download-artifact release tag",
    );
    expect(errors).toContain(
      "artifact-promotion.yml must verify the exact qualified archive and its release-qualification signer before promotion",
    );
    expect(errors).toContain(
      "artifact-promotion.yml must remain a reference-only promotion seam with no build or publication command inputs",
    );
  });
});
