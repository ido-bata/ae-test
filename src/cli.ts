#!/usr/bin/env node
/**
 * `ae-test` — run a suite.
 *
 * Exit code is the contract: 0 when everything passed or was skipped, 1 when
 * anything failed or timed out, 2 on a setup problem (no test files, a bad
 * flag). CI depends on that distinction — 1 means "your tests are red", 2 means
 * "the run never happened" and retrying will not help.
 */

import { Worker } from "node:worker_threads";

import { statSync } from "node:fs";
import { resolve } from "node:path";

import type { FakeAfterEffectsTransport } from "@ido-bata/ae-a8n/testing";
import type { HostTransport, LaunchOptions } from "@ido-bata/ae-a8n";

import {
  CONFIG_FILE_NAME,
  ConfigError,
  DEFAULT_SPEC_PATTERNS,
  discoverSpecs,
  findConfigFile,
  loadConfigFile,
  type AeTestConfig,
} from "./config.js";
import { exitCodeFor, formatRun } from "./reporting/report.js";
import { monotonicNowMs, run, type RunDeadline, type RunOptions } from "./runner.js";
import type { ReadbackSourceFactory } from "./types.js";

const USAGE = `ae-test [files...|--spec <glob>...] [options]

With no files and no --spec, specs are discovered with
${DEFAULT_SPEC_PATTERNS.map((pattern) => `"${pattern}"`).join(", ")} under the
project root — the config file's directory when ${CONFIG_FILE_NAME} is used.

Options:
  --config <file>        Project config (default: ./${CONFIG_FILE_NAME})
  --spec <glob>          Select spec files by glob, repeatable; relative to
                         the working directory. Exclusive with file arguments
  --real-host            Run against a real After Effects even when the
                         config says "fake"
  --results-dir <dir>     Where artifacts, traces, and the report go
                          (default: .ae-test-results)
  --baseline-dir <dir>    Where snapshot baselines live, meant to be
                          committed (default: ./__snapshots__, grouped per
                          environment). Read-only unless --update-snapshots
  --projects-dir <dir>    Where .aep fixtures live (default: fixtures)
  --timeout <ms>          Per-test body budget (default: 60000); launch
                          and teardown have their own bounds
  --spec-load-timeout <ms>  Bound on importing each spec file
                          (default: 30000); a file that exceeds it is a
                          load failure, not a hung run
  --deadline-caller <ms>  Whole-run caller wait budget, measured from just
                          before the run starts (with --deadline-stop and
                          --deadline-recovery; all three or none)
  --deadline-stop <ms>    Latest time an interrupted or timed-out body may
                          still settle
  --deadline-recovery <ms>  Latest time launch settlement, teardown, and
                          reporting may take; must satisfy
                          caller <= stop <= recovery
  --grep <substring>      Only run tests whose title contains this
  --capability <id>       Only run tests declaring this capability ID
                          (repeatable)
  --update-snapshots      Record snapshot baselines instead of comparing
  --host-script <file>    Host script built by "ae-a8n extension build", so a
                          project's own static host methods can be called
  --install-dir <dir>     Explicit After Effects installation directory;
                          overrides config "installDir"; also pins the
                          in-AE receiver route's process census (#211)
  --authorization <json>  Session authorization grant as a JSON object, e.g.
                          '{"extensionMethods":true}'; required for
                          privileged operations on attached routes such as
                          --transport in-ae-receiver; overrides config
                          "authorization"
  --fake-host             Run against the in-repo fake After Effects host
                          instead of a real installation
  --transport <kind>      Host transport selection; "in-ae-receiver" binds
                          to a running After Effects through ae-a8n's
                          product-bundled receiver plug-in (requires an
                          ae-a8n build that exports InAeReceiverTransport)
  --receiver-channel-dir <dir>   Receiver channel root for
                          --transport in-ae-receiver
  --receiver-instance <id>       Pin the session to one receiver instance
  --receiver-ae-version <ver>    Pin the session to one AE version
  --receiver-plugin-artifact <file>  A8NReceiver.artifact.json manifest the
                          answering plug-in must attest to
  --receiver-owned-instance  Run the owned route: ae-a8n spawns and owns a
                          dedicated After Effects for the session (Job
                          Object on Windows, a separate instance on macOS)
                          instead of attaching to a running one. Requires
                          an ae-a8n build new enough to declare
                          ownershipMode(); there is no attached fallback
  --conformance           Write conformance.json evidence beside report.json
  --capability-catalog <path>  ae-devtools catalog.json to validate capability IDs
  --source-sha <sha>      Git SHA of the code under test for the evidence record
  --run-id <id>           Conformance run id (default: generated)
  --conformance-out <path>  Write conformance evidence here instead
  --plugin-binary <path>  Plugin binary under test; hashed into the evidence
                          (repeatable)
  --sdk-binary <path>     SDK build artifact under test; hashed into the
                          evidence (repeatable)
  -h, --help              Show this message
`;

type CliOptions = {
  config?: string;
  specs?: string[];
  realHost?: boolean;
  resultsDir?: string;
  baselineDir?: string;
  projectsDir?: string;
  timeoutMs?: number;
  specLoadTimeoutMs?: number;
  deadlineCallerMs?: number;
  deadlineStopMs?: number;
  deadlineRecoveryMs?: number;
  grep?: string;
  capabilities?: string[];
  updateSnapshots?: boolean;
  hostScript?: string;
  installDir?: string;
  authorization?: LaunchOptions["authorization"];
  fakeHost?: boolean;
  transport?: string;
  receiverChannelDir?: string;
  receiverInstance?: string;
  receiverAeVersion?: string;
  receiverPluginArtifact?: string;
  receiverOwnedInstance?: boolean;
  conformance?: boolean;
  capabilityCatalog?: string;
  sourceSha?: string;
  runId?: string;
  conformanceOut?: string;
  pluginBinaries?: string[];
  sdkBinaries?: string[];
};

type Parsed = {
  files: string[];
  options: CliOptions;
  error?: string;
};

function parse(argv: readonly string[]): Parsed {
  const files: string[] = [];
  const options: Parsed["options"] = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    const next = (): string | undefined => {
      i += 1;
      return argv[i];
    };

    switch (arg) {
      case "-h":
      case "--help":
        return { files: [], options, error: "help" };
      case "--config": {
        const value = next();
        if (value === undefined) return { files, options, error: "--config needs a value" };
        options.config = value;
        break;
      }
      case "--spec": {
        const value = next();
        if (value === undefined) return { files, options, error: "--spec needs a value" };
        (options.specs ??= []).push(value);
        break;
      }
      case "--real-host":
        options.realHost = true;
        break;
      case "--fake-host":
        options.fakeHost = true;
        break;
      case "--transport": {
        const value = next();
        if (value === undefined) return { files, options, error: "--transport needs a value" };
        options.transport = value;
        break;
      }
      case "--receiver-channel-dir": {
        const value = next();
        if (value === undefined) {
          return { files, options, error: "--receiver-channel-dir needs a value" };
        }
        options.receiverChannelDir = value;
        break;
      }
      case "--receiver-instance": {
        const value = next();
        if (value === undefined) {
          return { files, options, error: "--receiver-instance needs a value" };
        }
        options.receiverInstance = value;
        break;
      }
      case "--receiver-ae-version": {
        const value = next();
        if (value === undefined) {
          return { files, options, error: "--receiver-ae-version needs a value" };
        }
        options.receiverAeVersion = value;
        break;
      }
      case "--receiver-plugin-artifact": {
        const value = next();
        if (value === undefined) {
          return { files, options, error: "--receiver-plugin-artifact needs a value" };
        }
        options.receiverPluginArtifact = value;
        break;
      }
      case "--receiver-owned-instance":
        options.receiverOwnedInstance = true;
        break;
      case "--update-snapshots":
        options.updateSnapshots = true;
        break;
      case "--results-dir": {
        const value = next();
        if (value === undefined) return { files, options, error: "--results-dir needs a value" };
        options.resultsDir = value;
        break;
      }
      case "--baseline-dir": {
        const value = next();
        if (value === undefined) return { files, options, error: "--baseline-dir needs a value" };
        options.baselineDir = value;
        break;
      }
      case "--projects-dir": {
        const value = next();
        if (value === undefined) return { files, options, error: "--projects-dir needs a value" };
        options.projectsDir = value;
        break;
      }
      case "--timeout": {
        const value = next();
        const parsed = Number(value);
        if (value === undefined || !Number.isFinite(parsed) || parsed <= 0) {
          return { files, options, error: "--timeout needs a positive number" };
        }
        options.timeoutMs = parsed;
        break;
      }
      case "--spec-load-timeout": {
        const value = next();
        const parsed = Number(value);
        if (value === undefined || !Number.isFinite(parsed) || parsed <= 0) {
          return { files, options, error: "--spec-load-timeout needs a positive number" };
        }
        options.specLoadTimeoutMs = parsed;
        break;
      }
      case "--deadline-caller":
      case "--deadline-stop":
      case "--deadline-recovery": {
        const value = next();
        const parsed = Number(value);
        if (value === undefined || !Number.isFinite(parsed) || parsed <= 0) {
          return { files, options, error: `${arg} needs a positive number` };
        }
        if (arg === "--deadline-caller") {
          options.deadlineCallerMs = parsed;
        } else if (arg === "--deadline-stop") {
          options.deadlineStopMs = parsed;
        } else {
          options.deadlineRecoveryMs = parsed;
        }
        break;
      }
      case "--grep": {
        const value = next();
        if (value === undefined) return { files, options, error: "--grep needs a value" };
        options.grep = value;
        break;
      }
      case "--capability": {
        const value = next();
        if (value === undefined) return { files, options, error: "--capability needs a value" };
        (options.capabilities ??= []).push(value);
        break;
      }
      case "--host-script": {
        const value = next();
        if (value === undefined) return { files, options, error: "--host-script needs a value" };
        options.hostScript = value;
        break;
      }
      case "--install-dir": {
        const value = next();
        if (value === undefined || value.length === 0 || value.startsWith("-")) {
          return { files, options, error: "--install-dir needs a path value" };
        }
        options.installDir = value;
        break;
      }
      case "--authorization": {
        const value = next();
        if (value === undefined) {
          return { files, options, error: "--authorization needs a JSON object value" };
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(value);
        } catch {
          return { files, options, error: "--authorization must be a JSON object" };
        }
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          return { files, options, error: "--authorization must be a JSON object" };
        }
        options.authorization = parsed;
        break;
      }
      case "--conformance":
        options.conformance = true;
        break;
      case "--capability-catalog": {
        const value = next();
        if (value === undefined) return { files, options, error: "--capability-catalog needs a value" };
        options.capabilityCatalog = value;
        break;
      }
      case "--source-sha": {
        const value = next();
        if (value === undefined) return { files, options, error: "--source-sha needs a value" };
        options.sourceSha = value;
        break;
      }
      case "--run-id": {
        const value = next();
        if (value === undefined) return { files, options, error: "--run-id needs a value" };
        options.runId = value;
        break;
      }
      case "--conformance-out": {
        const value = next();
        if (value === undefined) return { files, options, error: "--conformance-out needs a value" };
        options.conformanceOut = value;
        break;
      }
      case "--plugin-binary": {
        const value = next();
        if (value === undefined) return { files, options, error: "--plugin-binary needs a value" };
        (options.pluginBinaries ??= []).push(value);
        break;
      }
      case "--sdk-binary": {
        const value = next();
        if (value === undefined) return { files, options, error: "--sdk-binary needs a value" };
        (options.sdkBinaries ??= []).push(value);
        break;
      }
      default:
        if (arg.startsWith("-")) {
          return { files, options, error: `unknown option: ${arg}` };
        }
        files.push(arg);
    }
  }
  return { files, options };
}

async function main(): Promise<number> {
  const { files, options, error } = parse(process.argv.slice(2));

  if (error === "help") {
    process.stdout.write(USAGE);
    return 0;
  }
  if (error !== undefined) {
    process.stderr.write(`${error}\n\n${USAGE}`);
    return 2;
  }
  if (options.fakeHost === true && options.realHost === true) {
    process.stderr.write("--fake-host and --real-host are mutually exclusive\n");
    return 2;
  }
  if (options.transport !== undefined && (options.fakeHost === true || options.realHost === true)) {
    process.stderr.write("--transport is mutually exclusive with --fake-host and --real-host\n");
    return 2;
  }
  if (options.transport !== undefined && options.transport !== "in-ae-receiver") {
    process.stderr.write(`unknown --transport "${options.transport}"; supported: in-ae-receiver\n`);
    return 2;
  }
  const receiverOnlyFlags =
    options.receiverChannelDir !== undefined ||
    options.receiverInstance !== undefined ||
    options.receiverAeVersion !== undefined ||
    options.receiverPluginArtifact !== undefined ||
    options.receiverOwnedInstance === true;
  if (receiverOnlyFlags && options.transport !== "in-ae-receiver") {
    process.stderr.write("--receiver-* options require --transport in-ae-receiver\n");
    return 2;
  }
  if (files.length > 0 && options.specs !== undefined) {
    process.stderr.write("file arguments and --spec are mutually exclusive\n");
    return 2;
  }

  // Project config: explicit --config, else ./ae-test.config.json. A config
  // that cannot be read or validated is a setup error, like a bad flag.
  let config: AeTestConfig = {};
  let configDir = process.cwd();
  try {
    const configPath =
      options.config !== undefined ? resolve(options.config) : findConfigFile();
    if (configPath !== undefined) {
      const loaded = loadConfigFile(configPath);
      config = loaded.config;
      configDir = loaded.dir;
    }
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`${error.message}\n`);
      return 2;
    }
    throw error;
  }

  // A config "receiver" section selects receiver transport options; like
  // the CLI flags it is meaningless — and therefore refused — without an
  // explicit --transport in-ae-receiver (ae-test #207).
  if (config.receiver !== undefined && options.transport !== "in-ae-receiver") {
    process.stderr.write('config "receiver" requires --transport in-ae-receiver\n');
    return 2;
  }

  // Spec selection, most explicit first: positional files, then --spec
  // globs, then config.specs, then the default discovery patterns.
  let specFiles: string[];
  let searched: string;
  if (files.length > 0) {
    specFiles = files;
    searched = "the given files";
  } else if (options.specs !== undefined) {
    specFiles = discoverSpecs(options.specs, process.cwd());
    searched = options.specs.map((pattern) => `"${pattern}"`).join(", ");
  } else {
    const patterns = config.specs ?? DEFAULT_SPEC_PATTERNS;
    specFiles = discoverSpecs(patterns, configDir);
    searched = patterns.map((pattern) => `"${pattern}"`).join(", ");
  }

  if (files.length > 0) {
    const missing = files.filter((file) => {
      try {
        return !statSync(resolve(file)).isFile();
      } catch {
        return true;
      }
    });
    if (missing.length > 0) {
      process.stderr.write(`test file not found: ${missing.join(", ")}\n`);
      return 2;
    }
  } else if (specFiles.length === 0) {
    process.stderr.write(
      `no test files found (${searched} under ${configDir === process.cwd() ? "the working directory" : configDir})\n`,
    );
    return 2;
  }

  // TypeScript specs need a Node that strips types itself (Node 22.18+ /
  // 24+). Without it the import fails deep inside the runner with a
  // module-resolution error that does not name the real problem.
  const typeStripping = (process.features as { typescript?: unknown }).typescript;
  const tsSpecs = specFiles.filter((file) => /\.[cm]?tsx?$/.test(file));
  if (tsSpecs.length > 0 && typeof typeStripping !== "string") {
    process.stderr.write(
      `${tsSpecs.length} TypeScript spec file(s) selected, but this Node (${process.version}) ` +
        `cannot strip types. Use Node 22.18+ or 24+, rename the specs to .mjs/.js, ` +
        `or compile them first.\n`,
    );
    return 2;
  }
  if (
    options.conformance !== true &&
    (options.capabilityCatalog !== undefined ||
      options.sourceSha !== undefined ||
      options.runId !== undefined ||
      options.conformanceOut !== undefined ||
      options.pluginBinaries !== undefined ||
      options.sdkBinaries !== undefined)
  ) {
    process.stderr.write("conformance options require --conformance\n\n" + USAGE);
    return 2;
  }

  // The three deadline budgets travel as one contract: all or none, and in
  // the same caller <= stop <= recovery order RunDeadline requires. They are
  // relative to the run's start because an absolute monotonic timestamp means
  // nothing to a caller in another process.
  const callerBudgetMs = options.deadlineCallerMs;
  const stopBudgetMs = options.deadlineStopMs;
  const recoveryBudgetMs = options.deadlineRecoveryMs;
  const deadlineGiven = [callerBudgetMs, stopBudgetMs, recoveryBudgetMs].filter(
    (value) => value !== undefined,
  ).length;
  if (deadlineGiven > 0 && deadlineGiven < 3) {
    process.stderr.write(
      "--deadline-caller, --deadline-stop and --deadline-recovery must be given together\n",
    );
    return 2;
  }
  const deadlineComplete =
    callerBudgetMs !== undefined &&
    stopBudgetMs !== undefined &&
    recoveryBudgetMs !== undefined;
  if (
    deadlineComplete &&
    (callerBudgetMs > stopBudgetMs || stopBudgetMs > recoveryBudgetMs)
  ) {
    process.stderr.write("--deadline budgets must satisfy caller <= stop <= recovery\n");
    return 2;
  }

  // The overall run bound and its SIGKILL escalation grace are environment
  // inputs, not flags: they exist for harnesses that must bound a possibly
  // synchronous stall the in-run deadlines cannot see. Unset means the
  // defaults; a malformed value is a setup error like a bad flag.
  const overallTimeoutEnv = envDurationMs("AE_TEST_OVERALL_TIMEOUT_MS");
  if (overallTimeoutEnv.error !== undefined) {
    process.stderr.write(`${overallTimeoutEnv.error}\n`);
    return 2;
  }
  const killGraceEnv = envDurationMs("AE_TEST_OVERALL_KILL_GRACE_MS");
  if (killGraceEnv.error !== undefined) {
    process.stderr.write(`${killGraceEnv.error}\n`);
    return 2;
  }
  const overallTimeoutMs = overallTimeoutEnv.value ?? DEFAULT_OVERALL_TIMEOUT_MS;
  const killGraceMs = killGraceEnv.value ?? DEFAULT_KILL_GRACE_MS;

  // CLI > config > default, per option. Config paths are relative to the
  // config file's directory; CLI paths stay relative to the working
  // directory, resolved downstream as before.
  const pick = <T>(cli: T | undefined, cfg: T | undefined): T | undefined => cli ?? cfg;
  const cfgPath = (value: string | undefined): string | undefined =>
    value === undefined ? undefined : resolve(configDir, value);
  const resultsDir = pick(options.resultsDir, cfgPath(config.resultsDir));
  const baselineDir = pick(options.baselineDir, cfgPath(config.baselineDir));
  const projectsDir = pick(options.projectsDir, cfgPath(config.projectsDir));
  const timeoutMs = pick(options.timeoutMs, config.timeoutMs);
  const specLoadTimeoutMs = pick(options.specLoadTimeoutMs, config.specLoadTimeoutMs);
  const grep = pick(options.grep, config.grep);
  const capabilities = pick(options.capabilities, config.capabilities);
  const hostScript = pick(options.hostScript, cfgPath(config.hostScript));
  // CLI paths stay relative to the working directory; config paths were
  // already resolved against the config file's directory by cfgPath.
  const installDir = pick(
    options.installDir === undefined ? undefined : resolve(options.installDir),
    cfgPath(config.installDir),
  );
  const authorization = pick(options.authorization, config.authorization);

  // The fake host is opt-in and explicit at every level: a CLI flag, a
  // config "host", or nothing — and nothing means real. Silently substituting
  // a fake for a real After Effects would be the worst possible default:
  // every test would go green while proving nothing.
  const useFake =
    options.realHost === true ? false : options.fakeHost === true ? true : config.host === "fake";
  let transport: HostTransport | undefined;
  let fakeTransport: FakeAfterEffectsTransport | undefined;
  if (options.transport === "in-ae-receiver") {
    transport = await createReceiverTransport(options, installDir, config, configDir);
  } else if (useFake) {
    fakeTransport = await createFakeTransport();
    transport = fakeTransport;
  }

  const runOptions: RunOptions = {
    files: specFiles,
    ...(resultsDir === undefined ? {} : { resultsDir }),
    ...(baselineDir === undefined ? {} : { baselineDir }),
    ...(projectsDir === undefined ? {} : { projectsDir }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(specLoadTimeoutMs === undefined ? {} : { specLoadTimeoutMs }),
    ...(grep === undefined ? {} : { grep }),
    ...(capabilities === undefined ? {} : { capabilityFilter: capabilities }),
    ...(options.updateSnapshots === undefined ? {} : { updateSnapshots: options.updateSnapshots }),
    ...(hostScript === undefined ? {} : { hostScript }),
    ...(installDir === undefined ? {} : { installDir }),
    ...(config.hostEnv === undefined
      ? {}
      : { hostEnv: config.hostEnv }),
    ...(authorization === undefined ? {} : { authorization }),
    ...(config.circuitBreaker === undefined
      ? {}
      : { circuitBreaker: config.circuitBreaker }),
    ...(transport === undefined
      ? {}
      : {
          transport,
          ...(fakeTransport === undefined
            ? {}
            : { readback: fakeAppReadbackSource(fakeTransport) }),
        }),
    ...(options.conformance === true
      ? {
          conformance: {
            host: useFake ? ("fake" as const) : ("real" as const),
            ...(options.capabilityCatalog === undefined
              ? {}
              : { catalogPath: options.capabilityCatalog }),
            ...(options.sourceSha === undefined ? {} : { sourceSha: options.sourceSha }),
            ...(options.runId === undefined ? {} : { runId: options.runId }),
            ...(options.conformanceOut === undefined
              ? {}
              : { outPath: options.conformanceOut }),
            ...(options.pluginBinaries === undefined
              ? {}
              : { pluginBinaries: options.pluginBinaries }),
            ...(options.sdkBinaries === undefined
              ? {}
              : { sdkBinaries: options.sdkBinaries }),
          },
        }
      : {}),
    onResult: (result) => {
      if (result.status === "failed" || result.status === "timed-out") {
        process.stderr.write(`  ✗ ${result.title}\n`);
      }
    },
  };

  // SIGINT/SIGTERM become an AbortSignal the runner honours: the in-flight
  // test is interrupted, its session still gets a bounded teardown, the
  // remaining tests are reported blocked, and report.json is written before
  // exit. A second signal exits immediately — the first one already asked
  // for the safe path.
  const interrupt = new AbortController();
  let interruptCount = 0;
  const onInterrupt = (): void => {
    interruptCount += 1;
    if (interruptCount > 1) {
      process.exit(130);
    }
    interrupt.abort();
  };
  process.on("SIGINT", onInterrupt);
  process.on("SIGTERM", onInterrupt);

  // Parent loss is a stop request, not a silent orphan: when the supervising
  // process dies the child is reparented to init (ppid 1) on POSIX. The
  // watcher only fires on that transition — a CLI already parented to init
  // (containers, daemons) is left alone. The abort takes the same bounded
  // interrupt path as SIGINT, so the session is still reclaimed.
  const initialPpid = process.ppid;
  const ppidWatch =
    process.platform === "win32"
      ? undefined
      : setInterval(() => {
          if (
            !interrupt.signal.aborted &&
            process.ppid === 1 &&
            initialPpid !== 1
          ) {
            onInterrupt();
          }
        }, 1_000);
  ppidWatch?.unref();

  // Budgets become absolute monotonic deadlines anchored at the run's start,
  // matching the RunDeadline contract downstream callers rely on.
  let deadline: RunDeadline | undefined;
  if (
    callerBudgetMs !== undefined &&
    stopBudgetMs !== undefined &&
    recoveryBudgetMs !== undefined
  ) {
    const base = monotonicNowMs();
    deadline = {
      callerDeadlineMs: base + callerBudgetMs,
      stopDeadlineMs: base + stopBudgetMs,
      recoveryDeadlineMs: base + recoveryBudgetMs,
    };
  }

  // The run's own phase bounds do not cover a stall outside them: a spec
  // whose top-level evaluation blocks the loop synchronously, a body doing
  // the same, or a report write that never returns all happen before the
  // post-run exit watchdog exists. An enforcer in a worker thread — its own
  // event loop, unreachable by a blocked main thread — owns the overall
  // bound: it asks for the graceful interrupt first, then escalates to
  // SIGKILL after a grace window sized for bounded teardown. Pending
  // recovery claims are durable files, so a forced exit loses no tracking.
  const overallInterruptInMs =
    deadline === undefined
      ? overallTimeoutMs
      : Math.max(0, deadline.recoveryDeadlineMs - monotonicNowMs()) + EXIT_GRACE_MS;
  const disarmOverall = armOverallEnforcer(
    overallInterruptInMs,
    overallInterruptInMs + killGraceMs,
  );

  let summary;
  try {
    summary = await run({
      ...runOptions,
      signal: interrupt.signal,
      ...(deadline === undefined ? {} : { deadline }),
    });
  } finally {
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onInterrupt);
    if (ppidWatch !== undefined) {
      clearInterval(ppidWatch);
    }
    // The post-run exit watchdog below takes over from here.
    disarmOverall();
  }
  process.stdout.write(`${formatRun(summary)}\n`);
  // The one-shot contract ends at process exit, not at the printed report
  // (issue #201): a healthy run drains the event loop within a short grace.
  // Deferred recovery is already bounded by the run's recovery deadline, so
  // the watchdog waits past it rather than flagging work still in flight.
  const exitGraceMs = EXIT_GRACE_MS;
  const watchdogDelayMs =
    deadline === undefined
      ? exitGraceMs
      : Math.max(
          exitGraceMs,
          deadline.recoveryDeadlineMs - monotonicNowMs() + exitGraceMs,
        );
  // 130 is the conventional "killed by SIGINT" status; the report already
  // records which test was interrupted and which were blocked. An
  // interrupted run legitimately leaves the in-flight body's own timers
  // (a spec's `setTimeout` cannot be cancelled) holding the loop open, so
  // the watchdog keeps reporting them but must not relabel the exit.
  const exitCode = interrupt.signal.aborted ? 130 : exitCodeFor(summary);
  armExitWatchdog(watchdogDelayMs, exitCode === 0 ? 1 : exitCode);
  return exitCode;
}

/**
 * Detects the "report printed but the process would not exit" failure
 * (issue #201). The timer is unref'd, so a healthy run exits before it can
 * fire; if ref'd handles — a leaked timer, an unterminated worker, a close
 * still in flight after the runner already reported — keep the loop alive
 * past the bound, the watchdog names them and fails honestly instead of
 * letting the CLI linger silently. `process.exit` here is not hiding
 * abandonment: the active resources are reported first, and the exit code
 * stays non-zero.
 */
function armExitWatchdog(delayMs: number, exitCode: number): void {
  const timer = setTimeout(() => {
    const lingering = lingeringResourceNames(timer);
    process.stderr.write(
      `ae-test: the report was written but the process is still alive ${delayMs}ms later` +
        (lingering.length === 0
          ? " with no identifiable resource"
          : `; active resources: ${lingering.join(", ")}`) +
        "\n",
    );
    process.exit(exitCode);
  }, delayMs);
  timer.unref();
}

/**
 * Names the ref'd handles/requests still alive, excluding the watchdog's
 * own timer. Uses the diagnostic internals when present and falls back to
 * the public resource summary; either way the watchdog's own Timeout is
 * never reported as the culprit.
 */
function lingeringResourceNames(except: unknown): string[] {
  const proc = process as unknown as {
    _getActiveHandles?: () => unknown[];
    _getActiveRequests?: () => unknown[];
    getActiveResourcesInfo?: () => string[];
  };
  const names = new Set<string>();
  try {
    const handles = proc._getActiveHandles?.();
    const requests = proc._getActiveRequests?.();
    // The watchdog's own timer is excluded by identity here, so a
    // "Timeout" reported through this path is a real leaked timer.
    // Unref'd handles cannot be why the process is still alive; skip them.
    for (const handle of handles ?? []) {
      if (handle === except || hasRefFalse(handle)) continue;
      names.add(resourceName(handle));
    }
    for (const request of requests ?? []) {
      if (hasRefFalse(request)) continue;
      names.add(resourceName(request));
    }
  } catch {
    // Diagnostic internals are best-effort; the public summary below still
    // reports *something* when they are unavailable or throw.
  }
  try {
    // Unref'd resources — including this watchdog's own timer — are not
    // "active", so every entry here keeps the loop alive and is a real
    // suspect. Timers live in the timer wheel rather than the handle
    // list, which is why the public summary is needed alongside it.
    for (const info of proc.getActiveResourcesInfo?.() ?? []) {
      names.add(info);
    }
  } catch {
    // Nothing identifiable — the caller reports the bare fact.
  }
  return [...names];
}

function hasRefFalse(resource: unknown): boolean {
  const hasRef = (resource as { hasRef?: unknown } | null | undefined)?.hasRef;
  return typeof hasRef === "function" && hasRef.call(resource) === false;
}

function resourceName(resource: unknown): string {
  const ctor = (resource as { constructor?: { name?: unknown } } | null | undefined)
    ?.constructor?.name;
  return typeof ctor === "string" && ctor !== "" && ctor !== "Object"
    ? ctor
    : typeof resource;
}

/**
 * The fake host's own application model as an `IndependentReadbackSource`
 * (#187): snapshots read `transport.app.project` directly, never through
 * `session.call` or the request/result files the operation's send path
 * uses. Fake runs only — a real host has no equivalent channel until an
 * independent acquisition path is qualified (ae-a8n #675 U3–U4).
 */
function fakeAppReadbackSource(
  transport: FakeAfterEffectsTransport,
): ReadbackSourceFactory {
  return (session) => ({
    kind: "fake-app-model",
    snapshot() {
      return Promise.resolve({
        epoch: session.traceEvents.at(-1)?.epoch ?? null,
        comps: transport.app.project._comps().map((comp) => ({
          name: comp.name,
          width: comp.width,
          height: comp.height,
          duration: comp.duration,
          frameRate: comp.frameRate,
          layerCount: comp.numLayers,
        })),
      });
    },
  });
}

async function createFakeTransport(): Promise<FakeAfterEffectsTransport> {
  // Imported lazily: a real run should not pay for the fake, and the fake is
  // only meaningful in this repository's own tests.
  const { FakeAfterEffectsTransport } = await import("@ido-bata/ae-a8n/testing");
  return new FakeAfterEffectsTransport();
}

type ReceiverTransportConstructor = new (options?: {
  channelDir?: string;
  expectedInstance?: string;
  expectedAeVersion?: string;
  pluginArtifact?: string;
  aeInstallDir?: string;
  ownedInstance?: boolean;
}) => HostTransport;

/**
 * Builds the in-AE receiver transport from whatever ae-a8n the consumer
 * installed (issue #207). The pinned dependency may predate the receiver;
 * capability is detected on the module's own export so an older ae-a8n
 * fails with a typed setup error instead of a deep import failure.
 *
 * Selection precedence is CLI flag > config "receiver" > transport
 * default, per option — the same contract as every other CLI option.
 * `ownedInstance` is never implied: only an explicit flag or config
 * value selects the owned route, and an ae-a8n too old to declare
 * `ownershipMode()` is refused by the fixture before launch.
 */
async function createReceiverTransport(
  options: CliOptions,
  installDir: string | undefined,
  config: AeTestConfig,
  configDir: string,
): Promise<HostTransport> {
  const mod = (await import("@ido-bata/ae-a8n")) as {
    InAeReceiverTransport?: ReceiverTransportConstructor;
  };
  if (typeof mod.InAeReceiverTransport !== "function") {
    throw new Error(
      'transport "in-ae-receiver" needs an @ido-bata/ae-a8n build that exports ' +
        "InAeReceiverTransport (ae-a8n #728 and later); the installed version does not",
    );
  }
  const receiver = config.receiver;
  const cfgPath = (value: string | undefined): string | undefined =>
    value === undefined ? undefined : resolve(configDir, value);
  const pick = <T>(cli: T | undefined, cfg: T | undefined): T | undefined =>
    cli ?? cfg;
  const channelDir = pick(options.receiverChannelDir, cfgPath(receiver?.channelDir));
  const expectedInstance = pick(options.receiverInstance, receiver?.instance);
  const expectedAeVersion = pick(options.receiverAeVersion, receiver?.aeVersion);
  const pluginArtifact = pick(
    options.receiverPluginArtifact,
    cfgPath(receiver?.pluginArtifact),
  );
  const ownedInstance = pick(
    options.receiverOwnedInstance === true ? true : undefined,
    receiver?.ownedInstance,
  );
  return new mod.InAeReceiverTransport({
    ...(channelDir === undefined ? {} : { channelDir: resolve(channelDir) }),
    ...(expectedInstance === undefined ? {} : { expectedInstance }),
    ...(expectedAeVersion === undefined ? {} : { expectedAeVersion }),
    ...(pluginArtifact === undefined ? {} : { pluginArtifact: resolve(pluginArtifact) }),
    ...(ownedInstance === true ? { ownedInstance: true } : {}),
    // The attached route binds channel.json's target to the ONE After
    // Effects process the install census proves is running (#746). Without
    // the pin, resolveInstall picks the newest install on the machine —
    // with AE 2026 and 2027 both present it censuses the wrong install,
    // finds no candidate, and the launch times out on a heartbeat that
    // can never arrive (#211).
    ...(installDir === undefined ? {} : { aeInstallDir: installDir }),
  });
}

/** Grace added past a deadline-derived bound before the enforcer interrupts. */
const EXIT_GRACE_MS = 2_000;

/**
 * Last-resort bound on the whole invocation when no `--deadline-*` budgets
 * are given. The in-run phase bounds (spec load, launch, body, drain,
 * teardown) compose a finite but input-dependent total, so this is a
 * liveness bound for pathological stalls — not a test budget. Harnesses
 * that need a different value set `AE_TEST_OVERALL_TIMEOUT_MS`.
 */
const DEFAULT_OVERALL_TIMEOUT_MS = 30 * 60_000;

/**
 * How long the enforcer waits after asking for the graceful interrupt
 * before it escalates to SIGKILL. Sized to outlast one bounded teardown
 * (default `timeoutMs` + 30s margin) plus launch-settlement slack; a run
 * that cannot unwind inside it is not going to.
 */
const DEFAULT_KILL_GRACE_MS = 300_000;

/** Reads a positive-millisecond environment override, or reports the error. */
function envDurationMs(
  name: string,
): { readonly value?: number; readonly error?: string } {
  const raw = process.env[name];
  if (raw === undefined || raw === "") {
    return {};
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    return { error: `${name} must be a positive number of milliseconds` };
  }
  return { value };
}

/**
 * The overall-run enforcer (issue #201). A worker thread has its own event
 * loop, so its timers fire even while the main thread is synchronously
 * blocked inside spec evaluation, a test body, or a report write — the
 * cases every in-process watchdog is blind to. At `interruptInMs` it sends
 * the process SIGINT (the same graceful path as a terminal Ctrl-C); at
 * `killAtMs` it sends SIGKILL without I/O that could block escalation.
 * Durable recovery claims survive forced exit. The worker is unref'd and
 * terminated on the normal path.
 */
function armOverallEnforcer(interruptInMs: number, killAtMs: number): () => void {
  const worker = new Worker(
    `const { workerData } = require("node:worker_threads");
const { interruptInMs, killAtMs, pid } = workerData;
setTimeout(() => {
  try { process.kill(pid, "SIGINT"); } catch {}
}, Math.max(0, interruptInMs));
setTimeout(() => {
  try { process.kill(pid, "SIGKILL"); } catch {}
}, Math.max(0, killAtMs));`,
    {
      eval: true,
      workerData: { interruptInMs, killAtMs, pid: process.pid },
    },
  );
  worker.unref();
  return () => {
    void worker.terminate();
  };
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    process.stderr.write(`ae-test failed to start: ${(error as Error).message}\n`);
    process.exitCode = 2;
  });
