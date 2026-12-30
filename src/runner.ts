/**
 * The runner: provision, run, judge, collect.
 *
 * One After Effects session per test. That is the conservative default: AE is
 * a single-instance application, so parallel sessions are not possible anyway,
 * and a fresh project per test keeps one test's state out of the next one's
 * result. Concurrency is a later question, and the right answer will involve
 * the worker boundary in `ae-farm`, not this loop.
 */

import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { monotonicNowMs } from "./recovery/clock.js";
import type { EXTERNAL_ADMISSION } from "./recovery/pending.js";
import {
  trackDeferredRecovery,
  type DeferredRecoveryWork,
} from "./recovery/deferred.js";

import type { AfterEffects, HostTransport, LaunchOptions } from "@ido-bata/ae-a8n";

import { expect, expectFrame } from "./expectations/expect.js";
import {
  PanelExpectation,
  type PanelCaptureProvenance,
} from "./expectations/panel-expect.js";
import {
  createSuiteCircuitBreaker,
  type ContinuationDecision,
  type EnvDamageInput,
} from "./circuit-breaker.js";
import type { CircuitBreakerLimits } from "./circuit-breaker.js";
import {
  envBlockReason,
  loadCapabilityCatalog,
  writeConformanceReport,
  type CapabilityCatalogIndex,
  type ConformanceRunOptions,
} from "./capability/conformance.js";
import { guardContext, guardSession } from "./context-guard.js";
import { EvidenceContext } from "./reporting/evidence.js";
import { WorkspaceExpectation } from "./expectations/workspace-expect.js";
import {
  HostNotOwnedError,
  TestContextRevokedError,
  TestFixture,
  type DelegatedFixtureOptions,
} from "./fixture.js";
import { RouteAdmissionError, RouteGate } from "./admission/route-gate.js";
import { fixedSpec, runManaged } from "./admission/managed.js";
import {
  DEFAULT_TIMEOUT_MS,
  clearRegistry,
  projectRelative,
  sealSpecModule,
  setDeclaringFile,
  setLoadGeneration,
  specModuleContext,
} from "./registry.js";
import { InputExpectation } from "./expectations/input-expect.js";
import { TimelineExpectation } from "./expectations/timeline-expect.js";
import { createReadbackContext } from "./expectations/readback.js";
import { SnapshotStore } from "./reporting/snapshot.js";
import {
  FAKE_TRANSPORT_KIND,
  REAL_TRANSPORT_KIND,
  type Artifact,
  type CleanupOutcome,
  type FailureRecovery,
  type IndependentReadbackSource,
  type ReadbackSourceFactory,
  type RunDeadline,
  type RunSummary,
  type SessionFacts,
  type TestContext,
  type TestDeclaration,
  type TestFailure,
  type TestResult,
  type TestStatus,
} from "./types.js";

export const DEFAULT_RESULTS_DIR = ".ae-test-results";

/** `RunDeadline` lives in types.ts so `RunSummary` can echo it back. */
export type { RunDeadline } from "./types.js";

/** Current value on the same monotonic clock `RunDeadline` uses. */
export { monotonicNowMs } from "./recovery/clock.js";

/**
 * Where snapshot baselines live by default: a directory meant to be committed,
 * unlike the results directory. The runner groups baselines into per-
 * environment subdirectories underneath it (see `snapshotEnvKey`).
 */
export const DEFAULT_BASELINE_DIR = "__snapshots__";

export type RunOptions = {
  /** Test files to import. */
  readonly files: readonly string[];
  /** Root for artifacts, traces, and reports. */
  readonly resultsDir?: string;
  /**
   * Directory holding snapshot baselines, meant to be committed to the
   * project. Defaults to `__snapshots__` under the current directory. Baselines
   * are grouped per environment (transport, OS/arch, After Effects version)
   * so a baseline recorded against the fake host or another AE version is
   * never compared against this run's renders. Normally read-only;
   * `--update-snapshots` rewrites only this directory.
   */
  readonly baselineDir?: string;
  /** Directory holding `.aep` project fixtures. */
  readonly projectsDir?: string;
  /** Per-test timeout, overridable per test. */
  readonly timeoutMs?: number;
  /** Record snapshot baselines instead of comparing. */
  readonly updateSnapshots?: boolean;
  /** Substring filter over test titles. */
  readonly grep?: string;
  /** Only run tests declaring at least one of these capability IDs. */
  readonly capabilityFilter?: readonly string[];
  /** Transport for every session; omit to use a real After Effects. */
  readonly transport?: HostTransport;
  /** Host script with this project's static extension methods, if any. */
  readonly hostScript?: string;
  /** Explicit After Effects installation; omit to discover one. */
  readonly installDir?: string;
  /** Variables set inside the After Effects process before anything else runs. */
  readonly hostEnv?: Readonly<Record<string, string>>;
  /**
   * Session authorization grant forwarded to `AfterEffects.launch`.
   * Required for privileged operations on attached routes (the in-AE
   * receiver); ignored by owned sessions beyond trace recording.
   */
  readonly authorization?: LaunchOptions["authorization"];
  /** Called after each test, for progress output. */
  readonly onResult?: (result: TestResult) => void;
  /**
   * Aborts the run: the in-flight test is interrupted (its body is not
   * cancelled — After Effects does not take one — but the runner stops
   * waiting, tears the session down within budget, and blocks the rest).
   * The CLI wires this to SIGINT/SIGTERM.
   */
  readonly signal?: AbortSignal;
  /**
   * Absolute monotonic deadlines for the whole run. `timeoutMs` stays the
   * per-test body budget; `deadline` adds the caller wait, stop drain, and
   * recovery bounds measured from before the first launch. Values are not
   * reset by spec loading, launch, drain, or teardown.
   */
  readonly deadline?: RunDeadline;
  /**
   * How long teardown may wait for `session.close()` before the cleanup
   * is reported as timed out. Defaults to the per-operation timeout plus
   * a margin, so a legitimately slow quit is never cut short.
   */
  readonly teardownTimeoutMs?: number;
  /**
   * How long a timed-out or interrupted body is given to settle before
   * teardown begins. Defaults to 5000.
   */
  readonly drainTimeoutMs?: number;
  /**
   * Bound on importing each spec file, in milliseconds (issue #201).
   * Defaults to 30000; the run's caller deadline, when given, tightens it.
   * A file that exceeds the bound is a load failure — the import cannot be
   * cancelled and keeps running detached, but its late registrations are
   * excluded from the run.
   */
  readonly specLoadTimeoutMs?: number;
  /** Write ae-devtools-schema conformance evidence for this run. */
  readonly conformance?: ConformanceRunOptions;
  /**
   * Suite circuit-breaker limits (Issue #149/#150). Partial overrides of
   * DEFAULT_CIRCUIT_BREAKER_LIMITS; the CLI fills this from
   * `ae-test.config.json`'s `circuitBreaker` key.
   */
  readonly circuitBreaker?: Partial<CircuitBreakerLimits>;
  /**
   * Debug-route gate shared by every fixture in the run. Defaults to the
   * shipped `.config/debug-routes.json` record; tests inject a fixture record.
   */
  readonly routeGate?: RouteGate;
  /**
   * Independent readback source for `context.readback` (#183): target state
   * acquired outside the operation's send path. A source object is shared
   * by every test; a factory is invoked once per launched session so the
   * source can close over that session's host. Without one, readback
   * verdicts are "unproven", never "confirmed".
   */
  readonly readback?: IndependentReadbackSource | ReadbackSourceFactory;
};

/**
 * The baseline namespace for one run's environment.
 *
 * A real host renders through the OS and an After Effects version, so its
 * baselines are keyed by transport kind, platform/arch and the host's own
 * version — a baseline recorded on macOS AE 26.x must not be compared on
 * Windows or another AE version. The in-process fake renders identically
 * everywhere by construction, so keying it by OS would only fragment
 * baselines; its kind alone is the namespace.
 */
function snapshotEnvKey(
  transport: HostTransport | undefined,
  session: AfterEffects,
): string {
  const kind =
    transport === undefined
      ? REAL_TRANSPORT_KIND
      : typeof transport.kind === "string" && transport.kind.length > 0
        ? transport.kind
        : "unknown-transport";
  const parts = [kind];
  if (kind !== FAKE_TRANSPORT_KIND) {
    parts.push(process.platform, process.arch);
    const ae = hostVersion(session);
    if (ae !== null) {
      parts.push(`ae-${ae.version}${ae.build === undefined ? "" : `-${ae.build}`}`);
    }
  }
  return parts.join("-").replace(/[^a-zA-Z0-9._-]+/g, "-");
}

function hostVersion(session: AfterEffects): { version: string; build?: string } | null {
  try {
    const info = session.info();
    return {
      version: info.version,
      ...(info.build === undefined ? {} : { build: info.build }),
    };
  } catch {
    return null;
  }
}

/** A test that exceeded its budget. The session is torn down regardless. */
class TestTimeoutError extends Error {
  constructor(title: string, timeoutMs: number) {
    super(`test "${title}" exceeded its ${timeoutMs}ms budget`);
    this.name = "TestTimeoutError";
  }
}

/** A spec file's module did not finish importing within its bound. */
class SpecLoadTimeoutError extends Error {
  constructor(file: string, timeoutMs: number) {
    super(`spec file ${file} did not finish loading within ${timeoutMs}ms`);
    this.name = "SpecLoadTimeoutError";
  }
}

/** The run was asked to stop (SIGINT/SIGTERM, or an aborted signal) mid-test. */
class RunInterruptedError extends Error {
  constructor(phase: "launch" | "body" | "") {
    super(
      phase === ""
        ? "the run was interrupted"
        : `the run was interrupted during ${phase === "launch" ? "session launch" : "the test body"}`,
    );
    this.name = "RunInterruptedError";
  }
}

/** A caller or recovery deadline expired while the runner was waiting. */
class RunDeadlineError extends Error {
  readonly stage: "load" | "launch" | "body";
  readonly deadline: "caller" | "recovery";

  constructor(stage: "load" | "launch" | "body", deadline: "caller" | "recovery", message?: string) {
    const activity = stage === "load" ? "spec import" : stage === "launch" ? "session launch" : "the test body";
    super(
      message ??
        `the run ${deadline} deadline expired during ${activity}`,
    );
    this.name = "RunDeadlineError";
    this.stage = stage;
    this.deadline = deadline;
  }
}

/**
 * How long a timed-out or interrupted body is given to settle before
 * teardown begins. The wait exists so operations already in flight can
 * land in the trace and so a body that was about to finish does not race
 * its own session's close; it is deliberately short — the budget is
 * already spent, and teardown must not be held hostage by a body that
 * will never settle.
 */
const DEFAULT_DRAIN_TIMEOUT_MS = 5_000;

/**
 * Bound on importing one spec file (issue #201). A module whose top-level
 * await never settles would otherwise stall the whole run before any test
 * starts — the one phase of the one-shot path that had no finite default.
 * The import itself cannot be cancelled; on expiry the file is recorded as
 * a load failure and any declarations it registers later are excluded.
 */
const DEFAULT_SPEC_LOAD_TIMEOUT_MS = 30_000;

/**
 * Slack added to the per-operation timeout when no explicit teardown
 * budget is configured: ae-a8n bounds a quit by the same per-operation
 * timeout the session launched with, so the wait has to outlast that
 * bound before it can mean "the close itself is stuck".
 */
const TEARDOWN_MARGIN_MS = 30_000;
const MIN_TEARDOWN_TIMEOUT_MS = 30_000;

/**
 * Headroom reserved inside `callerDeadlineMs` for the return path (issue
 * #189). Once a caller-facing wait is cut, the runner still has to build
 * the typed failure, collect evidence, persist `report.json` and hand the
 * result back — work the caller's deadline must also cover. Waits therefore
 * stop early enough that the actual receipt lands inside the caller's own
 * deadline instead of at its edge.
 *
 * The reserve is proportional to the budget, capped at
 * `RETURN_HEADROOM_MAX_MS`: a fixed subtraction would leave short but valid
 * deadlines (e.g. caller=1000ms) with no execution window at all and turn
 * every run into an instant refusal, while an unlimited reserve would hand
 * the whole budget back to the wait. A quarter of the remaining budget —
 * at most the cap — always leaves three quarters for launch, body and
 * teardown, and the reserve itself for the return path. A budget already
 * spent leaves no window: the run fails typed and fast rather than
 * promising a receipt it cannot make.
 */
const RETURN_HEADROOM_MAX_MS = 1_000;
const RETURN_HEADROOM_DIVISOR = 4;

/**
 * The absolute monotonic time caller-facing waits must stop at. Computed
 * once per run — at suite start, when the remaining caller budget is
 * still whole — so every wait in every test shares one fixed bound.
 */
function resolveCallerWaitDeadlineMs(
  deadline: RunDeadline,
  nowMs: number,
): number {
  const budgetMs = deadline.callerDeadlineMs - nowMs;
  const headroomMs = Math.min(
    RETURN_HEADROOM_MAX_MS,
    Math.max(0, Math.floor(budgetMs / RETURN_HEADROOM_DIVISOR)),
  );
  return deadline.callerDeadlineMs - headroomMs;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function validateRunDeadline(deadline: RunDeadline): void {
  const values = [
    deadline.callerDeadlineMs,
    deadline.stopDeadlineMs,
    deadline.recoveryDeadlineMs,
  ];
  if (values.some((value) => !Number.isFinite(value))) {
    throw new Error("run deadline values must be finite monotonic milliseconds");
  }
  if (
    deadline.callerDeadlineMs > deadline.stopDeadlineMs ||
    deadline.stopDeadlineMs > deadline.recoveryDeadlineMs
  ) {
    throw new Error("run deadline must satisfy caller <= stop <= recovery");
  }
}

let loadGeneration = 0;

/**
 * Imports each test file so its `test()` calls register.
 *
 * The module id carries a generation counter. ESM caches by URL, so without it
 * a second `run()` in the same process would import a cached module and find
 * an empty registry — the run would silently execute nothing and report zero
 * tests as a pass.
 */
export async function loadTestFiles(files: readonly string[]): Promise<void> {
  loadGeneration += 1;
  setLoadGeneration(loadGeneration);
  for (const file of files) {
    const absolute = resolve(file);
    setDeclaringFile(absolute);
    try {
      await specModuleContext.run({ generation: loadGeneration, file: absolute }, () =>
        import(`${pathToFileURL(absolute).href}?run=${loadGeneration}`),
      );
    } finally {
      sealSpecModule(absolute);
    }
  }
}

type SpecLoadError = {
  readonly file: string;
  readonly error: unknown;
};

type SpecLoadBounds = {
  readonly signal?: AbortSignal | undefined;
  /** Per-file import bound; already resolved to a concrete value. */
  readonly timeoutMs: number;
  /** Caller-facing wait bound shared by the whole run, if any. */
  readonly callerWaitAtMs?: number | undefined;
};

/**
 * Imports each spec file, collecting per-file failures instead of throwing.
 *
 * `run()` uses this so one broken spec cannot take the whole suite's
 * evidence down with it; the exported `loadTestFiles` keeps its
 * fail-fast contract for programmatic callers. An aborted signal stops
 * the remaining imports — there is nothing left to run them for.
 *
 * Each import is bounded (issue #201): a spec whose top-level await never
 * settles used to stall the run before any test — and before the deadline
 * machinery could engage. A file timeout allows the next import; a caller
 * deadline ends loading for the run.
 */
async function loadSpecsIsolated(
  files: readonly string[],
  bounds: SpecLoadBounds,
): Promise<SpecLoadError[]> {
  loadGeneration += 1;
  setLoadGeneration(loadGeneration);
  const errors: SpecLoadError[] = [];
  for (const file of files) {
    if (bounds.signal?.aborted === true) {
      break;
    }
    const absolute = resolve(file);
    const callerRemainingMs =
      bounds.callerWaitAtMs === undefined
        ? Number.POSITIVE_INFINITY
        : bounds.callerWaitAtMs - monotonicNowMs();
    if (callerRemainingMs <= 0) {
      errors.push({
        file: absolute,
        error: new RunDeadlineError("load", "caller", "caller deadline expired before spec import"),
      });
      break;
    }
    const boundMs = Math.min(bounds.timeoutMs, callerRemainingMs);
    if (boundMs <= 0) {
      errors.push({
        file: absolute,
        error: new SpecLoadTimeoutError(projectRelative(absolute), boundMs),
      });
      continue;
    }
    const callerBound = callerRemainingMs <= bounds.timeoutMs;
    setDeclaringFile(absolute);
    const importing = specModuleContext.run(
      { generation: loadGeneration, file: absolute },
      () => import(`${pathToFileURL(absolute).href}?run=${loadGeneration}`),
    );
    // The import cannot be cancelled. If the bound expires first, keep a
    // handler attached so a late rejection is never unhandled. A module
    // that resolves after its bound can still run `test()` calls — the
    // registry drops them because this module instance is sealed below.
    let timer: NodeJS.Timeout | undefined;
    let onAbort: () => void = () => {};
    const interrupted = new Promise<"aborted">((resolvePromise) => {
      onAbort = () => resolvePromise("aborted");
      if (bounds.signal?.aborted === true) {
        onAbort();
      } else {
        bounds.signal?.addEventListener("abort", onAbort, { once: true });
      }
    });
    const expired = new Promise<"expired">((resolvePromise) => {
      // setTimeout clamps delays past 2^31-1 to ~1ms; a configured bound
      // that large is already past any sane wait, so clamp explicitly.
      timer = setTimeout(() => resolvePromise("expired"), Math.min(boundMs, 0x7fffffff));
    });
    try {
      const outcome = await Promise.race([importing, interrupted, expired]);
      if (outcome === "aborted") {
        void importing.catch(() => {});
        break;
      }
      if (outcome === "expired") {
        void importing.catch(() => {});
        if (callerBound) {
          errors.push({ file: absolute, error: new RunDeadlineError("load", "caller") });
          break;
        }
        errors.push({
          file: absolute,
          error: new SpecLoadTimeoutError(projectRelative(absolute), boundMs),
        });
      }
    } catch (error) {
      errors.push({ file: absolute, error });
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      bounds.signal?.removeEventListener("abort", onAbort);
      // However the import ended — resolved, rejected, expired, aborted —
      // this module instance's registration window is closed. A detached
      // continuation calling test() later is dropped by the registry.
      sealSpecModule(absolute);
    }
  }
  return errors;
}

/** A spec that never registered a test still gets a result in the report. */
function specLoadResult({ file, error }: SpecLoadError, index: number): TestResult {
  const relative = projectRelative(file);
  const slug = relative
    .replace(/[^a-zA-Z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .toLowerCase();
  return {
    id: `${slug}#load-${index}`,
    title: relative,
    file: relative,
    status: error instanceof RunDeadlineError ? "timed-out" : "failed",
    durationMs: 0,
    artifacts: [],
    capabilities: [],
    failure: {
      name: error instanceof Error ? error.name : typeof error,
      message:
        `spec file failed to load: ${error instanceof Error ? error.message : String(error)}`,
      ...(error instanceof Error && error.stack !== undefined ? { stack: error.stack } : {}),
      lastOperations: [],
      phase: "load",
      ...(error instanceof RunDeadlineError
        ? { recovery: { delivery: "not-sent", state: "not-required", reentry: "blocked" } }
        : {}),
    },
  };
}

export async function run(options: RunOptions): Promise<RunSummary> {
  if (options.files.includes(fixedSpec)) return runManaged(options, runSuite);
  return runSuite(options);
}

/**
 * @internal Capabilities only an in-process caller that already verified
 * an external admission may pass — today just the managed fake's grant.
 * Not part of `RunOptions`: the public `run()` surface cannot declare its
 * way past route-ownership claims (issue #192).
 */
type RunInternals = {
  readonly pendingRecoveryDelegation?: typeof EXTERNAL_ADMISSION;
};

/** Internal declarations use the normal lifecycle without loading specs or
 * reading or clearing another suite's global registration state. */
export async function runSuite(
  options: RunOptions,
  fixed?: TestDeclaration,
  cleanupDeadline?: number,
  internals?: RunInternals,
): Promise<RunSummary> {
  if (options.deadline !== undefined) {
    validateRunDeadline(options.deadline);
  }
  // One fixed bound for every caller-facing wait in the run, resolved while
  // the caller budget is still whole (issue #189).
  const callerWaitAtMs =
    options.deadline === undefined
      ? undefined
      : resolveCallerWaitDeadlineMs(options.deadline, monotonicNowMs());
  const { registeredTests } = await import("./registry.js");
  const began = Date.now();

  const resultsDir = resolve(options.resultsDir ?? DEFAULT_RESULTS_DIR);
  const reportPath = join(resultsDir, "report.json");
  // One admission gate per run: a residual or unverifiable session closure
  // quarantines every later launch, not just the test that caused it.
  const routeGate = options.routeGate ?? RouteGate.bundled();
  // One id per run, echoed onto every test's evidence index so captures,
  // recordings, trace rows and render outputs join on a shared identity.
  const runId = randomUUID();
  // Pre-0.2 baselines lived inside the results directory. They are still read
  // as a fallback so an existing suite keeps working until its baselines are
  // re-recorded or moved; nothing is written there any more.
  const legacySnapshotsDir = join(resultsDir, "__snapshots__");
  const baselineRoot = resolve(options.baselineDir ?? DEFAULT_BASELINE_DIR);
  mkdirSync(resultsDir, { recursive: true });

  // A bad catalog is a setup error: fail before any test launches a session.
  const conformanceCatalog: CapabilityCatalogIndex | undefined =
    options.conformance?.catalogPath === undefined
      ? undefined
      : loadCapabilityCatalog(options.conformance.catalogPath);

  // A run owns the registry it executes. Without this, a second `run()` in
  // the same process would see the first run's registrations plus its own and
  // report duplicates.
  if (!fixed) clearRegistry();
  // A spec that fails to import is that file's failure, not the whole run's:
  // the remaining files still load and execute, and the report keeps the
  // load error next to the results it did produce.
  const loadErrors = fixed
    ? []
    : await loadSpecsIsolated(options.files, {
        signal: options.signal,
        timeoutMs: options.specLoadTimeoutMs ?? DEFAULT_SPEC_LOAD_TIMEOUT_MS,
        callerWaitAtMs,
      });
  const callerLoadExpired = loadErrors.some(({ error }) => error instanceof RunDeadlineError);

  const capabilityFilter = options.capabilityFilter;
  const declared = (fixed ? [fixed] : registeredTests()).filter(
    (candidate) =>
      (options.grep === undefined || candidate.title.includes(options.grep)) &&
      (capabilityFilter === undefined ||
        candidate.capabilities.some((id) => capabilityFilter.includes(id))),
  );

  // report.json is rewritten after every result, so a crash mid-run still
  // leaves the evidence collected so far. `partial` marks those snapshots;
  // the final write below drops it.
  const results: TestResult[] = [];
  // Stamped once the final report is on disk: deferred-recovery records read
  // it as the run's actual receipt time on the shared monotonic clock.
  const receiptMark: { atMs: number | undefined } = { atMs: undefined };
  // The suite circuit breaker (Issue #150) replaces the old blanket
  // hostUnknown block: an environment-damage result is assessed against the
  // decision table, and only a non-`continue` verdict stops later tests.
  // `continuationHalt` is the reason every later test is then blocked with;
  // `pendingRecoveryStart` times the recovery a `continue` verdict commits
  // — it ends when the next test's session launch settles.
  const breaker = createSuiteCircuitBreaker(options.circuitBreaker);
  let continuationHalt:
    | { readonly reason: string; readonly decision: ContinuationDecision }
    | undefined;
  let pendingRecoveryStart: number | undefined;
  const settlePendingRecovery = (): void => {
    if (pendingRecoveryStart !== undefined) {
      breaker.recordRecovery(Date.now() - pendingRecoveryStart);
      pendingRecoveryStart = undefined;
    }
  };
  const persistReport = (): void => {
    writeFileSync(
      reportPath,
      `${JSON.stringify(
        {
          schema: "ae-test.report/v1",
          results,
          durationMs: Date.now() - began,
          resultsDir,
          reportPath,
          partial: true,
          circuitBreaker: breaker.snapshot(),
          ...(declared.length === 0 ? { noTestsSelected: true } : {}),
        } satisfies RunSummary,
        null,
        2,
      )}\n`,
      "utf-8",
    );
  };
  for (const [index, loadError] of loadErrors.entries()) {
    const failed = specLoadResult(loadError, index);
    results.push(failed);
    persistReport();
    options.onResult?.(failed);
  }
  persistReport();
  for (const [index, declaration] of declared.entries()) {
    // A catalog can declare a capability unsupported on this OS/arch. When
    // every capability the test claims is incompatible here, running it
    // would only manufacture a failure (or worse, a pass) against an
    // environment the catalog says cannot work — report it blocked instead.
    const envBlock =
      conformanceCatalog === undefined || declaration.skip
        ? undefined
        : envBlockReason(declaration.capabilities, conformanceCatalog, {
            os: process.platform,
            arch: process.arch,
          });
    const deadlineExpired =
      callerLoadExpired ||
      (callerWaitAtMs !== undefined && results.length > 0 && monotonicNowMs() >= callerWaitAtMs);
    const blockReason =
      envBlock ??
      continuationHalt?.reason ??
      (deadlineExpired
        ? "the run deadline expired before this test started"
        : options.signal?.aborted === true && !declaration.skip
          ? "the run was interrupted before this test started"
          : undefined);
    if (blockReason !== undefined) {
      const blocked = blockedResult(
        declaration,
        blockReason,
        continuationHalt?.decision,
      );
      results.push(blocked);
      persistReport();
      options.onResult?.(blocked);
      continue;
    }
    const result = await runOne(declaration, {
      resultsDir,
      baselineRoot,
      legacySnapshotsDir,
      updateSnapshots: options.updateSnapshots ?? false,
      signal: options.signal,
      deadline: options.deadline,
      teardownTimeoutMs: options.teardownTimeoutMs,
      cleanupDeadline,
      drainTimeoutMs: options.drainTimeoutMs,
      timeoutMs: options.timeoutMs,
      ...(options.projectsDir === undefined ? {} : { projectsDir: options.projectsDir }),
      ...(options.transport === undefined ? {} : { transport: options.transport }),
      ...(options.hostScript === undefined ? {} : { hostScript: options.hostScript }),
      ...(options.installDir === undefined ? {} : { installDir: options.installDir }),
      ...(options.hostEnv === undefined
        ? {}
        : { hostEnv: options.hostEnv }),
      ...(options.authorization === undefined
        ? {}
        : { authorization: options.authorization }),
      onLaunchSettled: settlePendingRecovery,
      runId,
      routeGate,
      ...(internals?.pendingRecoveryDelegation === undefined
        ? {}
        : { pendingRecoveryDelegation: internals.pendingRecoveryDelegation }),
      callerWaitAtMs,
      receiptAtMs: () => receiptMark.atMs,
      ...(options.readback === undefined ? {} : { readback: options.readback }),
    });
    const damage = envDamageInput(result);
    let finalResult = result;
    if (damage !== null) {
      const remainingDeadlineMs = nextRunnableBudgetMs(declared, index, options);
      const decision = breaker.assessEnvDamage({
        ...damage,
        ...(remainingDeadlineMs === undefined ? {} : { remainingDeadlineMs }),
      });
      finalResult = { ...result, continuation: decision };
      if (decision.verdict === "continue") {
        // The verdict commits the suite to one recovery attempt; it is
        // timed until the next test's launch settles (onLaunchSettled).
        pendingRecoveryStart ??= Date.now();
      } else {
        settlePendingRecovery();
        continuationHalt = {
          reason: haltReason(result, decision),
          decision,
        };
      }
    } else if (result.status !== "skipped" && result.status !== "blocked") {
      // A pass, an ordinary assertion failure or a timeout is not
      // environment damage: the consecutive counter resets while the
      // suite-lifetime budgets stay consumed.
      breaker.noteCleanTestCompletion();
    }
    results.push(finalResult);
    persistReport();
    options.onResult?.(finalResult);
  }
  settlePendingRecovery();

  const baseSummary: RunSummary = {
    schema: "ae-test.report/v1",
    results,
    durationMs: Date.now() - began,
    resultsDir,
    reportPath,
    finishedAtMs: monotonicNowMs(),
    ...(options.deadline === undefined ? {} : { deadline: options.deadline }),
    circuitBreaker: breaker.snapshot(),
    // Filters that matched nothing must not read as a green run.
    ...(declared.length === 0 ? { noTestsSelected: true } : {}),
  };
  const conformance =
    options.conformance === undefined
      ? undefined
      : writeConformanceReport(baseSummary, options.conformance, conformanceCatalog);
  const summary: RunSummary = {
    ...baseSummary,
    ...(conformance === undefined
      ? {}
      : { conformancePath: conformance.path, conformanceOk: conformance.report.ok }),
  };
  if (cleanupDeadline !== undefined && (!process.connected || options.signal?.aborted ||
      Number(process.hrtime.bigint()) / 1e6 >= cleanupDeadline)) {
    throw new Error("Managed completion unverified; partial report retained");
  }
  const bytes = `${JSON.stringify(summary, null, 2)}\n`;
  if (cleanupDeadline === undefined) writeFileSync(reportPath, bytes, "utf-8");
  else writeFileSync(`${reportPath}.pending`, bytes, { flag: "wx" });
  // The typed result is receivable from this instant — deferred recovery
  // records quote it as `returnedAtMs` (issue #189), and the returned
  // summary carries the same stamp so callers can verify receipt against
  // their own deadline without observing scheduling delay.
  receiptMark.atMs = monotonicNowMs();
  return { ...summary, returnedAtMs: receiptMark.atMs };
}

/** A test kept out of the run, with the reason it was kept out. */
function blockedResult(
  declaration: TestDeclaration,
  reason: string,
  continuation?: ContinuationDecision,
): TestResult {
  return {
    id: declaration.id,
    title: declaration.title,
    file: declaration.file,
    status: "blocked",
    durationMs: 0,
    artifacts: [],
    blockedReason: reason,
    ...(continuation === undefined ? {} : { continuation }),
    capabilities: declaration.capabilities,
    ...(declaration.conformance === undefined ? {} : { conformance: declaration.conformance }),
  };
}

/**
 * The environment-damage signals a finished test can leave behind
 * (Issue #150). Only two are recognised, matching what the runner can
 * actually prove:
 *
 *   - teardown failed: the host's state is unaccounted for, so later tests
 *     cannot be proven to get a clean environment — `isolatable: false`,
 *     which the decision table maps to `abort`;
 *   - launch failed: no session ever started, so the next test's fresh
 *     launch IS the bounded recovery attempt — `continue`, unless the
 *     failure carries an ownership refusal proving the host is not this
 *     run's (`attributed: false` → `abort`).
 *
 * A body failure — assertion, timeout, host error — is not damage here:
 * teardown already proved the host clean enough to close, and the next
 * test gets a fresh session regardless. Widening detection is #151's
 * fault-injection work, not this ticket's.
 */
function envDamageInput(result: TestResult): EnvDamageInput | null {
  if (result.cleanup?.status === "failed") {
    return {
      fault: "unknown",
      facts: {
        attributed: true,
        isolatable: false,
        authorized: true,
        retryMeaningful: false,
        fixtureRestorable: false,
        needsHuman: false,
        evidenceComplete: true,
      },
    };
  }
  if (result.failure?.phase === "launch" && result.status !== "interrupted") {
    return {
      fault: "unknown",
      facts: {
        attributed: result.failure.ownership === undefined,
        isolatable: true,
        authorized: true,
        retryMeaningful: true,
        fixtureRestorable: true,
        needsHuman: false,
        evidenceComplete: true,
      },
    };
  }
  return null;
}

/**
 * The reason every later test is blocked with once the breaker halts the
 * suite. The legacy prefixes ("did not clean up", "could not start a
 * session") are kept so existing report consumers still match them; the
 * breaker verdict and detail follow as the structured explanation.
 */
function haltReason(result: TestResult, decision: ContinuationDecision): string {
  const base =
    result.cleanup?.status === "failed"
      ? `"${result.title}" did not clean up: ${result.cleanup.name}: ${result.cleanup.message}`
      : `"${result.title}" could not start a session: ${result.failure?.name ?? "unknown"}: ${result.failure?.message ?? ""}`;
  return `${base}; suite continuation ${decision.verdict} (${decision.reason}): ${decision.detail}`;
}

/**
 * The tightest residual deadline the continuation must fit into, proxied
 * by the next runnable test's effective body budget (its own timeoutMs,
 * else the run's, else the default). Skipped declarations are passed over;
 * a declaration the environment catalog will block anyway still counts —
 * the estimate only has to be conservative, and overestimating remaining
 * work is the unsafe direction this gate exists to avoid. Undefined when
 * no runnable test remains.
 */
function nextRunnableBudgetMs(
  declared: readonly TestDeclaration[],
  afterIndex: number,
  options: RunOptions,
): number | undefined {
  for (let i = afterIndex + 1; i < declared.length; i += 1) {
    const candidate = declared[i];
    if (candidate === undefined || candidate.skip) {
      continue;
    }
    return candidate.timeoutMs ?? options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }
  return undefined;
}

type OneTestOptions = {
  resultsDir: string;
  /** Root of the committed baseline tree; per-environment dirs live under it. */
  baselineRoot: string;
  /** Pre-0.2 baseline location, read-only fallback. */
  legacySnapshotsDir: string;
  projectsDir?: string;
  /** Run-level default budget; a test may override it. */
  timeoutMs?: number | undefined;
  /** Aborts the in-flight wait; the session is still torn down. */
  signal?: AbortSignal | undefined;
  /** Absolute caller/stop/recovery bounds inherited from the run. */
  deadline?: RunDeadline | undefined;
  /**
   * Absolute monotonic time caller-facing waits stop at — the caller
   * deadline minus this run's return headroom, resolved once in runSuite
   * (issue #189). Present exactly when `deadline` is.
   */
  callerWaitAtMs?: number | undefined;
  teardownTimeoutMs?: number | undefined;
  cleanupDeadline?: number | undefined;
  drainTimeoutMs?: number | undefined;
  transport?: HostTransport;
  hostScript?: string;
  installDir?: string;
  hostEnv?: Readonly<Record<string, string>>;
  authorization?: LaunchOptions["authorization"];
  updateSnapshots: boolean;
  /**
   * Internal hook (Issue #150): fired once when this test's session launch
   * concludes — success or failure — so the suite breaker can time the
   * recovery a previous `continue` verdict committed. Never called for
   * skipped tests, which never launch.
   */
  onLaunchSettled?: (() => void) | undefined;
  /**
   * Consumer identity echoed onto the session evidence index
   * (`ae.evidence.setConsumerRefs`, #157). Minted once per `run()`.
   */
  runId: string;
  /** Debug-route gate shared by every fixture in the run. */
  routeGate: RouteGate;
  /**
   * Cross-run route-ownership delegation, set only through `runSuite`'s
   * internal channel after an external admission verified (managed fake
   * grant). Absent for every public `run()` caller (issue #192).
   */
  pendingRecoveryDelegation?: typeof EXTERNAL_ADMISSION | undefined;
  /** Independent readback source (or per-session factory) for `context.readback`. */
  readback?: IndependentReadbackSource | ReadbackSourceFactory;
  /** Reads the run's actual receipt stamp; see `receiptMark` in runSuite. */
  receiptAtMs?: () => number | undefined;
};

async function runOne(
  declaration: TestDeclaration,
  options: OneTestOptions,
): Promise<TestResult> {
  const began = Date.now();
  const outputDir = join(options.resultsDir, declaration.id.replace(/[^a-zA-Z0-9._-]+/g, "-"));

  if (declaration.skip) {
    return {
      id: declaration.id,
      title: declaration.title,
      file: declaration.file,
      status: "skipped",
      durationMs: 0,
      artifacts: [],
      capabilities: declaration.capabilities,
      ...(declaration.conformance === undefined
        ? {}
        : { conformance: declaration.conformance }),
    };
  }

  const testInfo = {
    id: declaration.id,
    title: declaration.title,
    file: declaration.file,
    outputDir,
  };

  const fixtureOptions: DelegatedFixtureOptions = {
    resultsDir: outputDir,
    ...(options.projectsDir === undefined ? {} : { projectsDir: options.projectsDir }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.transport === undefined ? {} : { transport: options.transport }),
    ...(options.hostScript === undefined ? {} : { hostScript: options.hostScript }),
    ...(options.installDir === undefined ? {} : { installDir: options.installDir }),
    ...(options.hostEnv === undefined
      ? {}
      : { hostEnv: options.hostEnv }),
    ...(options.authorization === undefined
      ? {}
      : { authorization: options.authorization }),
    routeGate: options.routeGate,
    ...(options.pendingRecoveryDelegation === undefined
      ? {}
      : { pendingRecoveryDelegation: options.pendingRecoveryDelegation }),
  };
  const fixture = new TestFixture(testInfo, fixtureOptions);
  const testId = declaration.id.replace(/[^a-zA-Z0-9._-]+/g, "-");

  let session: AfterEffects | undefined;
  // The session the fixture actually holds. Equal to `session` on every path
  // except an interrupted launch, where `launchSession` awaited the launch to
  // settlement (so teardown can close it) but the handle never reached the
  // local — the fixture is the only place it exists.
  let observedSession: AfterEffects | undefined;
  // The test's evidence handle (#157): created with the context, used in
  // the finally to finalize any recording the body left open before
  // artifacts are collected.
  let evidenceContext: EvidenceContext | undefined;
  let status: TestStatus = "passed";
  let failure: TestFailure | undefined;
  let artifacts: Artifact[] = [];
  let cleanup: CleanupOutcome | undefined;
  let sessionFacts: SessionFacts | undefined;
  let collectionError: string | undefined;
  let snapshots: SnapshotStore | undefined;
  let launched = false;
  let launchAttempted = false;
  let failureError: unknown;
  let bodyStarted = false;
  let bodySettled = true;
  // Work the caller deadline cut short of settlement (issue #189). The
  // promises are handed to `trackDeferredRecovery`, which finishes them
  // under the same generation bounded by the run's recovery deadline.
  let deferredLaunch: Promise<AfterEffects> | undefined;
  let bodyPromise: Promise<unknown> | undefined;
  let deferredTeardown: Promise<CleanupOutcome | undefined> | undefined;
  let deferredRecoveryPending = false;
  // Per-phase wall times on the monotonic clock (issue #201): launch,
  // the bounded body wait, the post-timeout settle drain, and the
  // teardown wait — reported separately so a slow launch is never
  // conflated with slow processing or slow reclamation.
  const timing: {
    launchMs?: number;
    bodyMs?: number;
    bodySettledAtMs?: number;
    reclaimedAtMs?: number;
    drainMs?: number;
    teardownMs?: number;
  } = {};

  try {
    // An abort that landed between the scheduler's check and here must not
    // pay for a launch it will only tear down.
    if (options.signal?.aborted === true) {
      throw new RunInterruptedError("");
    }
    if (
      options.callerWaitAtMs !== undefined &&
      monotonicNowMs() >= options.callerWaitAtMs
    ) {
      throw new RunDeadlineError("launch", "caller");
    }
    launchAttempted = true;
    const launchBeganMs = monotonicNowMs();
    try {
      session = await launchSession(
        fixture,
        options.signal,
        options.deadline,
        options.callerWaitAtMs,
        (launching) => {
          deferredLaunch = launching;
        },
      );
    } finally {
      // Launch time is measured even when it fails: a slow refusal and a
      // fast one are different evidence (issue #201).
      timing.launchMs = monotonicNowMs() - launchBeganMs;
    }
    launched = true;
    options.onLaunchSettled?.();
    // The baseline directory is environment-scoped, and the environment is
    // only fully known once the session is up: the transport kind up front,
    // the host's own version from the launch probe.
    const envDir = join(
      options.baselineRoot,
      snapshotEnvKey(options.transport, session),
    );
    snapshots = new SnapshotStore({
      dir: envDir,
      legacyDir: options.legacySnapshotsDir,
      testId,
      update: options.updateSnapshots,
      artifactDir: outputDir,
    });
    // GUI captures get their own namespace under the same environment key
    // (`<envKey>/gui/`): a panel screenshot and an AE render are different
    // evidence channels and must never share a baseline file. Their diff
    // evidence lands under `gui/` too, so a same-named render and capture
    // cannot overwrite each other's diagnostics.
    const guiSnapshots = new SnapshotStore({
      dir: join(envDir, "gui"),
      testId,
      update: options.updateSnapshots,
      artifactDir: join(outputDir, "gui"),
    });
    const snapshotStore = snapshots;
    evidenceContext = new EvidenceContext(session);
    // Echo this test's consumer identity onto the evidence index. A host
    // without the evidence surface simply has no index to annotate —
    // absence is recorded by the index itself, never faked here.
    try {
      evidenceContext.setConsumerRefs({
        testId: declaration.id,
        runId: options.runId,
        suite: "ae-test",
      });
    } catch {
      // Unsupported host: no evidence index exists to carry the refs.
    }
    let captureSequence = 0;
    const recordCapture = (provenance: PanelCaptureProvenance) =>
      fixture.fixture.attach(
        `panel-captures/capture-${String(++captureSequence).padStart(3, "0")}.json`,
        `${JSON.stringify(provenance, null, 2)}\n`,
      );
    // The readback source is bound once per session: a factory closes over
    // the launched session so it can observe the host on its own channel.
    const readbackSource =
      typeof options.readback === "function"
        ? options.readback(session)
        : options.readback;
    const context: TestContext = {
      ae: guardSession(session, () => fixture.revoked),
      fixture: fixture.fixture,
      testInfo,
      expectFrame: (frame) => {
        if (fixture.revoked) {
          throw new TestContextRevokedError();
        }
        // The expectation is a context handle too: one obtained before
        // revocation must not keep writing baselines afterwards.
        return guardContext(expectFrame(frame, snapshotStore), () => fixture.revoked);
      },
      expectPanel: (panel) => {
        if (fixture.revoked) {
          throw new TestContextRevokedError();
        }
        return guardContext(
          new PanelExpectation(panel, {
            snapshots: guiSnapshots,
            recordCapture,
          }),
          () => fixture.revoked,
        );
      },
      expectInput: (input) => {
        if (fixture.revoked) {
          throw new TestContextRevokedError();
        }
        return guardContext(new InputExpectation(input), () => fixture.revoked);
      },
      evidence: guardContext(evidenceContext, () => fixture.revoked),
      expectWorkspace: (workspace) => {
        if (fixture.revoked) {
          throw new TestContextRevokedError();
        }
        return guardContext(new WorkspaceExpectation(workspace), () => fixture.revoked);
      },
      expectTimeline: (timeline) => {
        if (fixture.revoked) {
          throw new TestContextRevokedError();
        }
        return guardContext(new TimelineExpectation(timeline), () => fixture.revoked);
      },
      readback: guardContext(
        createReadbackContext({
          session,
          source: readbackSource,
          isRevoked: () => fixture.revoked,
          record: (record) => fixture.recordReadback(record),
        }),
        () => fixture.revoked,
      ),
      expect,
    };
    // A test's own budget wins; otherwise the run's; otherwise the default.
    // The budget covers the test body only: launch and teardown have their
    // own bounds (ae-a8n's transport timeouts, teardownTimeoutMs).
    const budgetMs = declaration.timeoutMs ?? options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    bodyStarted = true;
    bodySettled = false;
    const body = Promise.resolve()
      .then(() => declaration.fn(context))
      .then(
        (value) => {
          bodySettled = true;
          timing.bodySettledAtMs = monotonicNowMs();
          // Revoke at the earliest observable settle, not only in the
          // finally below: work the body already queued must not slip
          // through in the gap before the runner resumes.
          fixture.revoke();
          return value;
        },
        (error: unknown) => {
          bodySettled = true;
          timing.bodySettledAtMs = monotonicNowMs();
          fixture.revoke();
          throw error;
        },
      );
    bodyPromise = body;
    const bodyBeganMs = monotonicNowMs();
    try {
      await withBudget(
        body,
        budgetMs,
        declaration.title,
        options.signal,
        options.callerWaitAtMs,
      );
    } finally {
      timing.bodyMs = monotonicNowMs() - bodyBeganMs;
    }
  } catch (error) {
    failureError = error;
    // The caller deadline stops the wait, not the work: whatever is still in
    // flight is handed to the deferred-recovery tracker in the finally, so
    // this result can return inside the caller's own deadline (issue #189).
    const callerCut =
      error instanceof RunDeadlineError &&
      options.deadline !== undefined &&
      (deferredLaunch !== undefined || bodyStarted);
    // A failed launch is still a settled launch attempt: the recovery a
    // previous `continue` verdict committed has now been measured, win or
    // lose. Idempotent — a launch that already succeeded settled earlier.
    options.onLaunchSettled?.();
    // The runner has stopped attributing work to this test: whatever the
    // body still holds is revoked before the drain wait, so nothing new
    // leaves through its handles while settlement is observed.
    fixture.revoke();
    status =
      error instanceof TestTimeoutError || error instanceof RunDeadlineError
        ? "timed-out"
        : error instanceof RunInterruptedError
          ? "interrupted"
          : "failed";
    failure = {
      ...describeFailure(error, session ?? fixture.launchedSession()),
      phase: launched ? "body" : "launch",
    };
    // A body that outlived its budget keeps running — it cannot be
    // cancelled — so give it a bounded moment to settle before teardown
    // races its last operations, and record it when it does not. A caller
    // deadline gets no drain here: the tracker owns that wait so the result
    // still returns inside the caller's deadline.
    if (
      bodyStarted &&
      !bodySettled &&
      !callerCut &&
      (error instanceof TestTimeoutError ||
        error instanceof RunInterruptedError ||
        error instanceof RunDeadlineError)
    ) {
      const configuredDrainMs = options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
      const stopRemainingMs =
        options.deadline === undefined
          ? configuredDrainMs
          : Math.min(
              configuredDrainMs,
              Math.max(0, Math.floor(options.deadline.stopDeadlineMs - monotonicNowMs())),
              Math.max(0, Math.floor((options.callerWaitAtMs ?? 0) - monotonicNowMs())),
            );
      const deadline = Date.now() + stopRemainingMs;
      const drainBeganMs = monotonicNowMs();
      while (
        !bodySettled &&
        Date.now() < deadline &&
        (options.callerWaitAtMs === undefined ||
          monotonicNowMs() < options.callerWaitAtMs)
      ) {
        await delay(Math.min(50, Math.max(deadline - Date.now(), 1)));
      }
      timing.drainMs = monotonicNowMs() - drainBeganMs;
      if (!bodySettled) {
        failure = { ...failure, bodyStillRunning: true };
      }
    }
    if (callerCut && bodyStarted && !bodySettled && failure !== undefined) {
      failure = { ...failure, bodyStillRunning: true };
    }
  } finally {
    // Every exit path ends the test's context — a settled body, a timed-out
    // one, a failed launch — before artifacts are read and teardown begins.
    // Idempotent with the revoke in the catch above.
    fixture.revoke();
    // Read before teardown clears the fixture's session: on an interrupted
    // launch this is the only handle to the AE that did start.
    observedSession = session ?? fixture.launchedSession();
    // Finalize recordings the body left open BEFORE artifacts are read,
    // so their segments land in the index the collection below projects.
    // Best-effort and bounded per segment — a stop failure is evidence,
    // never a reason to skip collection or teardown.
    if (evidenceContext !== undefined) {
      try {
        await evidenceContext.stopActiveRecordings();
      } catch {
        // stopActiveRecordings reports per-segment errors itself; this
        // catch only covers an unexpected throw outside that contract.
      }
    }
    // Collection is best-effort evidence: a failure here must never skip
    // teardown, so it is captured and teardown runs regardless.
    try {
      artifacts = [
        ...fixture.collectArtifacts(observedSession),
        ...(snapshots?.artifacts ?? []),
      ];
      // Read before teardown: version, extension methods and the session's
      // own identity are facts about the session that was used, and they
      // disappear with it. Every read inside is guarded, so a fact nobody
      // can measure is recorded as absent rather than replacing the
      // test's own result.
      sessionFacts = fixture.sessionFacts(observedSession);
    } catch (error) {
      collectionError =
        error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    }
    const teardownBeganMs = monotonicNowMs();
    const teardownResult = await boundedTeardown(fixture, options);
    timing.teardownMs = monotonicNowMs() - teardownBeganMs;
    if (isDeferredTeardown(teardownResult)) {
      deferredTeardown = teardownResult.teardown;
    } else {
      cleanup = teardownResult;
    }
    // Whatever the caller deadline left in flight — an unresolved launch, an
    // unsettled body, a teardown still running — keeps moving under this
    // run's generation, bounded by the recovery deadline, while the typed
    // result returns now (issue #189).
    if (
      options.deadline !== undefined &&
      (deferredLaunch !== undefined ||
        deferredTeardown !== undefined ||
        (failureError instanceof RunDeadlineError && bodyStarted && !bodySettled))
    ) {
      const work: DeferredRecoveryWork = {
        testId: declaration.id,
        outputDir,
        fixture,
        deadline: options.deadline,
        launch: deferredLaunch,
        body: bodyStarted && !bodySettled ? bodyPromise : undefined,
        teardown: deferredTeardown,
        receiptAtMs: options.receiptAtMs ?? (() => undefined),
        pendingClaim: fixture.pendingRecoveryClaim,
      };
      void trackDeferredRecovery(work);
      deferredRecoveryPending = true;
    } else if (cleanup?.status === "ok") {
      // The run's need for recovery is determined: teardown verified the
      // session closed, so this generation's ownership claim is released.
      fixture.releasePendingRecovery();
      if (cleanup.quit) timing.reclaimedAtMs = monotonicNowMs();
    } else if (fixture.pendingRecoveryClaim !== undefined) {
      // A claim is still held only when launch resolved and something
      // after it failed without deferred recovery — teardown failed,
      // the host was refused, or the run ended mid-cleanup. The need
      // for recovery is determined but unmet: record the claim
      // unreconciled so it keeps refusing admission until an operator
      // verifies closure (issue #192). A rejected launch released its
      // own claim inside session() and never reaches here.
      fixture.settlePendingRecovery("unreconciled");
    }
  }

  // A body that passed does not make the test pass if the session could not
  // be torn down: the result has to cover everything the test did.
  if (status === "passed" && cleanup?.status === "failed") {
    status = "failed";
    failure = {
      name: "CleanupError",
      message: `the test body passed, but teardown failed: ${cleanup.name}: ${cleanup.message}`,
      lastOperations:
        observedSession === undefined
          ? []
          : observedSession.traceEvents.slice(-5).map((event) => `${event.op} (${event.status})`),
      phase: "cleanup",
    };
  }
  // Same rule when the caller deadline cut the teardown wait short: the
  // close is still running under the deferred tracker, so this result cannot
  // claim a verified quit. `recovery.json` carries the final outcome
  // (issue #189).
  if (status === "passed" && deferredTeardown !== undefined) {
    status = "failed";
    cleanup = {
      status: "failed",
      name: "TeardownDeferredError",
      message:
        "session teardown was still running at the caller deadline; recovery continued in the background",
    };
    failure = {
      name: "CleanupError",
      message:
        "the test body passed, but teardown had not finished by the caller deadline (see recovery.json)",
      lastOperations:
        observedSession === undefined
          ? []
          : observedSession.traceEvents.slice(-5).map((event) => `${event.op} (${event.status})`),
      phase: "cleanup",
    };
  }

  // Same rule for evidence collection: a test whose artifacts or session
  // facts could not be gathered did not produce a complete record, so it
  // is not a pass either.
  if (status === "passed" && collectionError !== undefined) {
    status = "failed";
    failure = {
      name: "ArtifactCollectionError",
      message: `the test body passed, but collecting its evidence failed: ${collectionError}`,
      lastOperations:
        observedSession === undefined
          ? []
          : observedSession.traceEvents.slice(-5).map((event) => `${event.op} (${event.status})`),
      phase: "cleanup",
    };
  }

  if (failure !== undefined && failureError !== undefined) {
    const recovery = describeRecovery(failureError, {
      cleanup,
      launchAttempted,
      launched,
      observedSession,
    });
    if (recovery !== undefined) {
      failure = { ...failure, recovery };
    }
  }
  // A result that returned inside the caller deadline while work was still
  // in flight cannot claim a settled recovery: mark it pending and let the
  // deferred tracker's `recovery.json` carry the final outcome (issue #189).
  if (deferredRecoveryPending && failure !== undefined) {
    const delivery =
      deferredLaunch !== undefined || (bodyStarted && !bodySettled)
        ? "unknown"
        : "confirmed";
    failure = {
      ...failure,
      recovery: { delivery, state: "unrecovered", reentry: "blocked", pending: true },
    };
  }

  return {
    id: declaration.id,
    title: declaration.title,
    file: declaration.file,
    status,
    durationMs: Date.now() - began,
    ...(Object.keys(timing).length === 0 ? {} : { timing: { ...timing } }),
    ...(failure === undefined ? {} : { failure }),
    ...(cleanup === undefined ? {} : { cleanup }),
    ...(sessionFacts === undefined ? {} : { session: sessionFacts }),
    artifacts,
    capabilities: declaration.capabilities,
    ...(declaration.conformance === undefined
      ? {}
      : { conformance: declaration.conformance }),
    ...(fixture.readbackVerdicts().length === 0
      ? {}
      : { readbacks: fixture.readbackVerdicts() }),
  };
}

/**
 * Waits for the session launch, unless the run is interrupted first.
 *
 * A launch cannot be cancelled either, so an abort or caller deadline does
 * not drop it: with an explicit `RunDeadline` the launch is awaited only
 * until the recovery deadline — ae-a8n's own transport timeouts may be much
 * longer — because a session that arrives after the runner stopped looking
 * would be an After Effects nobody owns or closes. A launch still pending at
 * the recovery deadline is reported unresolved instead of silently dropped.
 */
async function launchSession(
  fixture: TestFixture,
  signal: AbortSignal | undefined,
  deadline: RunDeadline | undefined,
  callerWaitAtMs: number | undefined,
  deferRecovery?: (launching: Promise<AfterEffects>) => void,
): Promise<AfterEffects> {
  if (
    callerWaitAtMs !== undefined &&
    monotonicNowMs() >= callerWaitAtMs
  ) {
    throw new RunDeadlineError("launch", "caller");
  }
  const launching = fixture.session();
  if (signal === undefined && deadline === undefined) {
    return launching;
  }
  let onAbort: () => void = () => {};
  let deadlineTimer: NodeJS.Timeout | undefined;
  const interrupted = new Promise<never>((_, rejectPromise) => {
    onAbort = () => rejectPromise(new RunInterruptedError("launch"));
    if (signal?.aborted === true) {
      onAbort();
    } else {
      signal?.addEventListener("abort", onAbort, { once: true });
    }
    if (callerWaitAtMs !== undefined) {
      const callerRemainingMs = callerWaitAtMs - monotonicNowMs();
      if (callerRemainingMs <= 0) {
        rejectPromise(new RunDeadlineError("launch", "caller"));
        return;
      }
      deadlineTimer = setTimeout(() => {
        rejectPromise(new RunDeadlineError("launch", "caller"));
      }, callerRemainingMs);
    }
  });
  try {
    return await Promise.race([launching, interrupted]);
  } catch (error) {
    if (!(error instanceof RunInterruptedError || error instanceof RunDeadlineError)) {
      throw error;
    }
    if (deadline === undefined) {
      // Without an explicit recovery bound the only safe wait is settlement:
      // dropping the launch here would orphan whatever it starts.
      await launching;
      throw error;
    }
    if (deferRecovery !== undefined) {
      // The caller stopped waiting at its own deadline; the run generation
      // keeps ownership and finishes settlement + teardown in the
      // background, bounded by the recovery deadline (issue #189). The
      // launch is never re-sent and the returned result stays unrecovered.
      deferRecovery(launching);
      throw error;
    }
    // Without a recovery tracker the only safe wait is settlement inside
    // the recovery budget: dropping the launch here would orphan whatever
    // it starts.
    const recoveryRemainingMs = deadline.recoveryDeadlineMs - monotonicNowMs();
    if (recoveryRemainingMs <= 0) {
      throw new RunDeadlineError(
        "launch",
        "recovery",
        "session launch did not settle within the recovery deadline; ownership is unverified",
      );
    }
    const settled = launching.then(
      (value) => ({ state: "resolved" as const, value }),
      (launchError: unknown) => ({ state: "rejected" as const, error: launchError }),
    );
    let recoveryTimer: NodeJS.Timeout | undefined;
    const expired = new Promise<{ state: "pending" }>((resolvePromise) => {
      recoveryTimer = setTimeout(
        () => resolvePromise({ state: "pending" }),
        recoveryRemainingMs,
      );
    });
    try {
      const outcome = await Promise.race([settled, expired]);
      if (outcome.state === "rejected") {
        throw outcome.error;
      }
      if (outcome.state === "pending") {
        throw new RunDeadlineError(
          "launch",
          "recovery",
          "session launch did not settle within the recovery deadline; ownership is unverified",
        );
      }
      throw error;
    } finally {
      if (recoveryTimer !== undefined) {
        clearTimeout(recoveryTimer);
      }
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (deadlineTimer !== undefined) {
      clearTimeout(deadlineTimer);
    }
  }
}

/**
 * Races the test body against its budget and the run's abort signal.
 *
 * Neither the body nor a launch can be cancelled — After Effects does not
 * take one — so losing the race only stops the runner *waiting*. What
 * happens next is the caller's job: a bounded drain, then teardown.
 */
function withBudget<T>(
  promise: Promise<T>,
  timeoutMs: number,
  title: string,
  signal: AbortSignal | undefined,
  callerWaitAtMs: number | undefined,
): Promise<T> {
  return new Promise<T>((resolvePromise, rejectPromise) => {
    let callerTimer: NodeJS.Timeout | undefined;
    const onAbort = (): void => {
      cleanup();
      rejectPromise(new RunInterruptedError("body"));
    };
    const timer = setTimeout(() => {
      cleanup();
      rejectPromise(new TestTimeoutError(title, timeoutMs));
    }, timeoutMs);
    const cleanup = (): void => {
      clearTimeout(timer);
      if (callerTimer !== undefined) {
        clearTimeout(callerTimer);
      }
      signal?.removeEventListener("abort", onAbort);
    };
    if (callerWaitAtMs !== undefined) {
      const callerRemainingMs = callerWaitAtMs - monotonicNowMs();
      if (callerRemainingMs <= 0) {
        cleanup();
        rejectPromise(new RunDeadlineError("body", "caller"));
        return;
      }
      callerTimer = setTimeout(() => {
        cleanup();
        rejectPromise(new RunDeadlineError("body", "caller"));
      }, callerRemainingMs);
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted === true) {
      onAbort();
      return;
    }
    promise.then(
      (value) => {
        cleanup();
        resolvePromise(value);
      },
      (error: unknown) => {
        cleanup();
        // A test body can reject with anything; normalise so the runner's
        // failure description has a consistent shape.
        rejectPromise(
          error instanceof Error ? error : new Error(`test rejected with ${String(error)}`),
        );
      },
    );
  });
}

/**
 * A teardown whose wait the caller deadline cut short. The close itself is
 * already running on the fixture; the deferred-recovery tracker awaits this
 * exact promise — teardown is never restarted (issue #189).
 */
type DeferredTeardown = {
  readonly deferred: true;
  readonly teardown: Promise<CleanupOutcome | undefined>;
};

function isDeferredTeardown(
  value: CleanupOutcome | undefined | DeferredTeardown,
): value is DeferredTeardown {
  return typeof value === "object" && value !== null && "deferred" in value;
}

/**
 * Closes the session within a budget. A close that never answers is
 * reported as a failed cleanup — the run must not stall forever waiting
 * for it, and the report must not claim a quit that was not observed.
 * The underlying close is left running; it may still succeed later. When
 * the caller's own deadline expires first, the wait is handed to the
 * deferred-recovery tracker instead of being awaited here (issue #189).
 */
async function boundedTeardown(
  fixture: TestFixture,
  options: OneTestOptions,
): Promise<CleanupOutcome | undefined | DeferredTeardown> {
  const absoluteDeadline = [
    options.cleanupDeadline,
    options.deadline?.recoveryDeadlineMs,
  ].reduce<number | undefined>(
    (earliest, candidate) =>
      candidate === undefined
        ? earliest
        : earliest === undefined
          ? candidate
          : Math.min(earliest, candidate),
    undefined,
  );
  const remaining = () =>
    absoluteDeadline === undefined ? Infinity : absoluteDeadline - monotonicNowMs();
  const exhausted = {
    status: "failed",
    name: "TeardownTimeoutError",
    message: "Recovery deadline exceeded",
  } as const;
  const teardownMs = Math.min(
    Math.floor(remaining()),
    options.teardownTimeoutMs ??
      Math.max(
        (options.timeoutMs ?? DEFAULT_TIMEOUT_MS) + TEARDOWN_MARGIN_MS,
        MIN_TEARDOWN_TIMEOUT_MS,
      ),
  );
  if (teardownMs <= 0 && absoluteDeadline !== undefined) {
    return exhausted;
  }
  // teardown() snapshots the fixture's session synchronously, so this read
  // predicts whether the close has real work: with no session it resolves
  // `undefined` within microtasks and there is nothing to defer.
  const hadSession = fixture.launchedSession() !== undefined;
  const teardown = fixture.teardown(teardownMs);
  let timer: NodeJS.Timeout | undefined;
  let callerTimer: NodeJS.Timeout | undefined;
  const callerWaitMs = options.callerWaitAtMs;
  const expired = new Promise<CleanupOutcome>((resolvePromise) => {
    timer = setTimeout(
      () =>
        resolvePromise({
          status: "failed",
          name: "TeardownTimeoutError",
          message: `session teardown did not complete within ${teardownMs}ms`,
        }),
      teardownMs,
    );
  });
  // The caller's own deadline is a third bound, tighter than the recovery
  // one: when it expires the wait moves to the deferred tracker while this
  // same close keeps running (issue #189).
  const callerExpired =
    callerWaitMs === undefined || !hadSession
      ? undefined
      : new Promise<DeferredTeardown>((resolvePromise) => {
          const left = callerWaitMs - monotonicNowMs();
          if (left <= 0) {
            resolvePromise({ deferred: true, teardown });
            return;
          }
          callerTimer = setTimeout(
            () => resolvePromise({ deferred: true, teardown }),
            left,
          );
        });
  try {
    const result = await Promise.race(
      callerExpired === undefined ? [teardown, expired] : [teardown, expired, callerExpired],
    );
    if (isDeferredTeardown(result)) {
      return result;
    }
    return remaining() <= 0 ? exhausted : result;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    if (callerTimer !== undefined) {
      clearTimeout(callerTimer);
    }
    // teardown() resolves to an outcome and never rejects, but if the
    // race already lost, keep a handler attached so a late rejection can
    // never surface as unhandled.
    void teardown.catch(() => {});
  }
}

function describeRecovery(
  error: unknown,
  facts: {
    readonly cleanup: CleanupOutcome | undefined;
    readonly launchAttempted: boolean;
    readonly launched: boolean;
    readonly observedSession: AfterEffects | undefined;
  },
): FailureRecovery | undefined {
  if (error instanceof RouteAdmissionError && !facts.launched) {
    return { delivery: "not-sent", state: "not-required", reentry: "blocked" };
  }
  if (!(error instanceof RunDeadlineError || error instanceof RunInterruptedError)) {
    return undefined;
  }
  const phase = facts.launched ? "body" : "launch";
  if (phase === "launch" && !facts.launchAttempted) {
    return { delivery: "not-sent", state: "not-required", reentry: "blocked" };
  }
  const unrecovered = facts.cleanup?.status === "failed";
  const delivery =
    phase === "body"
      ? "unknown"
      : facts.observedSession !== undefined
        ? "confirmed"
        : "unknown";
  return {
    delivery,
    state: unrecovered ? "unrecovered" : "recovered",
    reentry: "blocked",
  };
}

function describeFailure(error: unknown, session: AfterEffects | undefined): TestFailure {
  const name = error instanceof Error ? error.name : typeof error;
  const message = error instanceof Error ? error.message : String(error);

  // The last few operations from the ae-a8n trace: enough to say where the
  // run stopped without dumping the whole history into the report.
  const lastOperations =
    session === undefined
      ? []
      : session.traceEvents.slice(-5).map((event) => `${event.op} (${event.status})`);

  const stack = error instanceof Error ? error.stack : undefined;
  // The refusal's own kind is structured data, not only text: a report reader
  // has to tell "someone's AE was already running" from "nobody can say whose
  // AE this is" without parsing an English sentence.
  const ownership =
    error instanceof HostNotOwnedError
      ? {
          kind: error.kind,
          evidence: error.evidence,
          ...(error.quit === undefined ? {} : { quit: error.quit }),
          ...(error.quitReason === undefined ? {} : { quitReason: error.quitReason }),
          ...(error.closeError === undefined ? {} : { closeError: error.closeError }),
        }
      : undefined;
  // An admission refusal is structured like the ownership refusal: the
  // report reader must tell "the route was never qualified" apart from a
  // test that ran and failed.
  const admission =
    error instanceof RouteAdmissionError
      ? { route: error.routeId, reason: error.reason }
      : undefined;
  return {
    name,
    message,
    ...(stack === undefined ? {} : { stack }),
    ...(ownership === undefined ? {} : { ownership }),
    ...(admission === undefined ? {} : { admission }),
    lastOperations,
  };
}

export function countByStatus(results: readonly TestResult[]): Record<TestStatus, number> {
  const counts: Record<TestStatus, number> = {
    passed: 0,
    failed: 0,
    "timed-out": 0,
    interrupted: 0,
    skipped: 0,
    blocked: 0,
  };
  for (const result of results) {
    counts[result.status] += 1;
  }
  return counts;
}

/** Anything that is not a pass or a deliberate skip makes the run red. */
export function hasFailures(results: readonly TestResult[]): boolean {
  return results.some(
    (result) =>
      result.status === "failed" ||
      result.status === "timed-out" ||
      result.status === "interrupted" ||
      result.status === "blocked",
  );
}
