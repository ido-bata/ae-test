/**
 * Independent readback (#183): `context.readback.createComp` performs the
 * real operation once, then judges it against target state acquired through
 * a source that does not share the operation's send path.
 *
 * The fault-injection cases pin the contract that matters for #675: an
 * operation whose response is lost stays UNKNOWN on its own channel, and
 * the verdict — confirmed, refuted, or unproven — is the separate,
 * independently acquired evidence about whether the mutation landed.
 * Nothing is ever re-sent.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { FakeAfterEffectsTransport } from "@ido-bata/ae-a8n/testing";
import type { AfterEffects } from "@ido-bata/ae-a8n";

import {
  run,
  type IndependentReadbackSource,
  type ReadbackSnapshot,
  type RunOptions,
  type RunSummary,
} from "../../dist/index.js";

let resultsDir: string;
let specsDir: string;
let projectDir: string;

beforeEach(() => {
  resultsDir = mkdtempSync(join(tmpdir(), "ae-test-readback-"));
  specsDir = mkdtempSync(join(tmpdir(), "ae-test-readback-specs-"));
  projectDir = mkdtempSync(join(tmpdir(), "ae-test-readback-projects-"));
  writeFileSync(join(projectDir, "fixture.aep"), "placeholder");
});

afterEach(() => {
  for (const dir of [resultsDir, specsDir, projectDir]) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function writeSpec(name: string, body: string): string {
  const path = join(specsDir, name);
  writeFileSync(
    path,
    `import { test, expect } from "${pathToFileURL(resolve(import.meta.dirname, "..", "..", "dist", "index.js")).href}";\n${body}`,
    "utf-8",
  );
  return path;
}

const COMP_OPTIONS = `{ name: "Verified", width: 64, height: 64, duration: 5, frameRate: 30 }`;

function fakeComps(transport: FakeAfterEffectsTransport) {
  return transport.app.project._comps().map((comp) => ({
    name: comp.name,
    width: comp.width,
    height: comp.height,
    duration: comp.duration,
    frameRate: comp.frameRate,
    layerCount: comp.numLayers,
  }));
}

/** The normal case: the fake's own application model, read without `session.call`. */
function fakeAppSource(transport: FakeAfterEffectsTransport) {
  return (session: AfterEffects): IndependentReadbackSource => ({
    kind: "fake-app-model",
    snapshot(): Promise<ReadbackSnapshot> {
      return Promise.resolve({
        epoch: session.traceEvents.at(-1)?.epoch ?? null,
        comps: fakeComps(transport),
      });
    },
  });
}

function options(
  file: string,
  transport: FakeAfterEffectsTransport,
  overrides: Partial<RunOptions> = {},
): RunOptions {
  return {
    files: [file],
    resultsDir,
    projectsDir: projectDir,
    transport,
    timeoutMs: 5_000,
    ...overrides,
  };
}

function readbackArtifacts(summary: RunSummary) {
  const result = summary.results[0];
  expect(result).toBeDefined();
  return {
    result: result!,
    artifacts: result!.artifacts.filter((artifact) => artifact.kind === "readback"),
  };
}

/**
 * `project.createComp` whose mutation is applied but whose result file is
 * removed before the driver can read it: the operation reports a timeout
 * (UNKNOWN delivery) while the comp really exists.
 */
class LoseCreateCompResponseTransport extends FakeAfterEffectsTransport {
  #armed = false;
  lost = 0;

  arm(): void {
    this.#armed = true;
  }

  override async invoke(entryScriptPath: string): Promise<void> {
    const id = basename(entryScriptPath, ".entry.jsx");
    const root = dirname(dirname(entryScriptPath));
    const request = JSON.parse(
      readFileSync(join(root, "inbox", `${id}.request.json`), "utf-8"),
    ) as { method?: string };
    await super.invoke(entryScriptPath);
    if (this.#armed && request.method === "project.createComp") {
      this.#armed = false;
      this.lost += 1;
      rmSync(join(root, "outbox", `${id}.result.json`), { force: true });
    }
  }
}

/** `project.createComp` that never runs: no mutation, no result, a timeout. */
class DropCreateCompTransport extends FakeAfterEffectsTransport {
  override async invoke(entryScriptPath: string): Promise<void> {
    const id = basename(entryScriptPath, ".entry.jsx");
    const root = dirname(dirname(entryScriptPath));
    const request = JSON.parse(
      readFileSync(join(root, "inbox", `${id}.request.json`), "utf-8"),
    ) as { method?: string };
    if (request.method === "project.createComp") {
      return;
    }
    await super.invoke(entryScriptPath);
  }
}

describe("readback.createComp", () => {
  it("confirms a delivered comp against the independent snapshot", async () => {
    const transport = new FakeAfterEffectsTransport();
    const file = writeSpec(
      "confirmed.spec.ts",
      `
test("creates a comp verified independently", async ({ ae, fixture, readback }) => {
  const project = await ae.openProject(fixture.project("fixture.aep"));
  const { operation, verdict } = await readback.createComp(project, ${COMP_OPTIONS});
  expect(operation.status).toBe("ok");
  expect(verdict.verdict).toBe("confirmed");
  expect(verdict.reason).toBe("comp-created");
  expect(verdict.operation).toBe("ok");
  expect(verdict.requestId === null).toBe(false);
  expect(verdict.epoch === null).toBe(false);
});
`,
    );

    const summary = await run(
      options(file, transport, { readback: fakeAppSource(transport) }),
    );

    expect(summary.results[0]?.status).toBe("passed");
    const verdicts = summary.results[0]?.readbacks;
    expect(verdicts).toHaveLength(1);
    expect(verdicts?.[0]?.verdict).toBe("confirmed");

    const { artifacts } = readbackArtifacts(summary);
    expect(artifacts).toHaveLength(1);
    const record = JSON.parse(readFileSync(artifacts[0]!.path, "utf-8")) as {
      verdict: { verdict: string };
      source: string;
      expected: { name: string };
      operation: { status: string };
    };
    expect(record.verdict.verdict).toBe("confirmed");
    expect(record.source).toBe("fake-app-model");
    expect(record.expected.name).toBe("Verified");
    expect(record.operation.status).toBe("ok");
  });

  it("keeps a lost response UNKNOWN on the operation while the readback confirms delivery", async () => {
    const transport = new LoseCreateCompResponseTransport();
    transport.arm();
    const file = writeSpec(
      "lost-response.spec.ts",
      `
test("a lost createComp response stays unknown but the comp is proven", async ({ ae, fixture, readback }) => {
  const project = await ae.openProject(fixture.project("fixture.aep"));
  const { operation, verdict } = await readback.createComp(project, ${COMP_OPTIONS});
  // The operation's own outcome is verbatim: the response never arrived.
  expect(operation.status).toBe("error");
  // Independent state proves the mutation landed anyway.
  expect(verdict.verdict).toBe("confirmed");
  expect(verdict.operation).toBe("error");
}, { timeoutMs: 15_000 });
`,
    );

    const summary = await run(
      options(file, transport, {
        timeoutMs: 700,
        readback: fakeAppSource(transport),
      }),
    );

    expect(summary.results[0]?.status).toBe("passed");
    expect(transport.lost).toBe(1);
    const verdicts = summary.results[0]?.readbacks;
    expect(verdicts?.[0]?.verdict).toBe("confirmed");
    expect(verdicts?.[0]?.operation).toBe("error");
  });

  it("refutes delivery when the operation timed out and no comp exists", async () => {
    const transport = new DropCreateCompTransport();
    const file = writeSpec(
      "dropped.spec.ts",
      `
test("a dropped createComp is refuted by the independent snapshot", async ({ ae, fixture, readback }) => {
  const project = await ae.openProject(fixture.project("fixture.aep"));
  const { operation, verdict } = await readback.createComp(project, ${COMP_OPTIONS});
  expect(operation.status).toBe("error");
  expect(verdict.verdict).toBe("refuted");
  expect(verdict.reason).toBe("comp-absent");
}, { timeoutMs: 15_000 });
`,
    );

    const summary = await run(
      options(file, transport, {
        timeoutMs: 700,
        readback: fakeAppSource(transport),
      }),
    );

    expect(summary.results[0]?.status).toBe("passed");
    expect(summary.results[0]?.readbacks?.[0]?.verdict).toBe("refuted");
    expect(summary.results[0]?.readbacks?.[0]?.reason).toBe("comp-absent");
  });

  it("refutes a same-named target that already existed", async () => {
    const transport = new FakeAfterEffectsTransport();
    const file = writeSpec(
      "preexisting.spec.ts",
      `
test("a preexisting comp name cannot be this operation's product", async ({ ae, fixture, readback }) => {
  const project = await ae.openProject(fixture.project("fixture.aep"));
  await project.createComp(${COMP_OPTIONS});
  const { operation, verdict } = await readback.createComp(project, ${COMP_OPTIONS});
  expect(operation.status).toBe("error");
  expect(verdict.verdict).toBe("refuted");
  expect(verdict.reason).toBe("target-preexists");
});
`,
    );

    const summary = await run(
      options(file, transport, { readback: fakeAppSource(transport) }),
    );

    expect(summary.results[0]?.status).toBe("passed");
    expect(summary.results[0]?.readbacks?.[0]?.verdict).toBe("refuted");
    expect(summary.results[0]?.readbacks?.[0]?.reason).toBe("target-preexists");
  });

  it("is unproven without a configured source", async () => {
    const transport = new FakeAfterEffectsTransport();
    const file = writeSpec(
      "no-source.spec.ts",
      `
test("no readback source means unproven, never confirmed", async ({ ae, fixture, readback }) => {
  const project = await ae.openProject(fixture.project("fixture.aep"));
  const { operation, verdict } = await readback.createComp(project, ${COMP_OPTIONS});
  expect(operation.status).toBe("ok");
  expect(verdict.verdict).toBe("unproven");
  expect(verdict.reason).toBe("independent-source-unavailable");
});
`,
    );

    const summary = await run(options(file, transport));

    expect(summary.results[0]?.status).toBe("passed");
    expect(summary.results[0]?.readbacks?.[0]?.verdict).toBe("unproven");
    expect(summary.results[0]?.readbacks?.[0]?.reason).toBe(
      "independent-source-unavailable",
    );
  });

  it("is unproven when the source cannot acquire a snapshot", async () => {
    const transport = new FakeAfterEffectsTransport();
    const file = writeSpec(
      "unavailable.spec.ts",
      `
test("an unavailable source is unproven", async ({ ae, fixture, readback }) => {
  const project = await ae.openProject(fixture.project("fixture.aep"));
  const { verdict } = await readback.createComp(project, ${COMP_OPTIONS});
  expect(verdict.verdict).toBe("unproven");
  expect(verdict.reason).toBe("independent-source-unavailable");
});
`,
    );

    const summary = await run(
      options(file, transport, {
        readback: { kind: "dead-source", snapshot: () => Promise.resolve(undefined) },
      }),
    );

    expect(summary.results[0]?.status).toBe("passed");
    expect(summary.results[0]?.readbacks?.[0]?.reason).toBe(
      "independent-source-unavailable",
    );
  });

  it("is unproven when the source cannot name the generation", async () => {
    const transport = new FakeAfterEffectsTransport();
    const file = writeSpec(
      "no-epoch.spec.ts",
      `
test("a snapshot without a generation is unproven", async ({ ae, fixture, readback }) => {
  const project = await ae.openProject(fixture.project("fixture.aep"));
  const { verdict } = await readback.createComp(project, ${COMP_OPTIONS});
  expect(verdict.verdict).toBe("unproven");
  expect(verdict.reason).toBe("generation-unverifiable");
});
`,
    );

    const summary = await run(
      options(file, transport, {
        readback: {
          kind: "epoch-less",
          snapshot: () =>
            Promise.resolve({
              epoch: null,
              comps: fakeComps(transport),
            }),
        },
      }),
    );

    expect(summary.results[0]?.status).toBe("passed");
    expect(summary.results[0]?.readbacks?.[0]?.reason).toBe("generation-unverifiable");
  });

  it("is unproven when before and after snapshots disagree on the generation", async () => {
    const transport = new FakeAfterEffectsTransport();
    let calls = 0;
    const file = writeSpec(
      "moving-epoch.spec.ts",
      `
test("a generation change between snapshots is unproven", async ({ ae, fixture, readback }) => {
  const project = await ae.openProject(fixture.project("fixture.aep"));
  const { verdict } = await readback.createComp(project, ${COMP_OPTIONS});
  expect(verdict.verdict).toBe("unproven");
  expect(verdict.reason).toBe("generation-changed");
});
`,
    );

    const summary = await run(
      options(file, transport, {
        readback: (): IndependentReadbackSource => ({
          kind: "shifting-epoch",
          snapshot(): Promise<ReadbackSnapshot> {
            calls += 1;
            return Promise.resolve({
              epoch: calls === 1 ? "gen-a" : "gen-b",
              comps: fakeComps(transport),
            });
          },
        }),
      }),
    );

    expect(summary.results[0]?.status).toBe("passed");
    expect(summary.results[0]?.readbacks?.[0]?.reason).toBe("generation-changed");
  });

  it("is unproven on duplicate same-named observations", async () => {
    const transport = new FakeAfterEffectsTransport();
    const file = writeSpec(
      "duplicates.spec.ts",
      `
test("duplicate same-named comps are ambiguity, not success", async ({ ae, fixture, readback }) => {
  const project = await ae.openProject(fixture.project("fixture.aep"));
  const { verdict } = await readback.createComp(project, ${COMP_OPTIONS});
  expect(verdict.verdict).toBe("unproven");
  expect(verdict.reason).toBe("duplicates");
});
`,
    );

    const summary = await run(
      options(file, transport, {
        readback: (session: AfterEffects): IndependentReadbackSource => {
          const epoch = () => session.traceEvents.at(-1)?.epoch ?? null;
          let calls = 0;
          return {
            kind: "duplicating",
            snapshot(): Promise<ReadbackSnapshot> {
              calls += 1;
              const base = {
                name: "Verified",
                width: 64,
                height: 64,
                duration: 5,
                frameRate: 30,
                layerCount: 0,
              };
              return Promise.resolve({
                epoch: epoch(),
                comps: calls === 1 ? [] : [base, { ...base }],
              });
            },
          };
        },
      }),
    );

    expect(summary.results[0]?.status).toBe("passed");
    expect(summary.results[0]?.readbacks?.[0]?.reason).toBe("duplicates");
  });

  it("produces a readback artifact for every verdict", async () => {
    const transport = new FakeAfterEffectsTransport();
    const file = writeSpec(
      "artifacts.spec.ts",
      `
test("two verified ops leave two readback artifacts", async ({ ae, fixture, readback }) => {
  const project = await ae.openProject(fixture.project("fixture.aep"));
  await readback.createComp(project, { name: "One", width: 64, height: 64, duration: 5, frameRate: 30 });
  await readback.createComp(project, { name: "Two", width: 32, height: 32, duration: 3, frameRate: 24 });
});
`,
    );

    const summary = await run(
      options(file, transport, { readback: fakeAppSource(transport) }),
    );

    expect(summary.results[0]?.status).toBe("passed");
    expect(summary.results[0]?.readbacks).toHaveLength(2);
    const { artifacts } = readbackArtifacts(summary);
    expect(artifacts.map((artifact) => artifact.name)).toEqual([
      "readbacks/readback-001.json",
      "readbacks/readback-002.json",
    ]);
    for (const artifact of artifacts) {
      expect(existsSync(artifact.path)).toBe(true);
    }
  });
});
