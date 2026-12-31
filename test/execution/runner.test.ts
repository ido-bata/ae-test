/**
 * Runner behaviour that a passing suite cannot demonstrate: what happens when
 * a test times out, throws, or never opens its session.
 *
 * These are the cases where a leaked After Effects process or a silently
 * green run would be expensive, so they are pinned explicitly.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FakeAfterEffectsTransport } from "@ido-bata/ae-a8n/testing";

import {
  countByStatus,
  exitCodeFor,
  formatFailure,
  hasFailures,
  monotonicNowMs,
  run,
} from "../../dist/index.js";
import type { RunDeadline, RunOptions } from "../../dist/index.js";

let resultsDir: string;
let specsDir: string;
let projectDir: string;

beforeEach(() => {
  resultsDir = mkdtempSync(join(tmpdir(), "ae-test-runner-"));
  specsDir = mkdtempSync(join(tmpdir(), "ae-test-specs-"));
  projectDir = mkdtempSync(join(tmpdir(), "ae-test-projects-"));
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

function options(file: string, overrides: Partial<RunOptions> = {}): RunOptions {
  return {
    files: [file],
    resultsDir,
    projectsDir: projectDir,
    transport: new FakeAfterEffectsTransport(),
    timeoutMs: 5_000,
    ...overrides,
  };
}

describe("runner", () => {
  it("opens a fresh session per test and closes every one", async () => {
    const inner = new FakeAfterEffectsTransport();
    const counting: FakeAfterEffectsTransport & { launches: number; closes: number } =
      Object.assign(inner, { launches: 0, closes: 0 });
    const realLaunch = counting.launch.bind(counting);
    const realClose = counting.close.bind(counting);
    counting.launch = () => {
      counting.launches += 1;
      return realLaunch();
    };
    counting.close = () => {
      counting.closes += 1;
      return realClose();
    };

    const file = writeSpec(
      "two.spec.ts",
      `
test("first", async ({ ae }) => { expect(typeof ae.version).toBe("function"); });
test("second", async ({ ae }) => { expect(typeof ae.version).toBe("function"); });
`,
    );

    const summary = await run(options(file, { transport: counting }));
    expect(summary.results).toHaveLength(2);
    expect(counting.launches).toBe(2);
    expect(counting.closes).toBe(2);
  });

  it("tears the session down even when the test throws", async () => {
    const transport = new FakeAfterEffectsTransport();
    const file = writeSpec(
      "boom.spec.ts",
      `
test("explodes", async ({ ae }) => { await ae.version(); throw new Error("deliberate"); });
`,
    );

    const summary = await run(options(file, { transport }));
    expect(summary.results[0]?.status).toBe("failed");
    expect(summary.results[0]?.failure?.message).toBe("deliberate");
    expect(transport.closed).toBe(true);
  });

  it("tears the session down when the test times out", async () => {
    const inner = new FakeAfterEffectsTransport();
    let launches = 0;
    const realLaunch = inner.launch.bind(inner);
    inner.launch = () => {
      launches += 1;
      return realLaunch();
    };
    const file = writeSpec(
      "slow.spec.ts",
      `
test("never finishes", async () => { await new Promise(() => {}); });
`,
    );

    const summary = await run(options(file, { transport: inner, timeoutMs: 150 }));
    expect(summary.results[0]?.status).toBe("timed-out");
    expect(summary.results[0]?.failure?.message).toMatch(/exceeded its 150ms budget/);
    expect(inner.closed).toBe(true);
    // A timeout ends the wait; it does not re-send the test or launch again.
    expect(launches).toBe(1);
    expect(summary.results).toHaveLength(1);
  });

  it("honours a per-test timeout override", async () => {
    const transport = new FakeAfterEffectsTransport();
    const file = writeSpec(
      "override.spec.ts",
      `
test("gives up quickly", async () => { await new Promise(() => {}); }, { timeoutMs: 100 });
`,
    );

    const summary = await run(options(file, { transport, timeoutMs: 30_000 }));
    expect(summary.results[0]?.status).toBe("timed-out");
    expect(summary.results[0]?.failure?.message).toMatch(/100ms/);
  });

  it("points a failure at the operations that ran just before it", async () => {
    const file = writeSpec(
      "trace.spec.ts",
      `
test("fails after work", async ({ ae, fixture, expect }) => {
  const project = await ae.openProject(fixture.project("fixture.aep"));
  const comp = await project.comp("Main");
  expect(comp.name).toBe("wrong on purpose");
});
`,
    );

    const summary = await run(options(file));
    const failure = summary.results[0]?.failure;
    expect(failure?.lastOperations.length).toBeGreaterThan(0);
    expect(failure?.lastOperations.join(" ")).toMatch(/project\.open \(ok\)/);
  });

  it("reports a missing project fixture as a setup error, not a test failure", async () => {
    const file = writeSpec(
      "nofixture.spec.ts",
      `
test("wants a fixture that is not there", async ({ ae, fixture }) => {
  await ae.openProject(fixture.project("absent.aep"));
});
`,
    );

    const summary = await run(options(file));
    expect(summary.results[0]?.status).toBe("failed");
    expect(summary.results[0]?.failure?.message).toMatch(/project fixture not found/);
    // The message must name what *is* there, or the reader has to go look.
    expect(summary.results[0]?.failure?.message).toContain("fixture.aep");
  });

  it("skips a test declared as skipped", async () => {
    const file = writeSpec(
      "skip.spec.ts",
      `
import { skip } from "${pathToFileURL(resolve(import.meta.dirname, "..", "..", "dist", "index.js")).href}";
skip("not yet", async () => { throw new Error("should not run"); });
`,
    );

    const summary = await run(options(file));
    expect(summary.results[0]?.status).toBe("skipped");
    expect(countByStatus(summary.results).skipped).toBe(1);
  });

  it("fails the run when a filter selects zero tests", async () => {
    const file = writeSpec("noop.spec.ts", "");
    const summary = await run(options(file, { grep: "nothing matches this" }));
    expect(summary.results).toHaveLength(0);
    expect(summary.noTestsSelected).toBe(true);
    expect(exitCodeFor(summary)).toBe(1);
  });

  it("counts statuses and flags failures", async () => {
    const file = writeSpec(
      "mixed.spec.ts",
      `
test("passes", async () => {});
test("fails", async () => { throw new Error("nope"); });
`,
    );

    const summary = await run(options(file));
    expect(countByStatus(summary.results)).toEqual({
      passed: 1,
      failed: 1,
      "timed-out": 0,
      interrupted: 0,
      skipped: 0,
      blocked: 0,
    });
    expect(hasFailures(summary.results)).toBe(true);
    expect(exitCodeFor(summary)).toBe(1);
  });

  it("keeps the trace as an artifact even for a failing test", async () => {
    const file = writeSpec(
      "failing-artifacts.spec.ts",
      `
test("works then fails", async ({ ae, fixture, expect }) => {
  await ae.openProject(fixture.project("fixture.aep"));
  expect(1).toBe(2);
});
`,
    );

    const summary = await run(options(file));
    const trace = summary.results[0]?.artifacts.find((artifact) => artifact.kind === "trace");
    expect(trace).toBeDefined();
    expect(existsSync(trace?.path ?? "")).toBe(true);
  });

  it("formats a failure with the operations, not just a stack", async () => {
    const file = writeSpec(
      "formatted.spec.ts",
      `
test("fails", async ({ ae, fixture, expect }) => {
  await ae.openProject(fixture.project("fixture.aep"));
  expect(1).toBe(2);
});
`,
    );

    const summary = await run(options(file));
    const text = formatFailure(summary.results[0]!);
    expect(text).toContain("AssertionError");
    expect(text).toContain("last operations:");
    expect(text).toContain("project.open (ok)");
  });

  it("records what the test ran against: account, host version and fixture bytes", async () => {
    const file = writeSpec(
      "facts.spec.ts",
      `
test("opens the fixture", async ({ ae, fixture }) => {
  await ae.openProject(fixture.project("fixture.aep"));
});
`,
    );

    const summary = await run(options(file));
    const session = summary.results[0]?.session;
    expect(session).toBeDefined();
    // The process's own uid is the account the test body ran as; in an
    // isolated session that is the session's account, not the caller's.
    expect(session?.uid).toBe(typeof process.getuid === "function" ? process.getuid() : null);
    expect(session?.asid === null || typeof session?.asid === "number").toBe(true);
    expect(session?.ae?.version).toBeTruthy();
    expect(session?.extensions).toEqual([]);
    // The digest is of the bytes the test resolved, recorded once.
    const path = join(projectDir, "fixture.aep");
    expect(session?.fixtures).toEqual([
      {
        name: "fixture.aep",
        path,
        sha256: createHash("sha256").update("placeholder").digest("hex"),
      },
    ]);
  });

  it("records a host script's declared extension methods", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "ae-test-extension-facts-"));
    const extension = join(scratch, "host-extension.ts");
    writeFileSync(
      extension,
      `const extension = {
  name: "facts",
  version: "1.0.0",
  methods: [{ name: "facts.host.version", source: "function (params) { return app.version; }" }],
};
export default extension;
`,
      "utf-8",
    );
    const hostScript = join(scratch, "host.generated.js");
    execFileSync(
      process.execPath,
      [
        join(resolve(import.meta.dirname, "..", ".."), "node_modules", "@ido-bata", "ae-a8n", "dist", "cli.js"),
        "extension",
        "build",
        "--extension",
        extension,
        "--out",
        hostScript,
      ],
      { encoding: "utf-8" },
    );
    const file = writeSpec(
      "extension-facts.spec.ts",
      `
test("declares one method", async ({ ae }) => {
  await ae.extensionMethods();
});
`,
    );

    try {
      const summary = await run(options(file, { hostScript }));
      expect(summary.results[0]?.status).toBe("passed");
      expect(summary.results[0]?.session?.extensions).toEqual(["facts.host.version"]);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("attaches arbitrary files to the results directory", async () => {
    const file = writeSpec(
      "attach.spec.ts",
      `
test("attaches", async ({ fixture }) => {
  await fixture.attach("notes.txt", "why this test exists");
});
`,
    );

    const summary = await run(options(file));
    const attachment = summary.results[0]?.artifacts.find(
      (artifact) => artifact.kind === "attachment",
    );
    expect(attachment?.name).toBe("notes.txt");
    expect(existsSync(attachment?.path ?? "")).toBe(true);
  });

  it("creates the results directory tree up front", async () => {
    const nested = join(resultsDir, "deeply", "nested");
    const file = writeSpec("nested.spec.ts", `test("ok", async () => {});`);
    await run(options(file, { resultsDir: nested }));
    expect(existsSync(join(nested, "report.json"))).toBe(true);
    // Snapshots no longer live in the results directory; a run that never
    // updates baselines must not create a baseline tree anywhere.
    expect(existsSync(join(nested, "__snapshots__"))).toBe(false);
  });
});

describe("one-shot bounds (issue #201)", () => {
  it("bounds a spec file whose import never settles", async () => {
    const file = writeSpec("hung.spec.ts", `await new Promise(() => {});\n`);
    const next = writeSpec("next.spec.ts", `test("next", async () => {});\n`);
    const summary = await run(options(file, { files: [file, next], specLoadTimeoutMs: 100 }));
    expect(summary.results).toHaveLength(2);
    expect(summary.results[0]).toMatchObject({
      status: "failed",
      failure: { name: "SpecLoadTimeoutError", phase: "load" },
    });
    expect(summary.results[0]?.failure?.message).toMatch(/did not finish loading/);
    expect(summary.results[1]?.status).toBe("passed");
    expect(exitCodeFor(summary)).toBe(1);
  });

  it("records launch, body and teardown times separately on a normal run", async () => {
    const file = writeSpec(
      "timed.spec.ts",
      `test("clocked", async ({ ae }) => { await ae.version(); });\n`,
    );
    const summary = await run(options(file));
    const result = summary.results[0];
    expect(result?.status).toBe("passed");
    expect(typeof result?.timing?.launchMs).toBe("number");
    expect(typeof result?.timing?.bodyMs).toBe("number");
    expect(typeof result?.timing?.teardownMs).toBe("number");
    // A clean body never enters the settle drain.
    expect(result?.timing?.drainMs).toBeUndefined();
  });

  it("starts no further spec import once the caller deadline has expired", async () => {
    const firstImport = join(specsDir, "first-imported");
    const secondImport = join(specsDir, "second-imported");
    const slow = writeSpec(
      "slow-import.spec.ts",
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(firstImport)}, "");
await new Promise(() => {});`,
    );
    const marker = writeSpec(
      "marker.spec.ts",
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(secondImport)}, "");
test("marker", async () => {});`,
    );
    const now = monotonicNowMs();
    const deadline: RunDeadline = {
      callerDeadlineMs: now + 700,
      stopDeadlineMs: now + 800,
      recoveryDeadlineMs: now + 5_000,
    };
    const summary = await run(
      options(slow, {
        files: [slow, marker],
        specLoadTimeoutMs: 2_000,
        deadline,
      }),
    );
    expect(existsSync(firstImport)).toBe(true);
    expect(existsSync(secondImport)).toBe(false);
    expect(summary.results).toMatchObject([{
      status: "timed-out",
      failure: { name: "RunDeadlineError", phase: "load" },
    }]);
  });

  it("reports a load deadline without importing the first spec when the budget is spent", async () => {
    const imported = join(specsDir, "imported");
    const ran = join(specsDir, "ran");
    const first = writeSpec(
      "first.spec.ts",
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(imported)}, "");
test("first", async () => { writeFileSync(${JSON.stringify(ran)}, ""); });
await new Promise(() => {});`,
    );
    const transport = new FakeAfterEffectsTransport();
    const launch = vi.spyOn(transport, "launch");
    const now = monotonicNowMs();
    const summary = await run(
      options(first, {
        transport,
        specLoadTimeoutMs: 1_500,
        deadline: {
          callerDeadlineMs: now - 1_000,
          stopDeadlineMs: now - 500,
          recoveryDeadlineMs: now + 5_000,
        },
      }),
    );
    expect(existsSync(imported)).toBe(false);
    expect(existsSync(ran)).toBe(false);
    expect(launch).not.toHaveBeenCalled();
    expect(monotonicNowMs() - now).toBeLessThan(1_000);
    expect(summary.results).toMatchObject([{
      status: "timed-out",
      failure: {
        name: "RunDeadlineError",
        message: expect.stringContaining("caller deadline expired before spec import"),
        phase: "load",
        recovery: { delivery: "not-sent", state: "not-required", reentry: "blocked" },
      },
    }]);
    expect(exitCodeFor(summary)).toBe(1);
  });

  it("drops a test() a settled spec module registers while the next file loads", async () => {
    // late.spec.ts finishes importing, then its detached timer calls test()
    // while slow.spec.ts is still inside its own import window. The
    // registration belongs to a module instance whose window already closed,
    // so it must not join the run — before the seal it would have been
    // attributed to slow.spec.ts and executed.
    const late = writeSpec(
      "late-register.spec.ts",
      `setTimeout(() => { test("registered too late", async () => {}); }, 30);\ntest("in time", async () => {});\n`,
    );
    const slow = writeSpec(
      "still-loading.spec.ts",
      `await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));\ntest("slow test", async () => {});\n`,
    );
    const summary = await run(
      options(late, {
        files: [late, slow],
        specLoadTimeoutMs: 5_000,
      }),
    );
    expect(summary.results.map((result) => result.title)).toEqual([
      "in time",
      "slow test",
    ]);
  });

  it("drops a test() an expired spec registers when its import resolves late", async () => {
    // expired.spec.ts misses its load bound, keeps running detached, and
    // registers a test when it finally resolves — inside the next file's
    // import window. The seal on expiry must drop it.
    const expired = writeSpec(
      "expired.spec.ts",
      `await new Promise((resolvePromise) => setTimeout(resolvePromise, 500));\ntest("registered after expiry", async () => {});\n`,
    );
    const next = writeSpec(
      "next.spec.ts",
      `await new Promise((resolvePromise) => setTimeout(resolvePromise, 280));\ntest("next test", async () => {});\n`,
    );
    const summary = await run(
      options(expired, {
        files: [expired, next],
        specLoadTimeoutMs: 350,
      }),
    );
    expect(summary.results).toHaveLength(2);
    expect(summary.results[0]?.title).toContain("expired.spec.ts");
    expect(summary.results[0]?.failure?.name).toBe("SpecLoadTimeoutError");
    expect(summary.results[1]?.title).toBe("next test");
  });
});

describe("registry", () => {
  it("reports a declaration with no function as that file's load failure", async () => {
    const file = join(specsDir, "bad.spec.ts");
    mkdirSync(specsDir, { recursive: true });
    writeFileSync(
      file,
      `import { test } from "${pathToFileURL(resolve(import.meta.dirname, "..", "..", "dist", "index.js")).href}";\ntest("bad", null);\n`,
      "utf-8",
    );
    const summary = await run(options(file));
    expect(summary.results).toHaveLength(1);
    expect(summary.results[0]).toMatchObject({
      status: "failed",
      failure: { name: "TypeError", phase: "load" },
    });
    expect(summary.results[0]?.failure?.message).toMatch(/needs a function/);
    expect(exitCodeFor(summary)).toBe(1);
  });
});
