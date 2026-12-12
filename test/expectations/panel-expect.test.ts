/**
 * `expectPanel` contract tests (#152): size assertion, GUI snapshot
 * namespace separation, capture provenance recording, and the
 * failure-not-pass rule for refused/unavailable panel operations.
 *
 * Everything here runs against fakes — the panel surface is a structural
 * stub, the snapshot store is real but tmpdir-scoped. Real-host panel
 * evidence is a separate lane (issue #153).
 */

import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { encodePng } from "@ido-bata/ae-a8n/testing";
import type { PanelCapture, PanelMeasurement } from "@ido-bata/ae-a8n";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AssertionError, PanelExpectation, SnapshotStore } from "../../dist/index.js";
import type { PanelExpectationTarget } from "../../dist/index.js";
import type { PanelCaptureProvenance } from "../../dist/index.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ae-test-panel-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writePng(name: string, changedPixel?: readonly [number, number, number]): string {
  const path = join(dir, name);
  writeFileSync(
    path,
    encodePng(2, 2, (x, y) => {
      if (changedPixel !== undefined && x === 1 && y === 1) {
        return changedPixel;
      }
      return [10, 20, 30];
    }),
  );
  return path;
}

function measurement(width: number, height: number): PanelMeasurement {
  return {
    target: {
      pid: 1,
      surface: {
        kind: "window",
        windowIndex: 1,
        windowNumber: 7,
        locator: { title: "Panel" },
        frame: { x: 0, y: 0, width, height },
        attribution: "owned",
      },
    },
    frame: { x: 10, y: 20, width, height },
    readback: null,
    readbackSource: "os-only",
    matchesRequested: null,
    observedAt: "2026-12-03T00:00:00.000Z",
  } as PanelMeasurement;
}

function capture(path: string): PanelCapture {
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch {
    bytes = Buffer.alloc(0);
  }
  return {
    kind: "original",
    operationId: "op-1",
    vehicle: "window",
    target: measurement(2, 2).target,
    capturedAt: "2026-12-03T00:00:00.000Z",
    geometry: {
      frame: { x: 10, y: 20, width: 2, height: 2 },
      coordinateSpace: "points-top-left",
      backingScale: 2,
      occlusion: "none",
      leakage: "region",
    },
    original: {
      path,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      bytes: bytes.length,
      pixelSize: { width: 2, height: 2 },
    },
    derived: null,
  };
}

function panel(overrides: Partial<PanelExpectationTarget> = {}): PanelExpectationTarget {
  return {
    measure: () => Promise.resolve(measurement(320, 240)),
    capture: () => Promise.resolve(capture(writePng("panel.png"))),
    ...overrides,
  };
}

function guiSnapshots(update: boolean): SnapshotStore {
  return new SnapshotStore({
    dir: join(dir, "env", "gui"),
    testId: "panel",
    update,
    artifactDir: join(dir, "out", "gui"),
  });
}

describe("expectPanel.toHaveSize", () => {
  it("passes when the measured frame matches exactly", async () => {
    await new PanelExpectation(panel(), { snapshots: guiSnapshots(false) }).toHaveSize({
      width: 320,
      height: 240,
    });
  });

  it("passes within an explicit tolerance and fails outside it", async () => {
    const expectation = new PanelExpectation(panel(), { snapshots: guiSnapshots(false) });
    await expectation.toHaveSize({ width: 322, height: 238 }, { tolerancePx: 2 });
    await expect(
      expectation.toHaveSize({ width: 322, height: 238 }, { tolerancePx: 1 }),
    ).rejects.toThrow(AssertionError);
  });

  it("fails with the measured frame and readback source on mismatch", async () => {
    await expect(
      new PanelExpectation(panel(), { snapshots: guiSnapshots(false) }).toHaveSize({
        width: 100,
        height: 100,
      }),
    ).rejects.toThrow(/measured 320×240.*readbackSource: os-only/s);
  });

  it("fails — never passes — when measure() refuses", async () => {
    const refusing = panel({
      measure: () => Promise.reject(new Error("PanelError(unavailable): no owned target")),
    });
    await expect(
      new PanelExpectation(refusing, { snapshots: guiSnapshots(false) }).toHaveSize({
        width: 320,
        height: 240,
      }),
    ).rejects.toThrow(/panel measure failed.*unavailable/);
  });
});

describe("expectPanel.toMatchSnapshot", () => {
  it("records a new baseline under the gui namespace and passes on rerun", async () => {
    const store = guiSnapshots(true);
    const png = writePng("panel.png");
    const target = panel({ capture: () => Promise.resolve(capture(png)) });
    await new PanelExpectation(target, { snapshots: store }).toMatchSnapshot("panel-main");

    // The baseline must live under the gui dir, not a render namespace.
    expect(existsSync(join(dir, "env", "gui", "panel_panel_main.sha256"))).toBe(true);

    const verify = new PanelExpectation(target, { snapshots: guiSnapshots(false) });
    await verify.toMatchSnapshot("panel-main");
  });

  it("fails with diff evidence when the capture pixels differ", async () => {
    const pngA = writePng("a.png");
    const pngB = writePng("b.png", [200, 100, 50]);
    const store = guiSnapshots(true);
    await new PanelExpectation(panel({ capture: () => Promise.resolve(capture(pngA)) }), {
      snapshots: store,
    }).toMatchSnapshot("panel-main");

    const verify = new PanelExpectation(panel({ capture: () => Promise.resolve(capture(pngB)) }), {
      snapshots: guiSnapshots(false),
    });
    await expect(verify.toMatchSnapshot("panel-main", { threshold: 0 })).rejects.toThrow(
      AssertionError,
    );
    // Diff evidence lands under the gui artifact dir.
    expect(existsSync(join(dir, "out", "gui", "diffs"))).toBe(true);
  });

  it("fails when no baseline exists instead of passing", async () => {
    const png = writePng("panel.png");
    await expect(
      new PanelExpectation(panel({ capture: () => Promise.resolve(capture(png)) }), {
        snapshots: guiSnapshots(false),
      }).toMatchSnapshot("missing"),
    ).rejects.toThrow(/no snapshot baseline/);
  });

  it("fails — never passes — when capture() refuses or is unavailable", async () => {
    const refused = panel({
      capture: () => Promise.reject(new Error("PanelError(refused): gate closed")),
    });
    await expect(
      new PanelExpectation(refused, { snapshots: guiSnapshots(false) }).toMatchSnapshot("x"),
    ).rejects.toThrow(/panel capture failed.*refused/);
  });

  it("fails when the capture artifact cannot be read", async () => {
    const ghost = capture(join(dir, "does-not-exist.png"));
    const target = panel({ capture: () => Promise.resolve(ghost) });
    await expect(
      new PanelExpectation(target, { snapshots: guiSnapshots(true) }).toMatchSnapshot("x"),
    ).rejects.toThrow(/could not be read/);
  });

  it("records capture provenance before comparing, even on mismatch", async () => {
    const records: PanelCaptureProvenance[] = [];
    const pngA = writePng("a.png");
    const pngB = writePng("b.png", [1, 2, 3]);
    const store = guiSnapshots(true);
    await new PanelExpectation(panel({ capture: () => Promise.resolve(capture(pngA)) }), {
      snapshots: store,
    }).toMatchSnapshot("panel-main");

    const verify = new PanelExpectation(panel({ capture: () => Promise.resolve(capture(pngB)) }), {
      snapshots: guiSnapshots(false),
      recordCapture: (p) => {
        records.push(p);
      },
    });
    await expect(verify.toMatchSnapshot("panel-main")).rejects.toThrow(AssertionError);
    expect(records).toHaveLength(1);
    expect(records[0]?.schema).toBe("ae-test.panel-capture/v1");
    expect(records[0]?.snapshot).toBe("panel-main");
    expect(records[0]?.vehicle).toBe("window");
    expect(records[0]?.geometry.backingScale).toBe(2);
    expect(records[0]?.original.sha256).toMatch(/^[0-9a-f]{64}$/);
  });
});
