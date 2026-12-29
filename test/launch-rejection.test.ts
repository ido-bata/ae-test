/**
 * Launch-rejection classification (issue #192, re-audit).
 *
 * The fixture releases its route claim only on positive proof that no
 * host process exists: an `AfterEffectsNotInstalledError` in a fully
 * audited cause chain, or the in-process fake transport kind. Every
 * weaker signal — `pendingLaunch() === null`, a top-level `TypeError`,
 * exception names, "nothing was started" wording, an unauditable cause
 * chain — holds the claim: the route keeps refusing admission until
 * permitted management reconciles it.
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

  it("holds on every HostUnavailableError — the type cannot fix the stage", () => {
    const classified = new HostUnavailableError("not ready", {
      phase: "extendscript-response",
      reason: "probe-failure",
      code: "probe-failure",
      detail: "denied",
    } as never);
    expect(launchRejectionMayHaveStartedHost(classified)).toBe(true);
    // The plain refusal is genuinely pre-spawn ("host script not
    // found"), but the same type also covers post-connect channel
    // refusals — without stage evidence it cannot release.
    expect(
      launchRejectionMayHaveStartedHost(new HostUnavailableError("no host script")),
    ).toBe(true);
  });
});

describe("launchRejectionMayHaveStartedHost — provable not-started", () => {
  it("releases on AfterEffectsNotInstalledError anywhere in a fully audited chain", () => {
    expect(
      launchRejectionMayHaveStartedHost(new AfterEffectsNotInstalledError(["/opt/ae"])),
    ).toBe(false);
    expect(
      launchRejectionMayHaveStartedHost(
        new Error("wrapped", { cause: new AfterEffectsNotInstalledError(["/opt/ae"]) }),
      ),
    ).toBe(false);
  });

  it("does not release on the exception name alone", () => {
    const lookalike = Object.assign(new Error("not installed?"), {
      name: "AfterEffectsNotInstalledError",
    });
    expect(launchRejectionMayHaveStartedHost(lookalike)).toBe(true);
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

describe("launchRejectionMayHaveStartedHost — weak signals hold", () => {
  it("holds on pendingLaunch() === null — null is ambiguous by contract", () => {
    // The transport returns null both when it started nothing AND when
    // ownership was proven: it is silence, not attestation.
    expect(
      launchRejectionMayHaveStartedHost(new Error("spawn failed"), {
        pendingLaunch: null,
      }),
    ).toBe(true);
  });

  it("holds on a top-level TypeError — the name cannot fix the stage", () => {
    expect(launchRejectionMayHaveStartedHost(new TypeError("bad option"))).toBe(true);
    // Even beside an attesting transport: null is not proof.
    expect(
      launchRejectionMayHaveStartedHost(new TypeError("bad option"), {
        pendingLaunch: null,
        transportKind: "script-invocation",
      }),
    ).toBe(true);
  });

  it("holds on 'nothing was started' wording — it is emitted post-bind too", () => {
    // ae-a8n throws this exact contract both before spawn (host script
    // header) and after a dispatcher session bound without a verified
    // extension set — a host may exist in the second case.
    expect(
      launchRejectionMayHaveStartedHost(
        new AfterEffectsError("nothing was started", "session.launch"),
      ),
    ).toBe(true);
    expect(
      launchRejectionMayHaveStartedHost(
        new AfterEffectsError(
          "the dispatcher session bound without a verified extension set; nothing was started",
          "session.launch",
        ),
      ),
    ).toBe(true);
  });

  it("holds on an unknown rejection with no exonerating evidence", () => {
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

  it("holds on a pending-launch record beside any not-started claim", () => {
    expect(
      launchRejectionMayHaveStartedHost(new TypeError("bad option"), {
        pendingLaunch: PENDING_RECORD,
      }),
    ).toBe(true);
    expect(
      launchRejectionMayHaveStartedHost(
        new AfterEffectsNotInstalledError(["/opt/ae"]),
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
});

describe("launchRejectionMayHaveStartedHost — cause-chain audit", () => {
  it("does not release on a TypeError buried in a cause chain", () => {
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

  it("does not release on a proof buried past the walk bound", () => {
    // Seventeen causes deep: the not-installed proof sits beyond the
    // audit bound, so the chain is unauditable and holds.
    let deep: Record<string, unknown> = {
      cause: new AfterEffectsNotInstalledError(["/opt/ae"]),
    };
    for (let i = 0; i < 20; i += 1) {
      deep = { cause: deep };
    }
    expect(launchRejectionMayHaveStartedHost(deep)).toBe(true);
  });

  it("does not release on a proof inside a cyclic chain", () => {
    // The proof node is visited, but its self-referencing cause makes
    // the chain unauditable — visited evidence cannot release.
    const proof = new AfterEffectsNotInstalledError(["/opt/ae"]);
    (proof as { cause?: unknown }).cause = proof;
    expect(launchRejectionMayHaveStartedHost(proof)).toBe(true);
  });
});
