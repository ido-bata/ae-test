#!/usr/bin/env node
/**
 * One-shot acceptance measurement (issue #201).
 *
 *   node scripts/oneshot-measure.mjs [--runs <n>] [--spec <file>] [--out <file>] [--run-bound <ms>]
 *
 * Runs the built CLI (`dist/cli.js --fake-host`) against a single real
 * operation spec `n` times and reports, per FR2 of #201:
 *
 *   - business outcome (status passed/failed/interrupted), reclaim rate
 *     (confirmed cleanup of the fake session), and exit health (exit code, watchdog
 *     fires) as SEPARATE rates — a run can pass its assertions yet leave
 *     the process unclean, and the summary must not blur that
 *   - elapsed distribution and max, split into launch / body / drain /
 *     teardown from `report.json`'s per-result `timing` — launch time is
 *     never conflated with processing or post-processing exit time
 *   - CLI exit lag: wall time from the moment the FINAL report.json
 *     (partial flag cleared) was observed on disk until process exit —
 *     the honest measure of "report received but process still alive".
 *     `report.durationMs` is the runner's own clock and cannot see work
 *     the runner delegated past its return, so it is not the receipt
 *     point
 *
 * Every child wait is bounded by `--run-bound` (default 60000 ms): a run
 * that outlives it is SIGKILLed by the harness and recorded as
 * `boundExceeded` — the measurement itself never hangs on a wedged CLI.
 *
 * Declared targets, fixed BEFORE this measurement from existing evidence
 * (do not tune them after seeing numbers):
 *
 *   fake host, warm cache, single trivial spec:
 *     - wall exit            <= 5000 ms   (observed ~1100 ms pre-change)
 *     - launch phase         <= 1000 ms   (observed ~7 ms)
 *     - teardown phase       <= 1000 ms   (observed ~50 ms)
 *     - success rate         = 100%
 *     - reclaim rate         = 100%       (no partial or pending cleanup)
 *     - reclaim to exit      <= 500 ms    (detect a retained 1 s poll)
 *     - 10 consecutive runs, no exclusions, unattended fake CLI only
 *
 *   real host is NOT measured here: the qualified lane is unadmitted
 *   (ae-a8n #636). Prior unqualified evidence: cold launch ~52 s on
 *   macOS verify-clone (ae-a8n #680 measurement). Real-host targets are
 *   declared but unverified until the qualified lane exists.
 */
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const CLI = join(ROOT, "dist", "cli.js");
const DIST_URL = new URL("../dist/index.js", import.meta.url).href;
const now = () => Number(process.hrtime.bigint()) / 1e6;

function parseArgs(argv) {
  const options = { runs: 10, spec: undefined, out: undefined, runBound: 60_000 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--runs") options.runs = Number(argv[++i]);
    else if (arg === "--spec") options.spec = argv[++i];
    else if (arg === "--out") options.out = argv[++i];
    else if (arg === "--run-bound") options.runBound = Number(argv[++i]);
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (!Number.isInteger(options.runs) || options.runs <= 0) {
    throw new Error("--runs needs a positive integer");
  }
  if (!Number.isSafeInteger(options.runBound) || options.runBound <= 0 || options.runBound > 0x7fffffff) {
    throw new Error("--run-bound needs a positive number of milliseconds");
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
  const at = (q) => sorted[Math.ceil(q * sorted.length) - 1] ?? null;
  return {
    count: sorted.length,
    min: sorted[0] ?? null,
    median: sorted.length % 2 || !sorted.length ? at(0.5) :
      (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2,
    p90: at(0.9),
    p95: at(0.95),
    max: sorted.at(-1) ?? null,
  };
}

function claimsCleared(pending) {
  try {
    return readdirSync(join(pending, "runner-fake-host")).length === 0;
  } catch {
    return false;
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const scratch = join(ROOT, ".tmp", "runs");
  mkdirSync(scratch, { recursive: true });
  const work = mkdtempSync(join(scratch, "oneshot-"));
  const pending = join(work, "pending");
  let clean = false;
  try {
    const specPath = options.spec ? resolve(options.spec) : join(work, "oneshot.spec.mjs");
    if (options.spec === undefined) {
      writeFileSync(specPath, DEFAULT_SPEC, "utf-8");
    }
    const projectDir = join(work, "project");
    mkdirSync(join(projectDir, "fixtures"), { recursive: true });
    writeFileSync(join(projectDir, "fixtures", "fixture.aep"), "placeholder", "utf-8");

    const runs = [];
    for (let i = 0; i < options.runs; i++) {
      const resultsDir = join(work, `results-${i}`);
      const reportPath = join(resultsDir, "report.json");
      const started = now();
      let reportReceiptMs = null;
      let childDone = false;
      // Receipt watcher: the final report.json is the one whose `partial`
      // flag has cleared. Poll it while the child runs so exit lag is
      // measured from when a consumer could actually read the result,
      // not from the runner's internal durationMs.
      const receiptWatch = (async () => {
        const giveUpAt = started + options.runBound + 10_000;
        while (!childDone && now() < giveUpAt) {
          try {
            const parsed = JSON.parse(readFileSync(reportPath, "utf-8"));
            if (parsed.partial !== true) {
              reportReceiptMs = now();
              return;
            }
          } catch {
            // absent or mid-write; retry
          }
          await new Promise((resolvePromise) => setTimeout(resolvePromise, 2));
        }
      })();
      let exitCode = 0;
      let stderr = "";
      let boundExceeded = false;
      try {
        const output = await execFileAsync(
          process.execPath,
          [CLI, "--fake-host", specPath, "--results-dir", resultsDir, "--projects-dir", join(projectDir, "fixtures")],
          {
            cwd: projectDir,
            env: { ...process.env, VITEST: "1", AE_TEST_PENDING_DIR: pending },
            timeout: options.runBound,
            killSignal: "SIGKILL",
            maxBuffer: 16 * 1024 * 1024,
          },
        );
        stderr = output.stderr;
      } catch (error) {
        boundExceeded = error.killed === true;
        exitCode = error.code ?? (boundExceeded ? 137 : 1);
        stderr = String(error.stderr ?? "");
      } finally {
        childDone = true;
      }
      const wallEnd = now();
      await receiptWatch;
      const wallMs = Math.round(wallEnd - started);
      let report;
      try {
        report = JSON.parse(readFileSync(reportPath, "utf-8"));
      } catch {
        report = undefined;
      }
      const result = report?.results?.length === 1 ? report.results[0] : undefined;
      const final = report?.schema === "ae-test.report/v1" && report.partial !== true && !!result;
      const timing = result?.timing ?? {};
      const body = timing.bodySettledAtMs;
      const reclaimed = timing.reclaimedAtMs;
      const valid = (mark) => Number.isFinite(mark) && started <= mark && mark <= wallEnd;
      const recovery = result?.failure?.recovery;
      const verified = final && claimsCleared(pending) &&
        result.cleanup?.status === "ok" && result.cleanup.quit === true &&
        !recovery?.pending && recovery?.state !== "unrecovered" && valid(reclaimed);
      const watchdog = /still alive/.test(stderr);
      const passed = final && valid(body) && (result.status === "passed" ||
        (result.failure?.phase === "cleanup" && result.failure.name === "CleanupError"));
      const complete = passed && result.status === "passed" && verified &&
        body <= reclaimed && exitCode === 0 && !watchdog && !boundExceeded;
      runs.push({
        final, passed, verified, complete, recovery,
        refused: Boolean(result?.failure?.admission || result?.failure?.name === "RouteAdmissionError"),
        deadlineExceeded: boundExceeded || result?.status === "timed-out" ||
          /TimeoutError$/.test(result?.cleanup?.name ?? ""),
        bodyToReclaimMs: verified && valid(body) && body <= reclaimed ? reclaimed - body : null,
        reclaimToExitMs: verified ? wallEnd - reclaimed : null,
        bodyToExitMs: valid(body) ? wallEnd - body : null,
        wallMs,
        exitCode,
        boundExceeded,
        status: result?.status ?? (boundExceeded ? "bound-exceeded" : "no-report"),
        cleanup: result?.cleanup?.status ?? "absent",
        durationMs: report?.durationMs ?? null,
        exitLagMs:
          reportReceiptMs === null ? null : Math.round(wallEnd - reportReceiptMs),
        timing,
        watchdog,
      });
    }

    const pick = (key) => runs.map((run) => run[key]).filter((v) => typeof v === "number");
    const phase = (key) =>
      runs
        .map((run) => run.timing?.[key])
        .filter((v) => typeof v === "number");
    const summary = {
      schema: "ae-test.oneshot-measure/v2",
      route: "runner-fake-host",
      spec: specPath,
      runs: options.runs,
      runBoundMs: options.runBound,
      // Three separate rates: business outcome, resource reclaim, and
      // process-exit health. They answer different questions and must not
      // be merged into a single "success" number.
      completed: runs.filter((r) => r.complete).length,
      completionRate: runs.filter((r) => r.complete).length / runs.length,
      businessPassRate: runs.filter((r) => r.passed).length / runs.length,
      reclaimed: runs.filter((r) => r.verified).length,
      reclaimRate: runs.filter((r) => r.verified).length / runs.length,
      refused: runs.filter((r) => r.refused).length,
      refusalRate: runs.filter((r) => r.refused).length / runs.length,
      deadlineExceeded: runs.filter((r) => r.deadlineExceeded).length,
      deadlineExceededRate: runs.filter((r) => r.deadlineExceeded).length / runs.length,
      // Neither an exit code nor a teardown result observes operator activity.
      manualInterventions: null,
      manualInterventionRate: null,
      cleanExitRate:
        runs.filter((r) => r.exitCode === 0 && !r.watchdog && !r.boundExceeded).length /
        runs.length,
      boundExceeded: runs.filter((r) => r.boundExceeded).length,
      watchdogFires: runs.filter((r) => r.watchdog).length,
      wallMs: stats(pick("wallMs")),
      exitLagMs: stats(pick("exitLagMs")),
      bodyToReclaimMs: stats(pick("bodyToReclaimMs")),
      reclaimToExitMs: stats(pick("reclaimToExitMs")),
      bodyToExitMs: stats(pick("bodyToExitMs")),
      drainMs: stats(phase("drainMs")),
      launchMs: stats(phase("launchMs")),
      bodyMs: stats(phase("bodyMs")),
      teardownMs: stats(phase("teardownMs")),
      failures: runs.filter((r) => !r.complete),
      attempts: runs,
    };
    const json = `${JSON.stringify(summary, null, 2)}\n`;
    if (options.out !== undefined) {
      writeFileSync(options.out, json, "utf-8");
    }
    process.stdout.write(json);
    clean = runs.every((run) => run.complete);
    if (!clean) process.exitCode = 1;
  } finally {
    if (clean) rmSync(work, { recursive: true, force: true });
    else process.stderr.write(`preserved one-shot evidence: ${work}\n`);
  }
}

main().catch((error) => {
  process.stderr.write(`oneshot-measure failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 2;
});
