/**
 * Workspace assertion contract tests (#155): switch/arrange/restore
 * proofs judged on the recorded evidence — checkmark, frame delta,
 * restore verdict — with unknown/mismatch never counting as pass.
 * Structural stubs; real workspace drags are the real-host lane.
 */

import type {
  WorkspaceArrangeResult,
  WorkspaceObservation,
  WorkspaceRestoreReport,
  WorkspaceSwitchResult,
} from "@ido-bata/ae-a8n";
import { describe, expect, it } from "vitest";

import { WorkspaceExpectation } from "../../dist/index.js";
import type { WorkspaceExpectationTarget } from "../../dist/index.js";

const stub: WorkspaceExpectationTarget = {
  observe: () => Promise.reject(new Error("unused")),
  listWorkspaces: () => Promise.resolve([]),
  switchTo: () => Promise.reject(new Error("unused")),
  arrange: () => Promise.reject(new Error("unused")),
  verifyRestore: () => Promise.reject(new Error("unused")),
  monitorReport: () => Promise.reject(new Error("unused")),
};

const OBS = { pid: 1 } as unknown as WorkspaceObservation;

function switched(overrides?: Partial<WorkspaceSwitchResult>): WorkspaceSwitchResult {
  return {
    requested: "Standard",
    before: OBS,
    after: OBS,
    activeAfter: { status: "resolved", target: {} as never, item: { title: "Standard" } as never },
    checkConfirmed: true,
    framesChanged: false,
    xmlChanged: [],
    invokedAt: "t0",
    verifiedAt: "t1",
    ...overrides,
  };
}

function arranged(overrides?: Partial<WorkspaceArrangeResult>): WorkspaceArrangeResult {
  return {
    request: { panel: {}, destination: { kind: "float" } } as never,
    expectation: { kind: "frame", frame: { x: 0, y: 0, width: 100, height: 100 } },
    before: {} as never,
    after: {} as never,
    verified: true,
    frameDelta: { dx: 10, dy: 0, dWidth: 0, dHeight: 0 },
    observedAt: "t",
    ...overrides,
  };
}

function restored(overrides?: Partial<WorkspaceRestoreReport>): WorkspaceRestoreReport {
  return {
    expected: OBS,
    current: OBS,
    activeNameMatches: true,
    frames: { compared: 2, matched: 2, mismatches: [] },
    framesRestored: true,
    xml: { checked: 1, unchanged: 1, changed: [], missing: [] },
    verdict: "restored",
    observedAt: "t",
    ...overrides,
  };
}

describe("WorkspaceExpectation", () => {
  const exp = new WorkspaceExpectation(stub);

  it("accepts a checkmark-confirmed switch and rejects unconfirmed ones", () => {
    exp.toHaveSwitched(switched());
    expect(() =>
      exp.toHaveSwitched(switched({ checkConfirmed: false, framesChanged: true })),
    ).toThrow(/was not confirmed by the menu checkmark/);
  });

  it("accepts a verified arrange and reports the delta on failure", () => {
    exp.toHaveArranged(arranged());
    expect(() =>
      exp.toHaveArranged(arranged({ verified: false, after: null, frameDelta: null })),
    ).toThrow(/was not verified \(no frame delta recorded; after unresolvable/);
  });

  it("requires verdict restored — unknown and mismatch both fail with section detail", () => {
    exp.toHaveRestored(restored());
    expect(() => exp.toHaveRestored(restored({ verdict: "unknown", activeNameMatches: null }))).toThrow(
      /verdict is "unknown"/,
    );
    expect(() =>
      exp.toHaveRestored(
        restored({
          verdict: "mismatch",
          frames: { compared: 2, matched: 1, mismatches: [{} as never] },
          xml: { checked: 1, unchanged: 0, changed: ["ws.xml"], missing: [] },
        }),
      ),
    ).toThrow(/1 changed/);
  });
});
