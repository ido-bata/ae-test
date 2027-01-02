/**
 * Debug-route admission and closure quarantine (issue #173).
 *
 * Deny fixtures prove unqualified/unknown/missing/malformed routes are
 * refused before launch; fault fixtures prove a residual or unverifiable
 * session closure quarantines the run's gate until reconcile. The fake
 * host is in-process, so no real After Effects is involved.
 */

import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { FakeAfterEffectsTransport } from "@ido-bata/ae-a8n/testing";
import type { HostTransport } from "@ido-bata/ae-a8n";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  admitRoute,
  clearRegistry,
  loadRouteRecord,
  monotonicNowMs,
  parseRouteRecord,
  RouteAdmissionError,
  RouteGate,
  ROUTE_RUNNER_FAKE_HOST,
  ROUTE_RUNNER_REAL_HOST,
  ROUTE_RUNNER_RECEIVER,
  ROUTE_RUNNER_RECEIVER_OWNED,
  run,
} from "../../dist/index.js";
import type { RouteRecord, RunOptions } from "../../dist/index.js";

const SHIPPED_RECORD_PATH = resolve(import.meta.dirname, "..", "..", ".config", "debug-routes.json");

let dir: string;
let specsDir: string;
let projectDir: string;

beforeEach(() => {
  clearRegistry();
  dir = mkdtempSync(join(tmpdir(), "ae-test-routes-"));
  vi.stubEnv("AE_TEST_PENDING_DIR", join(dir, "claims"));
  specsDir = join(dir, "specs");
  projectDir = join(dir, "projects");
  mkdirSync(specsDir, { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(join(projectDir, "fixture.aep"), "placeholder");
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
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

const PASSING_SPEC = `
test("passes", async ({ ae }) => {
  expect(1).toBe(1);
});
`;

class UnverifiedGate extends RouteGate {
  override closureResidual() {
    return "unknown" as const;
  }
}

function options(file: string, overrides: Partial<RunOptions> = {}): RunOptions {
  return {
    files: [file],
    resultsDir: join(dir, "results"),
    projectsDir: projectDir,
    transport: new FakeAfterEffectsTransport(),
    timeoutMs: 20_000,
    ...overrides,
  };
}

function route(
  id: string,
  qualification: "qualified" | "unqualified" | "unknown",
): RouteRecord["routes"][number] {
  return {
    id,
    platform: "any",
    entrypoint: "test",
    containment: "test",
    deadline: "test",
    ownership: "test",
    evidence: "test",
    qualification,
    ...(qualification === "qualified"
      ? {
          hardTimeout: {
            osProcess: false,
            independentDeadline: false,
            nonEscapeContainment: false,
          },
        }
      : { blockedReason: "fixture" }),
  };
}

function record(...routes: RouteRecord["routes"]): RouteRecord {
  return { version: 1, routes };
}

describe("parseRouteRecord", () => {
  it("rejects malformed records", () => {
    expect(() => parseRouteRecord("not json")).toThrow();
    expect(() => parseRouteRecord('{"version":2,"routes":[]}')).toThrow();
    expect(() => parseRouteRecord('{"version":1,"routes":[{"id":"x"}]}')).toThrow();
    expect(() =>
      parseRouteRecord(
        '{"version":1,"routes":[{"id":"x","platform":"any","entrypoint":"e","containment":"c","deadline":"d","ownership":"o","evidence":"v","qualification":"qualified","hardTimeout":{"osProcess":"yes"}}]}',
      ),
    ).toThrow(/hardTimeout/);
  });
});

describe("the shipped route record", () => {
  const gate = RouteGate.bundled();

  it("qualifies only the in-process fake host and the measured receiver scopes", () => {
    // Admitting is exercised through run(); a qualified route does not throw.
    expect(() => gate.admit(ROUTE_RUNNER_FAKE_HOST)).not.toThrow();
    // The receiver route is qualified only inside its measured scopes:
    // darwin/arm64 (AE 26.5.3x9) and win32/x64 (uuu-win AE 26.5.4x3).
    // Everywhere else — including linux CI — it must refuse.
    const receiverQualified =
      (process.platform === "darwin" && process.arch === "arm64") ||
      (process.platform === "win32" && process.arch === "x64");
    if (receiverQualified) {
      expect(() => gate.admit(ROUTE_RUNNER_RECEIVER)).not.toThrow();
    } else {
      expect(() => gate.admit(ROUTE_RUNNER_RECEIVER)).toThrow(RouteAdmissionError);
    }
    // The owned route is qualified only on win32/x64 — the packed-
    // candidate CLI proof scope (ae-test #207). Everywhere else it
    // must refuse.
    if (process.platform === "win32" && process.arch === "x64") {
      expect(() => gate.admit(ROUTE_RUNNER_RECEIVER_OWNED)).not.toThrow();
    } else {
      expect(() => gate.admit(ROUTE_RUNNER_RECEIVER_OWNED)).toThrow(RouteAdmissionError);
    }
  });

  it("denies the real-host route (NOT_RUN) and every GUI/input route", () => {
    for (const id of [
      ROUTE_RUNNER_REAL_HOST,
      "example-real-host-consumer",
      "gui-backend",
      "foreground-input",
      "transport:never-seen",
    ]) {
      expect(() => gate.admit(id)).toThrow(RouteAdmissionError);
    }
  });

  it("is loadable and self-consistent", () => {
    const rec = loadRouteRecord(SHIPPED_RECORD_PATH);
    expect(rec.routes.length).toBeGreaterThan(0);
    expect(rec.routes.find((r) => r.id === ROUTE_RUNNER_REAL_HOST)?.qualification).toBe("unknown");
  });
});

describe("hardTimeout contract", () => {
  it("refuses a qualified route with no hardTimeout declaration", () => {
    const { hardTimeout: _drop, ...noHt } = route(ROUTE_RUNNER_FAKE_HOST, "qualified");
    const admission = admitRoute(record(noHt), "darwin", ROUTE_RUNNER_FAKE_HOST);
    expect(admission.admit).toBe(false);
    if (!admission.admit) {
      expect(admission.reason).toContain("hardTimeout");
    }
  });

  it("refuses a qualified OS-process route missing either requirement", () => {
    for (const hardTimeout of [
      { osProcess: true, independentDeadline: false, nonEscapeContainment: true },
      { osProcess: true, independentDeadline: true, nonEscapeContainment: false },
      { osProcess: true, independentDeadline: false, nonEscapeContainment: false },
    ]) {
      const candidate = {
        ...route(ROUTE_RUNNER_REAL_HOST, "qualified"),
        hardTimeout,
      };
      const admission = admitRoute(record(candidate), "darwin", ROUTE_RUNNER_REAL_HOST);
      expect(admission.admit).toBe(false);
      if (!admission.admit) {
        expect(admission.reason).toContain("independentDeadline");
      }
    }
  });

  it("admits a qualified OS-process route declaring both requirements", () => {
    const candidate = {
      ...route(ROUTE_RUNNER_REAL_HOST, "qualified"),
      hardTimeout: {
        osProcess: true,
        independentDeadline: true,
        nonEscapeContainment: true,
      },
    };
    const admission = admitRoute(record(candidate), "darwin", ROUTE_RUNNER_REAL_HOST);
    expect(admission.admit).toBe(true);
    const gate = new RouteGate(record(candidate), "darwin");
    expect(() => gate.admit(ROUTE_RUNNER_REAL_HOST)).toThrow(/no launch-bound local Mac executor/);
  });

  it("does not impose the contract on unqualified routes", () => {
    const admission = admitRoute(
      record(route(ROUTE_RUNNER_REAL_HOST, "unknown")),
      "darwin",
      ROUTE_RUNNER_REAL_HOST,
    );
    expect(admission.admit).toBe(false);
    if (!admission.admit) {
      expect(admission.reason).toContain("unknown");
    }
  });
});

describe("route scope matching (OS/arch)", () => {
  const scoped = (
    id: string,
    platform: "any" | NodeJS.Platform,
    arch: string | undefined,
    qualification: "qualified" | "unqualified" | "unknown",
  ): RouteRecord["routes"][number] => ({
    ...route(id, qualification),
    platform,
    ...(arch === undefined ? {} : { arch }),
  });

  it("admits only inside the declared arch scope", () => {
    const rec = record(
      scoped(ROUTE_RUNNER_RECEIVER, "win32", "x64", "qualified"),
      scoped(ROUTE_RUNNER_RECEIVER, "win32", undefined, "unknown"),
    );
    expect(admitRoute(rec, "win32", ROUTE_RUNNER_RECEIVER, "x64").admit).toBe(true);
    const arm = admitRoute(rec, "win32", ROUTE_RUNNER_RECEIVER, "arm64");
    expect(arm.admit).toBe(false);
    if (!arm.admit) expect(arm.reason).toContain("unknown");
    // A platform with no entry at all refuses as unlisted.
    expect(admitRoute(rec, "linux", ROUTE_RUNNER_RECEIVER, "x64").admit).toBe(false);
  });

  it("lets a specific unknown override a qualified generic entry", () => {
    const rec = record(
      scoped(ROUTE_RUNNER_RECEIVER, "any", undefined, "qualified"),
      scoped(ROUTE_RUNNER_RECEIVER, "win32", "arm64", "unknown"),
    );
    expect(admitRoute(rec, "win32", ROUTE_RUNNER_RECEIVER, "x64").admit).toBe(true);
    expect(admitRoute(rec, "win32", ROUTE_RUNNER_RECEIVER, "arm64").admit).toBe(false);
    expect(admitRoute(rec, "darwin", ROUTE_RUNNER_RECEIVER, "arm64").admit).toBe(true);
  });

  it("refuses equally specific duplicate scopes as ambiguous", () => {
    const rec = record(
      scoped(ROUTE_RUNNER_RECEIVER, "win32", "x64", "qualified"),
      scoped(ROUTE_RUNNER_RECEIVER, "win32", "x64", "unknown"),
    );
    const admission = admitRoute(rec, "win32", ROUTE_RUNNER_RECEIVER, "x64");
    expect(admission.admit).toBe(false);
    if (!admission.admit) expect(admission.reason).toContain("ambiguous");
  });
});

describe("RouteGate quarantine", () => {
  it("quarantines on present/unknown residuals and refuses re-admission until reconcile", () => {
    const gate = new RouteGate(record(route(ROUTE_RUNNER_FAKE_HOST, "qualified")));
    gate.admit(ROUTE_RUNNER_FAKE_HOST);
    gate.recordClosure(ROUTE_RUNNER_FAKE_HOST, "present");
    expect(() => gate.admit(ROUTE_RUNNER_FAKE_HOST)).toThrow(/quarantined/);
    gate.reconcile("operator verified no leftover AE process and port");
    expect(() => gate.admit(ROUTE_RUNNER_FAKE_HOST)).not.toThrow();
  });

  it("does not quarantine on zero residual", () => {
    const gate = new RouteGate(record(route(ROUTE_RUNNER_FAKE_HOST, "qualified")));
    gate.recordClosure(ROUTE_RUNNER_FAKE_HOST, "zero");
    expect(() => gate.admit(ROUTE_RUNNER_FAKE_HOST)).not.toThrow();
  });

  it("classifies session self-report honestly: no OS population vs unverified real host", () => {
    const gate = new RouteGate(record(route(ROUTE_RUNNER_FAKE_HOST, "qualified")));
    // The fake host owns no OS process: nothing exists to verify.
    expect(gate.closureResidual(ROUTE_RUNNER_FAKE_HOST, true)).toBe("not-applicable");
    expect(gate.closureResidual(ROUTE_RUNNER_FAKE_HOST, false)).toBe("present");
    expect(gate.closureResidual(ROUTE_RUNNER_FAKE_HOST, undefined)).toBe("unknown");
    // A real host's `quit: true` is the session's own report — without an
    // independent membership/port/window/lease check it is not "zero".
    expect(gate.closureResidual(ROUTE_RUNNER_REAL_HOST, true)).toBe("unknown");
    expect(gate.closureResidual(ROUTE_RUNNER_REAL_HOST, false)).toBe("present");
    expect(gate.closureResidual(ROUTE_RUNNER_REAL_HOST, undefined)).toBe("unknown");
  });

  it("classifies receiver closure from the upstream verdict, never from quit (issue #207)", () => {
    const gate = new RouteGate(record(route(ROUTE_RUNNER_RECEIVER, "qualified")));
    const verdict = {
      transportKind: "in-ae-receiver",
      instance: "receiver-1",
      quarantine: null,
      requalified: null,
    } as const;
    // `quit` is meaningless on an attached route: false must not read as
    // "present" and true must not read as verified closure.
    expect(gate.closureResidual(ROUTE_RUNNER_RECEIVER, false, verdict)).toBe("zero");
    expect(gate.closureResidual(ROUTE_RUNNER_RECEIVER, true, verdict)).toBe("zero");
    expect(gate.closureResidual(ROUTE_RUNNER_RECEIVER, undefined, verdict)).toBe("zero");
    // No verdict, a verdict for another transport, or one that never
    // bound an instance: all unverifiable => unknown, claim kept.
    expect(gate.closureResidual(ROUTE_RUNNER_RECEIVER, true)).toBe("unknown");
    expect(
      gate.closureResidual(ROUTE_RUNNER_RECEIVER, true, {
        ...verdict,
        transportKind: "other",
      }),
    ).toBe("unknown");
    expect(
      gate.closureResidual(ROUTE_RUNNER_RECEIVER, true, {
        ...verdict,
        instance: null,
      }),
    ).toBe("unknown");
    // A quarantined job resolves only on proven requalification; a
    // refused, timed-out, or unattempted recovery stays unknown.
    const quarantined = {
      ...verdict,
      quarantine: { id: "job-1", reason: "in-flight job unrecovered" },
    };
    expect(gate.closureResidual(ROUTE_RUNNER_RECEIVER, true, quarantined)).toBe("unknown");
    expect(
      gate.closureResidual(ROUTE_RUNNER_RECEIVER, true, {
        ...quarantined,
        requalified: false,
      }),
    ).toBe("unknown");
    expect(
      gate.closureResidual(ROUTE_RUNNER_RECEIVER, true, {
        ...quarantined,
        requalified: true,
      }),
    ).toBe("zero");
    // An unknown residual still quarantines the run gate.
    gate.recordClosure(ROUTE_RUNNER_RECEIVER, "unknown");
    expect(() => gate.admit(ROUTE_RUNNER_RECEIVER)).toThrow(/quarantined/);
  });

  it("prefers the durable post-close closure verdict over the pre-close snapshot (#740)", () => {
    const gate = new RouteGate(record(route(ROUTE_RUNNER_RECEIVER, "qualified")));
    const verdict = {
      transportKind: "in-ae-receiver",
      instance: "receiver-1",
      quarantine: null,
      requalified: null,
    } as const;
    // Only "clean" is zero — the false-zero was reading
    // `quarantine() === null` while a job was still in flight.
    expect(
      gate.closureResidual(ROUTE_RUNNER_RECEIVER, true, {
        ...verdict,
        closure: "clean",
      }),
    ).toBe("zero");
    for (const closure of ["in-flight", "quarantined", "unresolved", "unreadable"]) {
      expect(
        gate.closureResidual(ROUTE_RUNNER_RECEIVER, true, {
          ...verdict,
          closure,
        }),
      ).toBe("unknown");
    }
    // Durable evidence outranks even a proven pre-close requalification:
    // a job the ledger still cannot resolve stays unknown.
    expect(
      gate.closureResidual(ROUTE_RUNNER_RECEIVER, true, {
        ...verdict,
        quarantine: { id: "job-1", reason: "in-flight job unrecovered" },
        requalified: true,
        closure: "unresolved",
      }),
    ).toBe("unknown");
  });

  it("reads quit on the owned receiver route but not the attached one (#207)", () => {
    const gate = new RouteGate(record(route(ROUTE_RUNNER_RECEIVER_OWNED, "qualified")));
    const verdict = {
      transportKind: "in-ae-receiver",
      instance: "receiver-1",
      quarantine: null,
      requalified: null,
      closure: "clean",
    } as const;
    // The owned route owns a process: quit:false is the host reporting it
    // still runs — "present" regardless of what the verdict claims.
    expect(gate.closureResidual(ROUTE_RUNNER_RECEIVER_OWNED, false, verdict)).toBe("present");
    expect(gate.closureResidual(ROUTE_RUNNER_RECEIVER_OWNED, true, verdict)).toBe("zero");
    // The attached route never quits a host it does not own: quit carries
    // no information and the verdict alone decides.
    expect(gate.closureResidual(ROUTE_RUNNER_RECEIVER, false, verdict)).toBe("zero");
    expect(gate.closureResidual(ROUTE_RUNNER_RECEIVER, true, verdict)).toBe("zero");
  });

  it("reconcile requires closure evidence and records what it was conditioned on", () => {
    const gate = new RouteGate(record(route(ROUTE_RUNNER_FAKE_HOST, "qualified")));
    gate.recordClosure(ROUTE_RUNNER_FAKE_HOST, "present");
    expect(() => gate.reconcile("")).toThrow(/evidence/);
    expect(() => gate.reconcile("   ")).toThrow(/evidence/);
    expect(gate.quarantined).toBeDefined();
    gate.reconcile("watchdog verdict completed, residual zero, pid absent");
    expect(gate.quarantined).toBeUndefined();
    expect(gate.reconcileEvidence).toContain("watchdog verdict");
  });
});

describe("run() admission", () => {
  it("runs the fake host under the shipped record", async () => {
    const spec = writeSpec("pass.spec.ts", PASSING_SPEC);
    const summary = await run(options(spec));
    expect(summary.results[0]?.status).toBe("passed");
    const timing = summary.results[0]?.timing;
    expect(timing?.reclaimedAtMs).toBeGreaterThanOrEqual(timing?.bodySettledAtMs ?? Infinity);
  });

  it("refuses the real-host route before launch and reports it as admission, not failure", async () => {
    const spec = writeSpec("real.spec.ts", PASSING_SPEC);
    // No transport => the real-host route, which is NOT_RUN in the record.
    const { transport: _dropped, ...withoutTransport } = options(spec);
    const summary = await run(withoutTransport);
    const result = summary.results[0];
    expect(result?.status).toBe("failed");
    expect(result?.failure?.name).toBe("RouteAdmissionError");
    expect(result?.failure?.admission?.route).toBe(ROUTE_RUNNER_REAL_HOST);
    expect(result?.failure?.recovery).toEqual({
      delivery: "not-sent", state: "not-required", reentry: "blocked",
    });
    expect(result?.failure?.phase).toBe("launch");
  });

  it("refuses an unrecognized transport kind as an unlisted route", async () => {
    class OtherTransport implements HostTransport {
      readonly kind = "unlisted-transport";
      available() {
        return Promise.resolve(true);
      }
      launch() {
        return Promise.resolve();
      }
      invoke() {
        return Promise.reject(new Error("must not be invoked"));
      }
      ownership() {
        return { kind: "unknown" as const, evidence: "test" };
      }
      close() {
        return Promise.resolve();
      }
    }
    const spec = writeSpec("other.spec.ts", PASSING_SPEC);
    const summary = await run(options(spec, { transport: new OtherTransport() }));
    expect(summary.results[0]?.failure?.name).toBe("RouteAdmissionError");
    expect(summary.results[0]?.failure?.admission?.route).toBe("transport:unlisted-transport");
  });

  it("does not release a durable claim on quit acknowledgement alone", async () => {
    const gate = new UnverifiedGate(record(route(ROUTE_RUNNER_FAKE_HOST, "qualified")));
    const first = await run(options(writeSpec("ack.spec.ts", PASSING_SPEC), { routeGate: gate }));
    expect(first.results[0]?.cleanup).toMatchObject({ status: "failed", name: "ClosureUnverified" });
    expect(first.results[0]?.timing?.reclaimedAtMs).toBeUndefined();
    clearRegistry();
    const second = await run(options(writeSpec("retry.spec.ts", PASSING_SPEC)));
    expect(second.results[0]?.failure?.admission?.route).toBe(ROUTE_RUNNER_FAKE_HOST);
  });

  it("retains the deferred claim on a quit acknowledgement without verified closure", async () => {
    let finishClose!: () => void;
    const closeAllowed = new Promise<void>((resolvePromise) => { finishClose = resolvePromise; });
    class DelayedCloseTransport extends FakeAfterEffectsTransport {
      override async close(): Promise<void> {
        await closeAllowed;
        await super.close();
      }
    }
    const transport = new DelayedCloseTransport();
    const routeGate = new UnverifiedGate(record(route(ROUTE_RUNNER_FAKE_HOST, "qualified")));
    const now = monotonicNowMs();
    const first = await run(options(writeSpec("deferred-ack.spec.ts", PASSING_SPEC), {
      transport,
      routeGate,
      deadline: { callerDeadlineMs: now + 800, stopDeadlineMs: now + 2_000, recoveryDeadlineMs: now + 3_500 },
    }));
    finishClose();
    const result = first.results[0];
    expect(result?.failure?.recovery).toMatchObject({ pending: true, reentry: "blocked" });
    expect(result?.timing?.reclaimedAtMs).toBeUndefined();
    const recoveryPath = join(dir, "results", result?.id.replace(/[^a-zA-Z0-9._-]+/g, "-") ?? "", "recovery.json");
    const claimsDir = join(dir, "claims", ROUTE_RUNNER_FAKE_HOST);
    await vi.waitFor(() => {
      expect(JSON.parse(readFileSync(recoveryPath, "utf-8"))).toMatchObject({
        outcome: "unrecovered",
        cleanup: { status: "failed", name: "ClosureUnverified" },
      });
      const claims = readdirSync(claimsDir);
      expect(claims).toHaveLength(1);
      expect(JSON.parse(readFileSync(join(claimsDir, claims[0] ?? ""), "utf-8"))).toMatchObject({
        phase: "recovery", outcome: "unreconciled",
      });
    });
    expect(transport.closed).toBe(true);
    clearRegistry();
    const second = await run(options(writeSpec("deferred-retry.spec.ts", PASSING_SPEC)));
    expect(second.results[0]?.failure?.admission?.route).toBe(ROUTE_RUNNER_FAKE_HOST);
  });

  it("quarantines the run when a session closes with unverifiable residual", async () => {
    // A fake transport whose close reports failure => residual "unknown".
    class BadCloseTransport extends FakeAfterEffectsTransport {
      override close(): Promise<void> {
        return Promise.reject(new Error("close outcome unknown"));
      }
    }
    const gate = new RouteGate(
      record(route(ROUTE_RUNNER_FAKE_HOST, "qualified")),
    );
    const spec = writeSpec("badclose.spec.ts", PASSING_SPEC);
    const first = await run(options(spec, { transport: new BadCloseTransport(), routeGate: gate }));
    // The body passed; teardown failure is reported separately.
    expect(first.results[0]?.cleanup?.status).toBe("failed");
    expect(gate.quarantined).toBeDefined();
    // A second test in a later run sharing the gate is refused pre-launch.
    clearRegistry();
    const spec2 = writeSpec("second.spec.ts", PASSING_SPEC);
    const second = await run(
      options(spec2, { transport: new FakeAfterEffectsTransport(), routeGate: gate }),
    );
    expect(second.results[0]?.failure?.name).toBe("RouteAdmissionError");
    expect(second.results[0]?.failure?.admission?.reason).toContain("quarantined");
    gate.reconcile("operator verified no leftover AE process and port");
  });
});

describe("the in-AE receiver route's attached ownership (issue #207)", () => {
  /**
   * The receiver transport never owns a process: it binds to a running AE
   * through a per-session channel, so "attached" is its designed ownership
   * kind — the owned-only rule that protects launch routes must not refuse
   * it. "unknown" ownership still refuses on every route.
   */
  class ReceiverKindTransport implements HostTransport {
    readonly kind = "in-ae-receiver";
    readonly #inner = new FakeAfterEffectsTransport();
    ownershipKind: "attached" | "unknown" | "owned" = "attached";
    /** The configured ownership contract the fixture reads pre-launch. */
    mode: "attached" | "owned" | "bogus" = "attached";

    ownershipMode() {
      return this.mode;
    }

    available() {
      return this.#inner.available();
    }
    launch() {
      return this.#inner.launch();
    }
    invoke(...args: Parameters<FakeAfterEffectsTransport["invoke"]>) {
      return this.#inner.invoke(...args);
    }
    ownership() {
      return { kind: this.ownershipKind, evidence: "test receiver instance" };
    }
    hostState() {
      return this.#inner.hostState();
    }
    hostPid() {
      return this.#inner.hostPid();
    }
    ownedPid: number | null = null;
    watchdogPid: number | null = null;
    /** Overrides for the receiver provenance probes (issue #216). */
    attestationResult: Record<string, unknown> | undefined;
    boundInstanceResult: string | null = "receiver-test-instance";
    closureResult: { readonly kind: string } | undefined;

    ownedProcess() {
      if (this.ownedPid === null) return null;
      return {
        pid: this.ownedPid,
        startedAt: 1_767_225_600_000,
        executable: "/fake/After Effects",
      };
    }
    ownedWatchdog() {
      if (this.watchdogPid === null) return null;
      return { pid: this.watchdogPid };
    }
    attestation() {
      return this.attestationResult ?? this.#inner.attestation();
    }
    close() {
      return this.#inner.close();
    }
    // The receiver probes fixture.teardown() reads for its closure verdict.
    quarantine() {
      return null;
    }
    boundInstance() {
      return this.boundInstanceResult;
    }
    requalify() {
      return Promise.resolve(true);
    }
    closureVerdict() {
      return this.closureResult ?? { kind: "clean" };
    }
  }

  function receiverOptions(
    file: string,
    transport: ReceiverKindTransport,
    routeId: string = ROUTE_RUNNER_RECEIVER,
  ): RunOptions {
    return options(file, {
      transport,
      routeGate: new RouteGate(record(route(routeId, "qualified"))),
    });
  }

  it("admits an attached session and runs the spec", async () => {
    const spec = writeSpec("receiver-attached.spec.ts", PASSING_SPEC);
    const summary = await run(receiverOptions(spec, new ReceiverKindTransport()));
    expect(summary.results[0]?.status).toBe("passed");
    expect(summary.results[0]?.cleanup?.status).toBe("ok");
  });

  it("routes an owned-declared transport to the owned route (ae-test #207)", async () => {
    const spec = writeSpec("receiver-owned.spec.ts", PASSING_SPEC);
    const transport = new ReceiverKindTransport();
    transport.mode = "owned";
    transport.ownershipKind = "owned";
    const summary = await run(
      receiverOptions(spec, transport, ROUTE_RUNNER_RECEIVER_OWNED),
    );
    expect(summary.results[0]?.status).toBe("passed");
    expect(summary.results[0]?.cleanup?.status).toBe("ok");
  });

  it("refuses a receiver transport that cannot declare ownershipMode", async () => {
    const spec = writeSpec("receiver-undeclared.spec.ts", PASSING_SPEC);
    const transport = new ReceiverKindTransport();
    // An ae-a8n too old to declare the contract: no route, no fallback.
    (transport as { ownershipMode?: unknown }).ownershipMode = undefined;
    const summary = await run(receiverOptions(spec, transport));
    const result = summary.results[0];
    expect(result?.status).toBe("failed");
    expect(result?.failure?.name).toBe("RouteAdmissionError");
    expect(result?.failure?.admission?.reason).toContain("ownershipMode");
  });

  it("refuses a receiver transport declaring an unknown ownership mode", async () => {
    const spec = writeSpec("receiver-bogus.spec.ts", PASSING_SPEC);
    const transport = new ReceiverKindTransport();
    transport.mode = "bogus";
    const summary = await run(receiverOptions(spec, transport));
    expect(summary.results[0]?.failure?.name).toBe("RouteAdmissionError");
    expect(summary.results[0]?.failure?.admission?.reason).toContain("ownership mode");
  });

  it("refuses an owned-declared transport when only the attached route is qualified", async () => {
    const spec = writeSpec("receiver-owned-unqualified.spec.ts", PASSING_SPEC);
    const transport = new ReceiverKindTransport();
    transport.mode = "owned";
    transport.ownershipKind = "owned";
    // The gate record qualifies the ATTACHED route only: the owned route
    // id has no entry, so admission refuses before launch.
    const summary = await run(receiverOptions(spec, transport));
    expect(summary.results[0]?.failure?.name).toBe("RouteAdmissionError");
    expect(summary.results[0]?.failure?.admission?.route).toBe(
      ROUTE_RUNNER_RECEIVER_OWNED,
    );
  });

  it("still refuses unknown ownership on the receiver route", async () => {
    const spec = writeSpec("receiver-unknown.spec.ts", PASSING_SPEC);
    const transport = new ReceiverKindTransport();
    transport.ownershipKind = "unknown";
    const summary = await run(receiverOptions(spec, transport));
    expect(summary.results[0]?.status).toBe("failed");
    expect(summary.results[0]?.failure?.name).toBe("HostNotOwnedError");
    expect(summary.results[0]?.failure?.ownership?.kind).toBe("unknown");
  });

  it("verifies owned pids are dead after close (#730/#207)", async () => {
    const spec = writeSpec("receiver-owned-gone.spec.ts", PASSING_SPEC);
    const transport = new ReceiverKindTransport();
    transport.ownedPid = 999_999; // never a live pid: kill(pid, 0) -> ESRCH
    transport.watchdogPid = 999_998;
    const summary = await run(receiverOptions(spec, transport));
    expect(summary.results[0]?.status).toBe("passed");
    expect(summary.results[0]?.cleanup?.status).toBe("ok");
  });

  it("quarantines when an owned pid survives close (#730/#207)", async () => {
    const spec = writeSpec("receiver-owned-alive.spec.ts", PASSING_SPEC);
    const transport = new ReceiverKindTransport();
    transport.ownedPid = process.pid; // provably alive
    const gate = new RouteGate(record(route(ROUTE_RUNNER_RECEIVER, "qualified")));
    const summary = await run(
      options(spec, { transport, routeGate: gate }),
    );
    expect(summary.results[0]?.cleanup?.status).toBe("failed");
    expect(gate.quarantined).toBeDefined();
    clearRegistry();
    const spec2 = writeSpec("receiver-owned-retry.spec.ts", PASSING_SPEC);
    const second = await run(
      options(spec2, {
        transport: new ReceiverKindTransport(),
        routeGate: gate,
      }),
    );
    expect(second.results[0]?.failure?.name).toBe("RouteAdmissionError");
    expect(second.results[0]?.failure?.admission?.reason).toContain("quarantined");
    gate.reconcile("operator verified the owned pid exited");
  });

  /**
   * A complete receiver attestation: the fields `#receiverFacts` needs to
   * judge provenance "real" (ae-test #216). Individual cases override one
   * field to prove each missing or forged piece stays "unknown".
   */
  function receiverAttestation(
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      platform: { os: process.platform, arch: process.arch },
      executionMode: "local",
      sessionUid: null,
      receiverPlugin: {
        pluginVersion: "0.9.0",
        buildSha256: "a".repeat(64),
      },
      ...overrides,
    };
  }

  it("records receiver provenance 'real' from a complete attestation (#216)", async () => {
    const spec = writeSpec("receiver-prov-real.spec.ts", PASSING_SPEC);
    const transport = new ReceiverKindTransport();
    transport.attestationResult = receiverAttestation();
    const summary = await run(receiverOptions(spec, transport));
    expect(summary.results[0]?.status).toBe("passed");
    const receiver = summary.results[0]?.session?.receiver;
    expect(receiver?.provenance).toBe("real");
    expect(receiver?.provenanceDetail).toBeNull();
    expect(receiver?.ownershipMode).toBe("attached");
    expect(receiver?.targetInstance).toBe("receiver-test-instance");
    expect(receiver?.platform).toEqual({
      os: process.platform,
      arch: process.arch,
    });
    expect(receiver?.pluginVersion).toBe("0.9.0");
    expect(receiver?.pluginBuildSha256).toBe("a".repeat(64));
    expect(receiver?.ownedPid).toBeNull();
    expect(receiver?.watchdogPid).toBeNull();
  });

  it("keeps provenance 'unknown' for every incomplete or forged attestation (#216)", async () => {
    const cases: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
      ["empty", {}],
      // Foreign on every host this suite can run on — a fixed "linux"
      // would BE the platform on Linux CI.
      ["foreign-platform", receiverAttestation({ platform: { os: "plan9", arch: "x64" } })],
      ["no-plugin", receiverAttestation({ receiverPlugin: null })],
      [
        "bad-digest",
        receiverAttestation({
          receiverPlugin: { pluginVersion: "0.9.0", buildSha256: "not-a-sha256" },
        }),
      ],
      ["remote-exec", receiverAttestation({ executionMode: "remote" })],
    ];
    for (const [index, [label, attestation]] of cases.entries()) {
      const spec = writeSpec(`receiver-prov-${index}.spec.ts`, PASSING_SPEC);
      const transport = new ReceiverKindTransport();
      transport.attestationResult = attestation;
      const summary = await run(receiverOptions(spec, transport));
      // The test itself still passes — provenance gates conformance
      // promotion, never the run.
      expect(summary.results[0]?.status, label).toBe("passed");
      const receiver = summary.results[0]?.session?.receiver;
      expect(receiver?.provenance, label).toBe("unknown");
      expect(receiver?.provenanceDetail, label).not.toBeNull();
    }
  });

  it("keeps provenance 'unknown' when no receiver instance is bound (#216)", async () => {
    const spec = writeSpec("receiver-prov-unbound.spec.ts", PASSING_SPEC);
    const transport = new ReceiverKindTransport();
    transport.attestationResult = receiverAttestation();
    transport.boundInstanceResult = null;
    const summary = await run(receiverOptions(spec, transport));
    const receiver = summary.results[0]?.session?.receiver;
    expect(receiver?.provenance).toBe("unknown");
    expect(receiver?.provenanceDetail).toContain("no receiver instance");
  });

  it("proves the owned route 'real' only with an owned pid, and annotates the claim (#216)", async () => {
    const spec = writeSpec("receiver-owned-prov.spec.ts", PASSING_SPEC);
    const transport = new ReceiverKindTransport();
    transport.mode = "owned";
    transport.ownershipKind = "owned";
    transport.attestationResult = receiverAttestation();
    transport.ownedPid = 999_999; // never a live pid
    transport.watchdogPid = 999_998;
    const summary = await run(
      receiverOptions(spec, transport, ROUTE_RUNNER_RECEIVER_OWNED),
    );
    const receiver = summary.results[0]?.session?.receiver;
    expect(receiver?.provenance).toBe("real");
    expect(receiver?.ownershipMode).toBe("owned");
    expect(receiver?.ownedPid).toBe(999_999);
    expect(receiver?.watchdogPid).toBe(999_998);
  });

  it("keeps the owned route 'unknown' when the transport attests no owned pid (#216)", async () => {
    const spec = writeSpec("receiver-owned-nopid.spec.ts", PASSING_SPEC);
    const transport = new ReceiverKindTransport();
    transport.mode = "owned";
    transport.ownershipKind = "owned";
    transport.attestationResult = receiverAttestation();
    const summary = await run(
      receiverOptions(spec, transport, ROUTE_RUNNER_RECEIVER_OWNED),
    );
    const receiver = summary.results[0]?.session?.receiver;
    expect(receiver?.provenance).toBe("unknown");
    expect(receiver?.provenanceDetail).toContain("no owned process");
  });

  it("annotates an unreconciled owned claim with owned-process evidence (#216)", async () => {
    const spec = writeSpec("receiver-owned-claim.spec.ts", PASSING_SPEC);
    const transport = new ReceiverKindTransport();
    transport.mode = "owned";
    transport.ownershipKind = "owned";
    transport.ownedPid = 999_999;
    transport.watchdogPid = 999_998;
    // An in-flight job at close leaves closure "unknown": the claim
    // settles unreconciled and keeps refusing — but now carries the
    // evidence a later generation can re-verify.
    transport.closureResult = { kind: "in-flight" };
    const gate = new RouteGate(
      record(route(ROUTE_RUNNER_RECEIVER_OWNED, "qualified")),
    );
    const summary = await run(options(spec, { transport, routeGate: gate }));
    expect(summary.results[0]?.cleanup?.status).toBe("failed");

    const claimsDir = join(dir, "claims", "transport-in-ae-receiver-owned");
    const files = readdirSync(claimsDir).filter((name) => name.endsWith(".json"));
    expect(files).toHaveLength(1);
    const marker = JSON.parse(
      readFileSync(join(claimsDir, files[0]!), "utf-8"),
    ) as {
      outcome?: string;
      ownedEvidence?: {
        ownedPids: number[];
        boundInstance: string | null;
        watchdogPid: number | null;
      };
    };
    expect(marker.outcome).toBe("unreconciled");
    expect(marker.ownedEvidence?.ownedPids).toEqual(
      expect.arrayContaining([999_999, 999_998]),
    );
    expect(marker.ownedEvidence?.watchdogPid).toBe(999_998);
    expect(marker.ownedEvidence?.boundInstance).toBe("receiver-test-instance");
  });

  it("keeps a held owned claim refusing while its owner generation is alive (#216)", async () => {
    // Same-process re-admission is the fail-closed case: the claim's
    // owner pid is this very process, so `pidProvenGone` can never prove
    // it dead and the hold stands — verified re-admission only applies
    // to a claim whose owner actually exited (covered at the store
    // level in pending.test.ts).
    const spec = writeSpec("receiver-owned-held.spec.ts", PASSING_SPEC);
    const transport = new ReceiverKindTransport();
    transport.mode = "owned";
    transport.ownershipKind = "owned";
    transport.ownedPid = 999_999;
    transport.closureResult = { kind: "in-flight" };
    const gate = new RouteGate(
      record(route(ROUTE_RUNNER_RECEIVER_OWNED, "qualified")),
    );
    await run(options(spec, { transport, routeGate: gate }));

    const spec2 = writeSpec("receiver-owned-held-retry.spec.ts", PASSING_SPEC);
    const retry = new ReceiverKindTransport();
    retry.mode = "owned";
    retry.ownershipKind = "owned";
    const second = await run(
      options(spec2, {
        transport: retry,
        // A fresh gate: the claim store, not this run's quarantine, is
        // what must refuse — the next CLI invocation gets a new gate.
        routeGate: new RouteGate(
          record(route(ROUTE_RUNNER_RECEIVER_OWNED, "qualified")),
        ),
      }),
    );
    expect(second.results[0]?.failure?.name).toBe("RouteAdmissionError");
    expect(second.results[0]?.failure?.admission?.reason).toContain(
      "unreconciled ownership",
    );
  });
});
