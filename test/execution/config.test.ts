/**
 * Project config and spec discovery (Issue #34).
 *
 * The contract a consumer relies on: `ae-test.config.json` replaces repeated
 * flags, CLI beats config beats defaults, spec selection is reproducible, and
 * a discovery that finds nothing is a setup error — never a silent fake-host
 * run and never a green zero-test pass.
 *
 * CLI cases spawn the built `dist/cli.js` in a scratch consumer directory,
 * the same way `tarball-check.js` does, against the fake host only.
 */

import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  CONFIG_FILE_NAME,
  ConfigError,
  DEFAULT_SPEC_PATTERNS,
  discoverSpecs,
  findConfigFile,
  loadConfigFile,
  monotonicNowMs,
  type RunSummary,
} from "../../dist/index.js";

const CLI = resolve(import.meta.dirname, "..", "..", "dist", "cli.js");
const DIST_URL = pathToFileURL(resolve(import.meta.dirname, "..", "..", "dist", "index.js")).href;

// `returnedAtMs` is stamped inside the runner after the final report
// write, so a loaded scheduler can push the stamp past the nominal caller
// deadline by the housekeeping tail; receipt assertions carry a slack
// kept below the tightest caller→stop gap (issue #189).
const RECEIPT_DEADLINE_SLACK_MS = 150;

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ae-test-config-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf-8");
}

function writeSpec(dirPath: string, name: string, title = "a test"): string {
  const path = join(dirPath, name);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(
    path,
    `import { test, expect } from ${JSON.stringify(DIST_URL)};\n` +
      `test(${JSON.stringify(title)}, async ({ expect }) => { expect(1).toBe(1); });\n`,
    "utf-8",
  );
  return path;
}

/** Runs the built CLI; returns { status, stdout, stderr }. */
function cli(args: readonly string[], cwd: string) {
  const run = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: "utf-8",
    env: { ...process.env, VITEST: "1", AE_TEST_PENDING_DIR: join(dir, "pending-cli") },
    timeout: 15_000,
    killSignal: "SIGKILL",
  });
  return { status: run.status, stdout: run.stdout ?? "", stderr: run.stderr ?? "" };
}

describe("config file", () => {
  it("loads a valid config and resolves its directory", () => {
    const configPath = join(dir, "project", CONFIG_FILE_NAME);
    writeJson(configPath, { specs: ["tests/**/*.spec.ts"], host: "fake", timeoutMs: 5000 });

    const loaded = loadConfigFile(configPath);
    expect(loaded.dir).toBe(join(dir, "project"));
    expect(loaded.config.specs).toEqual(["tests/**/*.spec.ts"]);
    expect(loaded.config.host).toBe("fake");
    expect(loaded.config.timeoutMs).toBe(5000);
    expect(findConfigFile(join(dir, "project"))).toBe(configPath);
    expect(findConfigFile(dir)).toBeUndefined();
  });

  it("rejects invalid JSON, unknown keys and wrong types", () => {
    const bad = join(dir, "bad.json");
    writeFileSync(bad, "{ not json", "utf-8");
    expect(() => loadConfigFile(bad)).toThrow(ConfigError);

    writeJson(bad, { nope: true });
    expect(() => loadConfigFile(bad)).toThrow(/unknown key "nope"/);

    writeJson(bad, { timeoutMs: "fast" });
    expect(() => loadConfigFile(bad)).toThrow(/timeoutMs/);

    writeJson(bad, { host: "maybe" });
    expect(() => loadConfigFile(bad)).toThrow(/"real" or "fake"/);

    writeJson(bad, { specs: "tests/**" });
    expect(() => loadConfigFile(bad)).toThrow(/specs/);

    writeJson(bad, { hostEnv: { A: 1 } });
    expect(() => loadConfigFile(bad)).toThrow(/hostEnv\.A/);

    writeJson(bad, { receiver: { ownedInstance: "yes" } });
    expect(() => loadConfigFile(bad)).toThrow(/receiver\.ownedInstance/);

    writeJson(bad, { receiver: { nope: true } });
    expect(() => loadConfigFile(bad)).toThrow(/receiver.*unknown key "nope"/);

    writeJson(bad, { receiver: "owned" });
    expect(() => loadConfigFile(bad)).toThrow(/receiver.*must be an object/);
  });

  it("loads a receiver section with the owned selection", () => {
    const configPath = join(dir, "project", CONFIG_FILE_NAME);
    writeJson(configPath, {
      receiver: {
        ownedInstance: true,
        channelDir: "channels/owned",
        pluginArtifact: "artifacts/A8NReceiver.artifact.json",
      },
    });
    const loaded = loadConfigFile(configPath);
    expect(loaded.config.receiver).toEqual({
      ownedInstance: true,
      channelDir: "channels/owned",
      pluginArtifact: "artifacts/A8NReceiver.artifact.json",
    });
  });
});

describe("spec discovery", () => {
  it("finds spec files, skips node_modules and dot-directories, sorts", () => {
    writeSpec(dir, "b.spec.ts");
    writeSpec(dir, "a.spec.mjs");
    writeSpec(dir, "nested/c.spec.js");
    writeSpec(dir, "node_modules/dep/d.spec.ts");
    writeSpec(dir, ".hidden/e.spec.ts");
    writeSpec(dir, "not-a-spec.test.ts");
    writeFileSync(join(dir, "plain.ts"), "export {};\n", "utf-8");

    const found = discoverSpecs(DEFAULT_SPEC_PATTERNS, dir);
    expect(found.map((path) => relative(dir, path).split(sep).join("/"))).toEqual([
      "a.spec.mjs",
      "b.spec.ts",
      "nested/c.spec.js",
    ]);
  });

  it("honours explicit patterns and deduplicates overlaps", () => {
    writeSpec(dir, "one.spec.ts");
    writeSpec(dir, "two.spec.ts");
    const found = discoverSpecs(["*.spec.ts", "one.spec.ts", "two.spec.ts"], dir);
    expect(found).toHaveLength(2);
  });
});

describe("CLI with config and discovery", () => {
  it("runs a suite from ae-test.config.json alone", () => {
    const project = join(dir, "project");
    writeSpec(project, "suite/one.spec.mjs");
    writeJson(join(project, CONFIG_FILE_NAME), {
      specs: ["suite/**/*.spec.mjs"],
      host: "fake",
      resultsDir: "out",
    });

    const result = cli([], project);
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(
      readFileSync(join(project, "out", "report.json"), "utf-8"),
    ) as { results: Array<{ status: string }> };
    expect(report.results.map((r) => r.status)).toEqual(["passed"]);
  });

  it("resolves config paths against the config file, not the cwd", () => {
    const project = join(dir, "project");
    const elsewhere = join(dir, "elsewhere");
    mkdirSync(elsewhere, { recursive: true });
    writeSpec(project, "suite/one.spec.mjs");
    writeJson(join(project, CONFIG_FILE_NAME), {
      specs: ["suite/**/*.spec.mjs"],
      host: "fake",
      resultsDir: "out",
      projectsDir: "fixtures",
    });

    const result = cli(["--config", join(project, CONFIG_FILE_NAME)], elsewhere);
    expect(result.status, result.stderr).toBe(0);
    // The report landed under the config's directory, proving the relative
    // paths resolved there rather than under the invocation cwd.
    expect(readFileSync(join(project, "out", "report.json"), "utf-8")).toContain("passed");
  });

  it("discovers specs with default patterns when nothing selects them", () => {
    const project = join(dir, "project");
    writeSpec(project, "tests/alpha.spec.mjs");
    writeSpec(project, "tests/beta.spec.ts");

    const result = cli(["--fake-host", "--results-dir", join(dir, "results")], project);
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(
      readFileSync(join(dir, "results", "report.json"), "utf-8"),
    ) as { results: Array<{ title: string }> };
    expect(report.results).toHaveLength(2);
  });

  it("exits 2 when discovery finds nothing", () => {
    const project = join(dir, "empty");
    mkdirSync(project, { recursive: true });
    const result = cli([], project);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("no test files found");
  });

  it("exits 2 when --spec matches nothing", () => {
    const project = join(dir, "project");
    writeSpec(project, "one.spec.mjs");
    const result = cli(["--spec", "nothing/**/*.spec.mjs"], project);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("no test files found");
  });

  it("prefers positional files over config specs", () => {
    const project = join(dir, "project");
    writeSpec(project, "chosen/chosen.spec.mjs", "the chosen one");
    writeSpec(project, "other/other.spec.mjs", "the other one");
    writeJson(join(project, CONFIG_FILE_NAME), {
      specs: ["other/**/*.spec.mjs"],
      host: "fake",
    });

    const result = cli(["chosen/chosen.spec.mjs"], project);
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(
      readFileSync(join(project, ".ae-test-results", "report.json"), "utf-8"),
    ) as { results: Array<{ title: string }> };
    expect(report.results.map((r) => r.title)).toEqual(["the chosen one"]);
  });

  it("rejects files combined with --spec, and fake with real host", () => {
    const project = join(dir, "project");
    const spec = writeSpec(project, "one.spec.mjs");
    expect(cli([spec, "--spec", "*.spec.mjs"], project).status).toBe(2);
    expect(cli(["--fake-host", "--real-host"], project).status).toBe(2);
  });

  it("rejects an option token or empty value as --install-dir", () => {
    const project = join(dir, "project");
    mkdirSync(project, { recursive: true });
    for (const args of [
      ["--install-dir", "--fake-host"],
      ["--install-dir", ""],
    ]) {
      const result = cli(args, project);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("--install-dir needs a path value");
    }
    // A path that merely starts with a dash inside a directory is fine.
    const result = cli(["--install-dir", "./-custom-install", "--fake-host"], project);
    expect(result.stderr).not.toContain("--install-dir needs a path value");
  });

  it("rejects receiver selections without --transport in-ae-receiver", () => {
    const project = join(dir, "project");
    mkdirSync(project, { recursive: true });
    writeSpec(project, "one.spec.mjs");
    // The owned flag alone is an incomplete selection: refused as a
    // setup error before anything launches (ae-test #207).
    const flag = cli(["--receiver-owned-instance"], project);
    expect(flag.status).toBe(2);
    expect(flag.stderr).toContain("--receiver-* options require --transport in-ae-receiver");
    // A config "receiver" section without the transport flag refuses the
    // same way — the selection is never silently ignored.
    writeJson(join(project, CONFIG_FILE_NAME), {
      specs: ["*.spec.mjs"],
      host: "fake",
      receiver: { ownedInstance: true },
    });
    const cfg = cli([], project);
    expect(cfg.status).toBe(2);
    expect(cfg.stderr).toContain('config "receiver" requires --transport in-ae-receiver');
  });

  it("exits 2 for a missing explicit --config", () => {
    const result = cli(["--config", join(dir, "nope.json")], dir);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("cannot read config");
  });

  it("exits 2 for an invalid config file", () => {
    const project = join(dir, "project");
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, CONFIG_FILE_NAME), "{ broken", "utf-8");
    const result = cli([], project);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("not valid JSON");
  });

  it("lets the CLI override config values", () => {
    const project = join(dir, "project");
    writeSpec(project, "suite/one.spec.mjs", "config test");
    writeSpec(project, "suite/two.spec.mjs", "cli test");
    writeJson(join(project, CONFIG_FILE_NAME), {
      specs: ["suite/**/*.spec.mjs"],
      host: "fake",
      grep: "config",
    });

    // --grep on the command line replaces the config's grep.
    const result = cli(["--grep", "cli"], project);
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(
      readFileSync(join(project, ".ae-test-results", "report.json"), "utf-8"),
    ) as { results: Array<{ title: string }> };
    expect(report.results.map((r) => r.title)).toEqual(["cli test"]);
  });
});

describe("CLI one-shot exit (issue #201)", () => {
  it("exits non-zero and names the lingering resource when the process cannot drain", () => {
    const project = join(dir, "project");
    mkdirSync(project, { recursive: true });
    const spec = join(project, "leak.spec.mjs");
    writeFileSync(
      spec,
      `import { test } from ${JSON.stringify(DIST_URL)};\n` +
        `test("leaks a handle", async () => { setInterval(() => {}, 1_000); });\n`,
      "utf-8",
    );
    const result = cli(
      ["--fake-host", spec, "--results-dir", join(dir, "results")],
      project,
    );
    // The run itself passed and printed its report; the exit watchdog then
    // caught the leaked interval instead of letting the CLI linger.
    expect(result.stderr).toMatch(/still alive/);
    expect(result.stderr).toMatch(/Timeout/);
    expect(result.status).toBe(1);
  });

  it("exits without the watchdog firing on a clean run", () => {
    const project = join(dir, "project");
    writeSpec(project, "clean.spec.mjs");
    const result = cli(
      ["--fake-host", "--results-dir", join(dir, "results")],
      project,
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).not.toMatch(/still alive/);
  });
});

describe("CLI deadline budgets", () => {
  const resultsDir = (): string => join(dir, "results");

  function writeBodySpec(dirPath: string, name: string, body: string): string {
    const path = join(dirPath, name);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(
      path,
      `import { test, expect } from ${JSON.stringify(DIST_URL)};\n${body}\n`,
      "utf-8",
    );
    return path;
  }

  function baseArgs(spec: string): string[] {
    return [spec, "--fake-host", "--results-dir", resultsDir()];
  }

  function report(): Pick<RunSummary, "results"> {
    return JSON.parse(readFileSync(join(resultsDir(), "report.json"), "utf-8")) as Pick<RunSummary, "results">;
  }

  it("accepts all three budgets and still passes a normal spec", () => {
    const project = join(dir, "project");
    const spec = writeBodySpec(
      project,
      "ok.spec.mjs",
      `test("passes", async () => { expect(1).toBe(1); });`,
    );
    const result = cli(
      [
        ...baseArgs(spec),
        "--deadline-caller",
        "30000",
        "--deadline-stop",
        "31000",
        "--deadline-recovery",
        "32000",
      ],
      project,
    );
    expect(result.status, result.stderr).toBe(0);
    expect(report().results[0]?.status).toBe("passed");
  });

  it("reports a load deadline without importing a spec on an expired CLI budget", () => {
    const project = join(dir, "project");
    const imported = join(dir, "imported");
    const ran = join(dir, "ran");
    const spec = writeBodySpec(
      project,
      "expired.spec.mjs",
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(imported)}, "");
test("must not run", async () => { writeFileSync(${JSON.stringify(ran)}, ""); });
await new Promise(() => {});`,
    );
    const began = monotonicNowMs();
    const result = cli([
      ...baseArgs(spec),
      "--spec-load-timeout", "2000",
      "--deadline-caller", "0.000001",
      "--deadline-stop", "200",
      "--deadline-recovery", "1000",
    ], project);
    expect(result.status, result.stderr).toBe(1);
    expect(existsSync(imported)).toBe(false);
    expect(existsSync(ran)).toBe(false);
    expect(existsSync(join(dir, "pending-cli"))).toBe(false);
    // The bound guards against a hang, not scheduler jitter: spawning
    // `node dist/cli.js` alone costs ~1.7s on Windows before the expired
    // budget is even evaluated.
    expect(monotonicNowMs() - began).toBeLessThan(
      process.platform === "win32" ? 5_000 : 1_500,
    );
    const { results } = report();
    expect(results).toMatchObject([{
      status: "timed-out",
      failure: {
        name: "RunDeadlineError",
        message: expect.stringContaining("caller deadline expired before spec import"),
        phase: "load",
        recovery: { delivery: "not-sent", state: "not-required", reentry: "blocked" },
      },
    }]);
    expect(results[0]?.session).toBeUndefined();
  });

  it("caps the post-timeout body drain at the stop deadline", () => {
    const project = join(dir, "project");
    const spec = writeBodySpec(
      project,
      "hang.spec.mjs",
      `test("never settles", async () => { await new Promise(() => {}); });`,
    );

    // Baseline: no deadline flags, so the runner drains for the full
    // drainTimeoutMs (5000) after the 300ms body budget.
    const unbounded = cli([...baseArgs(spec), "--timeout", "300"], project);
    expect(unbounded.status, unbounded.stderr).toBe(1);
    const unboundedDuration = report().results[0]?.durationMs ?? 0;

    // Same spec with CLI deadline budgets: the stop deadline cuts the drain
    // short of the 5000ms default no matter how early the test started.
    const bounded = cli(
      [
        ...baseArgs(spec),
        "--timeout",
        "300",
        "--deadline-caller",
        "2000",
        "--deadline-stop",
        "2200",
        "--deadline-recovery",
        "8000",
      ],
      project,
    );
    expect(bounded.status, bounded.stderr).toBe(1);
    expect(report().results[0]?.status).toBe("timed-out");
    // The deadline run must finish its drain materially sooner than the
    // unbounded run; the margin absorbs launch/teardown jitter.
    expect(report().results[0]?.durationMs ?? 0).toBeLessThan(unboundedDuration - 1500);
  });

  it("rejects a partial deadline triple as a setup error", () => {
    const project = join(dir, "project");
    const spec = writeBodySpec(project, "ok.spec.mjs", `test("passes", async () => {});`);
    const result = cli(
      [...baseArgs(spec), "--deadline-caller", "30000", "--deadline-stop", "31000"],
      project,
    );
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("given together");
  });

  it("rejects budgets out of caller <= stop <= recovery order", () => {
    const project = join(dir, "project");
    const spec = writeBodySpec(project, "ok.spec.mjs", `test("passes", async () => {});`);
    const result = cli(
      [
        ...baseArgs(spec),
        "--deadline-caller",
        "5000",
        "--deadline-stop",
        "4000",
        "--deadline-recovery",
        "6000",
      ],
      project,
    );
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("caller <= stop <= recovery");
  });

  it("rejects a non-positive budget", () => {
    const project = join(dir, "project");
    const spec = writeBodySpec(project, "ok.spec.mjs", `test("passes", async () => {});`);
    const result = cli(
      [
        ...baseArgs(spec),
        "--deadline-caller",
        "0",
        "--deadline-stop",
        "1000",
        "--deadline-recovery",
        "2000",
      ],
      project,
    );
    expect(result.status).toBe(2);
  });
});

describe("CLI readback source", () => {
  const resultsDir = (): string => join(dir, "results");
  const projectsDir = (): string => join(dir, "projects");

  function writeReadbackSpec(dirPath: string, name: string, body: string): string {
    const path = join(dirPath, name);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(
      path,
      `import { test, expect } from ${JSON.stringify(DIST_URL)};\n${body}\n`,
      "utf-8",
    );
    return path;
  }

  function baseArgs(spec: string): string[] {
    return [
      spec,
      "--fake-host",
      "--results-dir",
      resultsDir(),
      "--projects-dir",
      projectsDir(),
    ];
  }

  function report(): {
    results: Array<{
      status: string;
      readbacks?: Array<{ verdict: string; reason: string }>;
    }>;
  } {
    return JSON.parse(readFileSync(join(resultsDir(), "report.json"), "utf-8")) as {
      results: Array<{
        status: string;
        readbacks?: Array<{ verdict: string; reason: string }>;
      }>;
    };
  }

  beforeEach(() => {
    mkdirSync(projectsDir(), { recursive: true });
    writeFileSync(join(projectsDir(), "fixture.aep"), "placeholder", "utf-8");
  });

  it("confirms createComp against the fake application model", () => {
    const project = join(dir, "project");
    const spec = writeReadbackSpec(
      project,
      "readback.spec.mjs",
      `test("readback", async ({ ae, fixture, readback, expect }) => {
        const p = await ae.openProject(fixture.project("fixture.aep"));
        const { operation, verdict } = await readback.createComp(p, {
          name: "Verified", width: 64, height: 64, duration: 5, frameRate: 30,
        });
        expect(operation.status).toBe("ok");
        expect(verdict.verdict).toBe("confirmed");
      });`,
    );
    const result = cli(baseArgs(spec), project);
    expect(result.status, result.stderr).toBe(0);
    const readbacks = report().results[0]?.readbacks;
    expect(readbacks?.[0]?.verdict).toBe("confirmed");
    expect(readbacks?.[0]?.reason).toBe("comp-created");
  });

  it("refutes createComp when the target name already exists", () => {
    const project = join(dir, "project");
    const spec = writeReadbackSpec(
      project,
      "readback.spec.mjs",
      `test("readback", async ({ ae, fixture, readback, expect }) => {
        const p = await ae.openProject(fixture.project("fixture.aep"));
        await p.createComp({ name: "Verified", width: 64, height: 64, duration: 5, frameRate: 30 });
        const { verdict } = await readback.createComp(p, {
          name: "Verified", width: 64, height: 64, duration: 5, frameRate: 30,
        });
        expect(verdict.verdict).toBe("refuted");
      });`,
    );
    const result = cli(baseArgs(spec), project);
    expect(result.status, result.stderr).toBe(0);
    expect(report().results[0]?.readbacks?.[0]?.verdict).toBe("refuted");
    expect(report().results[0]?.readbacks?.[0]?.reason).toBe("target-preexists");
  });
});

describe("CLI deferred recovery", () => {
  /**
   * The audit contract for issue #189, proven across real processes: the
   * parent observes `report.json` on disk (the actual receipt), compares it
   * against the echoed `deadline.callerDeadlineMs` on the shared monotonic
   * clock, watches a second CLI invocation get refused while recovery is
   * in flight, and sees the route released only after `recovered`.
   */
  function cliAsync(args: readonly string[], cwd: string, pendingDir: string) {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd,
      env: { ...process.env, VITEST: "1", AE_TEST_PENDING_DIR: pendingDir },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf-8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf-8");
    });
    const done = new Promise<number | null>((resolvePromise) => {
      child.on("exit", (code) => resolvePromise(code));
    });
    return { done, stdout: () => stdout, stderr: () => stderr };
  }

  function findRecoveryJson(root: string): string | undefined {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      const path = join(root, entry.name);
      if (entry.isDirectory()) {
        const found = findRecoveryJson(path);
        if (found !== undefined) {
          return found;
        }
      } else if (entry.name === "recovery.json") {
        return path;
      }
    }
    return undefined;
  }

  /** Polls until `report.json` exists without the `partial` flag. */
  async function awaitFinalReport(
    resultsDir: string,
    timeoutMs = 15_000,
  ): Promise<{ deadline?: { callerDeadlineMs: number }; finishedAtMs?: number }> {
    const until = Date.now() + timeoutMs;
    for (;;) {
      const path = join(resultsDir, "report.json");
      if (existsSync(path)) {
        try {
          const report = JSON.parse(readFileSync(path, "utf-8")) as {
            partial?: boolean;
            deadline?: { callerDeadlineMs: number };
            finishedAtMs?: number;
          };
          if (report.partial !== true) {
            return report;
          }
        } catch {
          // mid-write; poll again
        }
      }
      if (Date.now() >= until) {
        throw new Error("final report.json was not written");
      }
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
    }
  }

  it("returns inside the caller deadline, refuses a concurrent CLI, then readmits", async () => {
    const project = join(dir, "project");
    const pendingDir = join(dir, "pending");
    mkdirSync(pendingDir, { recursive: true });
    const spec = join(project, "hang.spec.mjs");
    mkdirSync(project, { recursive: true });
    writeFileSync(
      spec,
      `import { test, expect } from ${JSON.stringify(DIST_URL)};\n` +
        `test("hangs", async () => { await new Promise(() => {}); });\n`,
      "utf-8",
    );

    const firstDir = join(dir, "results-1");
    const first = cliAsync(
      [
        spec,
        "--fake-host",
        "--results-dir",
        firstDir,
        "--deadline-caller",
        "1500",
        "--deadline-stop",
        "8000",
        "--deadline-recovery",
        "12000",
      ],
      project,
      pendingDir,
    );

    // The parent observes the report the moment it lands — that observation
    // is the caller's actual receipt, on the same monotonic clock the CLI
    // echoed into `deadline`.
    const report = await awaitFinalReport(firstDir);
    const receiptAtMs = monotonicNowMs();
    expect(report.deadline).toBeDefined();
    expect(receiptAtMs).toBeLessThanOrEqual(
      report.deadline?.callerDeadlineMs ?? 0,
    );
    expect(report.finishedAtMs ?? Infinity).toBeLessThanOrEqual(
      report.deadline?.callerDeadlineMs ?? 0,
    );

    // While the first CLI's tracker still owns the route — the body drain
    // runs until the stop deadline — a second CLI process is refused before
    // it can launch anything.
    const secondDir = join(dir, "results-2");
    const second = cliAsync(
      [
        spec,
        "--fake-host",
        "--results-dir",
        secondDir,
        "--deadline-caller",
        "8000",
        "--deadline-stop",
        "8100",
        "--deadline-recovery",
        "8200",
      ],
      project,
      pendingDir,
    );
    const secondCode = await second.done;
    expect(secondCode).toBe(1);
    const secondReport = JSON.parse(
      readFileSync(join(secondDir, "report.json"), "utf-8"),
    ) as {
      results: Array<{
        status: string;
        failure?: { name?: string; admission?: { reason?: string } };
        session?: { launched?: boolean };
      }>;
    };
    expect(secondReport.results[0]?.failure?.name).toBe("RouteAdmissionError");
    expect(secondReport.results[0]?.failure?.admission?.reason).toMatch(
      /unreconciled ownership/,
    );
    expect(secondReport.results[0]?.session?.launched).toBe(false);

    // The first run finishes its drain, tears down, and exits nonzero.
    expect(await first.done).toBe(1);

    // recovery.json separates receipt from recovery finish.
    const recordPath = findRecoveryJson(firstDir);
    expect(recordPath).toBeDefined();
    const record = JSON.parse(readFileSync(recordPath as string, "utf-8")) as {
      outcome?: string;
      returnedAtMs?: number | null;
      finishedAtMs?: number;
    };
    expect(record.outcome).toBe("recovered");
    expect(record.returnedAtMs).not.toBeNull();
    expect(record.returnedAtMs as number).toBeLessThanOrEqual(
      (report.deadline?.callerDeadlineMs ?? 0) + RECEIPT_DEADLINE_SLACK_MS,
    );
    expect(record.finishedAtMs as number).toBeGreaterThan(
      record.returnedAtMs as number,
    );

    // Once the outcome is `recovered` the route is released: a third CLI
    // launches and passes.
    const okSpec = join(project, "ok.spec.mjs");
    writeFileSync(
      okSpec,
      `import { test, expect } from ${JSON.stringify(DIST_URL)};\n` +
        `test("passes", async () => { expect(1).toBe(1); });\n`,
      "utf-8",
    );
    const third = cliAsync(
      [okSpec, "--fake-host", "--results-dir", join(dir, "results-3")],
      project,
      pendingDir,
    );
    expect(await third.done, third.stderr()).toBe(0);
  });

  it("meets the original 1000/1200/2000 budget: normal passes, unresolved returns pending inside the deadline, micro-budget starts nothing", async () => {
    // Issue #189 audit: the distributed CLI at the ORIGINAL budgets, with
    // the parent recording spawn start, the child's echoed absolute
    // deadline, the moment the parent finished reading the typed result,
    // and the recovery/quarantine completion separately. Spawn-inclusive
    // total is reported but never substituted for the run deadline.
    const project = join(dir, "project-tight");
    const pendingDir = join(dir, "pending-tight");
    mkdirSync(pendingDir, { recursive: true });
    mkdirSync(project, { recursive: true });
    const okSpec = join(project, "ok.spec.mjs");
    writeFileSync(
      okSpec,
      `import { test, expect } from ${JSON.stringify(DIST_URL)};\n` +
        `test("ok", async ({ ae }) => { await ae.version(); });\n`,
      "utf-8",
    );
    const hangSpec = join(project, "hang.spec.mjs");
    writeFileSync(
      hangSpec,
      `import { test } from ${JSON.stringify(DIST_URL)};\n` +
        `test("hangs", async () => { await new Promise(() => {}); });\n`,
      "utf-8",
    );
    const BUDGET = ["--deadline-caller", "1000", "--deadline-stop", "1200", "--deadline-recovery", "2000"];

    type Receipt = {
      spawnAtMs: number;
      callerDeadlineMs?: number | undefined;
      receiptAtMs: number;
      spawnToReceiptMs: number;
      withinCaller: boolean;
      exitCode: number | null;
      status?: string | undefined;
      failure?: string | undefined;
      launched?: boolean | undefined;
      recovery?:
        | { outcome?: string; returnedAtMs?: number | null; finishedAtMs?: number }
        | undefined;
    };

    async function cliReceipt(
      spec: string,
      tag: string,
      extra: readonly string[] = BUDGET,
    ): Promise<Receipt> {
      const resultsDir = join(dir, `tight-${tag}`);
      const spawnAtMs = monotonicNowMs();
      const child = cliAsync(
        [spec, "--fake-host", "--results-dir", resultsDir, ...extra],
        project,
        pendingDir,
      );
      const report = await awaitFinalReport(resultsDir, 20_000);
      const receiptAtMs = monotonicNowMs();
      const callerDeadlineMs = report.deadline?.callerDeadlineMs;
      const recordPath = findRecoveryJson(resultsDir);
      const record =
        recordPath === undefined
          ? undefined
          : (JSON.parse(readFileSync(recordPath, "utf-8")) as Receipt["recovery"]);
      const first = JSON.parse(
        readFileSync(join(resultsDir, "report.json"), "utf-8"),
      ) as {
        results: Array<{
          status?: string;
          failure?: { name?: string };
          session?: { launched?: boolean };
        }>;
      };
      return {
        spawnAtMs,
        ...(callerDeadlineMs === undefined ? {} : { callerDeadlineMs }),
        receiptAtMs,
        spawnToReceiptMs: Math.round(receiptAtMs - spawnAtMs),
        withinCaller:
          callerDeadlineMs !== undefined && receiptAtMs <= callerDeadlineMs,
        exitCode: await child.done,
        status: first.results[0]?.status,
        failure: first.results[0]?.failure?.name,
        launched: first.results[0]?.session?.launched,
        ...(record === undefined ? {} : { recovery: record }),
      };
    }

    // Normal control: the whole launch/body/teardown/report cycle fits the
    // 750ms execution window the proportional headroom leaves.
    const normal = await cliReceipt(okSpec, "normal");
    expect(normal.exitCode, "normal CLI failed").toBe(0);
    expect(normal.status).toBe("passed");
    expect(normal.withinCaller).toBe(true);

    // Unresolved work: typed pending result is receivable inside the caller
    // deadline; the tracker then drains the body only until the stop
    // deadline, tears the session down, and records a terminal outcome at
    // the recovery deadline — a distinct instant, not conflated with
    // receipt. A body that never settles is recorded honestly
    // (body-still-running) and the route is released once teardown
    // reconciles ownership: `recovered`, not `quarantined` — quarantine is
    // reserved for a launch still unresolved at the recovery deadline.
    const pending = await cliReceipt(hangSpec, "pending");
    expect(pending.exitCode).toBe(1);
    expect(pending.failure).toBe("RunDeadlineError");
    expect(pending.withinCaller).toBe(true);
    // The tracker outlives the report: wait for the terminal outcome.
    const pendingDirResults = join(dir, "tight-pending");
    const until = Date.now() + 10_000;
    let record:
      | {
          outcome?: string;
          returnedAtMs?: number | null;
          finishedAtMs?: number;
          events?: Array<{ kind?: string }>;
        }
      | undefined;
    for (;;) {
      const found = findRecoveryJson(pendingDirResults);
      if (found !== undefined) {
        record = JSON.parse(readFileSync(found, "utf-8")) as typeof record;
        if (record?.outcome !== undefined) break;
      }
      if (Date.now() >= until) throw new Error("recovery.json outcome missing");
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
    }
    expect(record?.outcome).toBe("recovered");
    expect(record?.events?.some((event) => event.kind === "body-still-running")).toBe(true);
    expect(record?.returnedAtMs).not.toBeNull();
    expect(record?.returnedAtMs as number).toBeLessThanOrEqual(
      (pending.callerDeadlineMs ?? 0) + RECEIPT_DEADLINE_SLACK_MS,
    );
    // Recovery completed at its own deadline — after the caller deadline
    // and after receipt; the record keeps them separate.
    expect(record?.finishedAtMs as number).toBeGreaterThan(
      record?.returnedAtMs as number,
    );

    // Effectively expired budget: by the time the run starts its window is
    // already gone — typed failure and zero launches are the judgment here
    // (a 1ms caller deadline cannot be "received within" by any
    // implementation; the audit asks for the zero-start distinction).
    const expired = await cliReceipt(okSpec, "expired", [
      "--deadline-caller", "1", "--deadline-stop", "2", "--deadline-recovery", "3",
    ]);
    expect(expired.exitCode).toBe(1);
    expect(expired.failure).toBe("RunDeadlineError");
    expect(expired.launched).not.toBe(true);
  });
});
