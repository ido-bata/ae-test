#!/usr/bin/env node
/**
 * One-shot acceptance measurement (issue #201).
 *
 *   node scripts/oneshot-measure.mjs [--runs <n>] [--spec <file>] [--out <file>]
 *
 * Runs the built CLI (`dist/cli.js --fake-host`) against a single real
 * operation spec `n` times and reports, per FR2 of #201:
 *
 *   - success rate, manual-intervention rate (always 0 — no interactive
 *     input exists on this path), reclaim rate (cleanup.status per run)
 *   - elapsed distribution and max, split into launch / body / drain /
 *     teardown from `report.json`'s per-result `timing` — launch time is
 *     never conflated with processing or post-processing exit time
 *   - CLI exit lag: process wall time minus the runner's own durationMs,
 *     which is the only honest measure of "report printed but process
 *     still alive" (the exit watchdog would have failed such a run)
 *
 * Declared targets, fixed BEFORE this measurement from existing evidence
 * (do not tune them after seeing numbers):
 *
 *   fake host, warm cache, single trivial spec:
 *     - wall exit            <= 5000 ms   (observed ~1100 ms pre-change)
 *     - launch phase         <= 1000 ms   (observed ~7 ms)
 *     - teardown phase       <= 1000 ms   (observed ~50 ms)
 *     - success rate         = 100%
 *     - reclaim rate         = 100%       (cleanup.status "ok" every run)
 *
 *   real host is NOT measured here: the qualified lane is unadmitted
 *   (ae-a8n #636). Prior unqualified evidence: cold launch ~52 s on
 *   macOS verify-clone (ae-a8n #680 measurement). Real-host targets are
 *   declared but unverified until the qualified lane exists.
 */
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const CLI = join(ROOT, "dist", "cli.js");
const DIST_URL = new URL("../dist/index.js", import.meta.url).href;

function parseArgs(argv) {
  const options = { runs: 10, spec: undefined, out: undefined };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--runs") options.runs = Number(argv[++i]);
    else if (arg === "--spec") options.spec = argv[++i];
    else if (arg === "--out") options.out = argv[++i];
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (!Number.isInteger(options.runs) || options.runs <= 0) {
    throw new Error("--runs needs a positive integer");
  }
  return options;
}

const DEFAULT_SPEC = `import { test } from ${JSON.stringify(DIST_URL)};\n` +
  `test("one real operation", async ({ ae, fixture, expect }) => {\n` +
  `  const project = await ae.openProject(fixture.project("fixture.aep"));\n` +
  `  const comp = await project.comp("Main");\n` +
  `  await ae.version();\n` +
  `  expect(comp).toBeDefined();\n` +
  `});\n`;

function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
  return {
    count: sorted.length,
    min: sorted[0],
    median: at(0.5),
    p90: at(0.9),
    max: sorted[sorted.length - 1],
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const work = mkdtempSync(join(tmpdir(), "ae-test-oneshot-"));
  try {
    const specPath = options.spec ?? join(work, "oneshot.spec.mjs");
    if (options.spec === undefined) {
      writeFileSync(specPath, DEFAULT_SPEC, "utf-8");
    }
    const projectDir = join(work, "project");
    mkdirSync(join(projectDir, "fixtures"), { recursive: true });
    writeFileSync(join(projectDir, "fixtures", "fixture.aep"), "placeholder", "utf-8");

    const runs = [];
    for (let i = 0; i < options.runs; i++) {
      const resultsDir = join(work, `results-${i}`);
      const started = performance.now();
      let exitCode = 0;
      let stderr = "";
      try {
        await execFileAsync(
          process.execPath,
          [CLI, "--fake-host", specPath, "--results-dir", resultsDir, "--projects-dir", join(projectDir, "fixtures")],
          { cwd: projectDir },
        );
      } catch (error) {
        exitCode = error.code ?? 1;
        stderr = String(error.stderr ?? "");
      }
      const wallMs = Math.round(performance.now() - started);
      let report;
      try {
        report = JSON.parse(readFileSync(join(resultsDir, "report.json"), "utf-8"));
      } catch {
        report = undefined;
      }
      const result = report?.results?.[0];
      runs.push({
        wallMs,
        exitCode,
        status: result?.status ?? "no-report",
        cleanup: result?.cleanup?.status ?? "absent",
        durationMs: report?.durationMs ?? null,
        exitLagMs: typeof report?.durationMs === "number" ? wallMs - report.durationMs : null,
        timing: result?.timing ?? {},
        watchdog: /still alive/.test(stderr),
      });
    }

    const pick = (key) => runs.map((run) => run[key]).filter((v) => typeof v === "number");
    const phase = (key) =>
      runs
        .map((run) => run.timing?.[key])
        .filter((v) => typeof v === "number");
    const summary = {
      schema: "ae-test.oneshot-measure/v1",
      spec: specPath,
      runs: options.runs,
      successRate: runs.filter((r) => r.status === "passed").length / runs.length,
      reclaimRate: runs.filter((r) => r.cleanup === "ok").length / runs.length,
      watchdogFires: runs.filter((r) => r.watchdog).length,
      wallMs: stats(pick("wallMs")),
      exitLagMs: stats(pick("exitLagMs")),
      launchMs: stats(phase("launchMs")),
      bodyMs: stats(phase("bodyMs")),
      teardownMs: stats(phase("teardownMs")),
      failures: runs.filter((r) => r.status !== "passed"),
    };
    const json = `${JSON.stringify(summary, null, 2)}\n`;
    if (options.out !== undefined) {
      writeFileSync(options.out, json, "utf-8");
    }
    process.stdout.write(json);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

main().catch((error) => {
  process.stderr.write(`oneshot-measure failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 2;
});
