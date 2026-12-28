/**
 * Launch-rejection classification (issue #192).
 *
 * The fixture releases its route claim only when the rejection proves no
 * host process exists. These tests pin both sides of that boundary using
 * the real public error classes and the diagnostic codes a wrapped
 * `AfterEffectsError` carries.
 */

import { describe, expect, it } from "vitest";

import {
  AfterEffectsError,
  HostLeftRunningError,
  HostQuarantinedError,
  HostUnavailableError,
  ScriptNotSentError,
  TimeoutError,
} from "@ido-bata/ae-a8n";

import { launchRejectionMayHaveStartedHost } from "../src/recovery/launch-rejection.js";

function leftRunning(): HostLeftRunningError {
  return new HostLeftRunningError(
    {
      pid: 4242,
      startedAt: null,
      executable: "/fake/AfterFX",
      presentAtLastLookup: true,
      session: null,
    },
    new Error("probe denied"),
  );
}

describe("launchRejectionMayHaveStartedHost", () => {
  it("holds on HostLeftRunningError — a spawned record exists", () => {
    expect(launchRejectionMayHaveStartedHost(leftRunning())).toBe(true);
  });

  it("holds through the public AfterEffectsError wrapper and its code", () => {
    const wrapped = new AfterEffectsError("launch failed", "session.launch", {
      cause: leftRunning(),
      code: "A8N-AE-005",
    });
    expect(launchRejectionMayHaveStartedHost(wrapped)).toBe(true);
  });

  it("holds on the diagnostic code alone — a duplicate module instance still classifies", () => {
    const foreign = Object.assign(new Error("wrapped elsewhere"), {
      code: "A8N-AE-005",
    });
    expect(launchRejectionMayHaveStartedHost(foreign)).toBe(true);
    expect(
      launchRejectionMayHaveStartedHost(
        Object.assign(new Error("nested"), { cause: foreign }),
      ),
    ).toBe(true);
  });

  it("holds on HostQuarantinedError and its code", () => {
    expect(
      launchRejectionMayHaveStartedHost(new HostQuarantinedError("modal")),
    ).toBe(true);
    expect(
      launchRejectionMayHaveStartedHost(
        Object.assign(new Error("x"), { code: "A8N-SEC-001" }),
      ),
    ).toBe(true);
  });

  it("holds on TimeoutError — the wait was cut with the host unproven", () => {
    expect(
      launchRejectionMayHaveStartedHost(new TimeoutError("session.launch", 1000)),
    ).toBe(true);
  });

  it("holds on ScriptNotSentError — dispatch state was never resolved", () => {
    expect(
      launchRejectionMayHaveStartedHost(new ScriptNotSentError("no transport")),
    ).toBe(true);
  });

  it("holds on a readiness-classified HostUnavailableError only", () => {
    const classified = new HostUnavailableError("not ready", {
      phase: "extendscript-response",
      reason: "probe-failure",
      code: "probe-failure",
      detail: "denied",
    } as never);
    expect(launchRejectionMayHaveStartedHost(classified)).toBe(true);
    // The plain refusal — host script missing, nothing spawned — releases.
    expect(
      launchRejectionMayHaveStartedHost(new HostUnavailableError("no host script")),
    ).toBe(false);
  });

  it("releases on provable pre-spawn refusals", () => {
    expect(launchRejectionMayHaveStartedHost(new TypeError("bad option"))).toBe(false);
    expect(launchRejectionMayHaveStartedHost(new Error("spawn failed"))).toBe(false);
    expect(
      launchRejectionMayHaveStartedHost(
        new AfterEffectsError("nothing was started", "session.launch"),
      ),
    ).toBe(false);
    expect(launchRejectionMayHaveStartedHost(undefined)).toBe(false);
    expect(launchRejectionMayHaveStartedHost(null)).toBe(false);
  });

  it("walks a bounded cause chain and survives cycles", () => {
    const cyclic: { cause?: unknown } = {};
    cyclic.cause = cyclic;
    expect(launchRejectionMayHaveStartedHost(cyclic)).toBe(false);
    const deep = { cause: { cause: { cause: leftRunning() } } };
    expect(launchRejectionMayHaveStartedHost(deep)).toBe(true);
  });
});
