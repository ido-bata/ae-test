/**
 * Launch-rejection classification (issue #192).
 *
 * The fixture releases its route claim only when the rejection — plus
 * the transport evidence collected after it settled — proves no host
 * process exists. Unknown, unreadable and contradictory rejections
 * hold the claim: the route keeps refusing admission until permitted
 * management reconciles it. These tests pin both sides of that
 * boundary using the real public error classes and the diagnostic
 * codes a wrapped `AfterEffectsError` carries.
 */

import { describe, expect, it } from "vitest";

import {
  AfterEffectsError,
  AfterEffectsNotInstalledError,
  HostLeftRunningError,
  HostQuarantinedError,
  HostUnavailableError,
  ScriptNotSentError,
  TimeoutError,
} from "@ido-bata/ae-a8n";

import { launchRejectionMayHaveStartedHost } from "../src/recovery/launch-rejection.js";
import { FAKE_TRANSPORT_KIND } from "../src/types.js";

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

const PENDING_RECORD = {
  pid: 4242,
  startedAt: null,
  executable: "/fake/AfterFX",
  presentAtLastLookup: true,
  session: null,
};

describe("launchRejectionMayHaveStartedHost — hold classes", () => {
  it("holds on HostLeftRunningError — a spawned record exists", () => {
    expect(launchRejectionMayHaveStartedHost(leftRunning())).toBe(true);
    // Even transport evidence of no pending launch cannot override a
    // hold-class assertion: contradictory evidence holds.
    expect(
      launchRejectionMayHaveStartedHost(leftRunning(), { pendingLaunch: null }),
    ).toBe(true);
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
});

describe("launchRejectionMayHaveStartedHost — provable not-started", () => {
  it("releases on ae-a8n's argument-validation TypeError", () => {
    expect(launchRejectionMayHaveStartedHost(new TypeError("bad option"))).toBe(false);
  });

  it("releases on AfterEffectsNotInstalledError anywhere in the chain", () => {
    expect(
      launchRejectionMayHaveStartedHost(new AfterEffectsNotInstalledError(["/opt/ae"])),
    ).toBe(false);
    expect(
      launchRejectionMayHaveStartedHost(
        new Error("wrapped", { cause: new AfterEffectsNotInstalledError(["/opt/ae"]) }),
      ),
    ).toBe(false);
  });

  it("releases on the session.launch 'nothing was started' contract", () => {
    expect(
      launchRejectionMayHaveStartedHost(
        new AfterEffectsError("nothing was started", "session.launch"),
      ),
    ).toBe(false);
    // The same wording on another op is not the launch contract.
    expect(
      launchRejectionMayHaveStartedHost(
        new AfterEffectsError("nothing was started", "session.recover"),
      ),
    ).toBe(true);
  });

  it("releases when the transport attests no pending launch", () => {
    expect(
      launchRejectionMayHaveStartedHost(new Error("spawn failed"), {
        pendingLaunch: null,
      }),
    ).toBe(false);
  });

  it("releases for the in-process fake — it cannot leave a real host", () => {
    expect(
      launchRejectionMayHaveStartedHost(new Error("spawn failed"), {
        transportKind: FAKE_TRANSPORT_KIND,
      }),
    ).toBe(false);
    // A fake transport that kept a pending-launch record still holds:
    // the record is the transport's own started-or-unknown attestation.
    expect(
      launchRejectionMayHaveStartedHost(new Error("spawn failed"), {
        transportKind: FAKE_TRANSPORT_KIND,
        pendingLaunch: PENDING_RECORD,
      }),
    ).toBe(true);
  });
});

describe("launchRejectionMayHaveStartedHost — unproven stays held", () => {
  it("holds on an unknown rejection with no exonerating evidence", () => {
    // The audit counterexample: an unclassified rejection must not
    // release ownership — a host may exist that nobody reconciled.
    expect(launchRejectionMayHaveStartedHost(new Error("spawn failed"))).toBe(true);
    expect(
      launchRejectionMayHaveStartedHost(new Error("spawn failed"), {
        transportKind: "script-invocation",
      }),
    ).toBe(true);
    // pendingLaunch() unavailable (undefined) proves nothing either way.
    expect(
      launchRejectionMayHaveStartedHost(new Error("spawn failed"), {
        pendingLaunch: undefined,
      }),
    ).toBe(true);
  });

  it("holds on a pending-launch record beside a not-started claim", () => {
    expect(
      launchRejectionMayHaveStartedHost(new TypeError("bad option"), {
        pendingLaunch: PENDING_RECORD,
      }),
    ).toBe(true);
    expect(
      launchRejectionMayHaveStartedHost(
        new AfterEffectsError("nothing was started", "session.launch"),
        { pendingLaunch: PENDING_RECORD },
      ),
    ).toBe(true);
  });

  it("holds on unreadable rejections even with transport evidence", () => {
    for (const unreadable of [undefined, null, "boom", 42]) {
      expect(launchRejectionMayHaveStartedHost(unreadable)).toBe(true);
      expect(
        launchRejectionMayHaveStartedHost(unreadable, {
          pendingLaunch: null,
          transportKind: FAKE_TRANSPORT_KIND,
        }),
      ).toBe(true);
    }
  });

  it("does not trust a TypeError buried in a cause chain", () => {
    expect(
      launchRejectionMayHaveStartedHost(
        new Error("outer", { cause: new TypeError("inner") }),
      ),
    ).toBe(true);
  });

  it("walks a bounded cause chain and survives cycles", () => {
    const cyclic: { cause?: unknown } = {};
    cyclic.cause = cyclic;
    // A cyclic chain proves nothing: hold, not release.
    expect(launchRejectionMayHaveStartedHost(cyclic)).toBe(true);
    const deep = { cause: { cause: { cause: leftRunning() } } };
    expect(launchRejectionMayHaveStartedHost(deep)).toBe(true);
    const deepProof = {
      cause: { cause: { cause: new AfterEffectsNotInstalledError(["/opt/ae"]) } },
    };
    expect(launchRejectionMayHaveStartedHost(deepProof)).toBe(false);
  });
});
