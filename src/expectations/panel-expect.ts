/**
 * Panel assertions — the B-PANEL-TEST consumer slice (#152, parent #144,
 * program ae-a8n#337).
 *
 * `expectPanel(panel)` is the panel counterpart of `expectFrame(frame)`:
 * the same per-test snapshot namespace and the same honest-failure rules,
 * applied to the `ae-a8n` panel surface (`ae.panel(locator)` →
 * `measure`/`capture`). Two assertions:
 *
 *   - `toHaveSize` compares the OS-observed frame against the requested
 *     size. The tolerance is an explicit argument — never a hidden default
 *     that could absorb a real regression — and the failure names the
 *     measured frame, the request and the readback source so an OS-only
 *     geometry read is never mistaken for in-AE confirmation.
 *   - `toMatchSnapshot` compares the capture's *original* PNG against a
 *     baseline through the same `SnapshotStore` machinery renders use,
 *     but in a dedicated `gui` baseline namespace: a GUI capture and an
 *     AE render are different evidence channels and must never share a
 *     baseline file (consumer-capability-gates.md, "GUI capture と
 *     render baseline を混同しない").
 *
 * Failure classification is deliberate: a `measure`/`capture` refusal
 * (`PanelError` — unsupported platform, refused gate, unavailable
 * census, indeterminate act) is a *failed assertion that names the
 * reason*, never a pass and never a silent skip. "撮影不能は成功扱い
 * しない" is the contract; the thrown `AssertionError` carries the
 * upstream code so the report shows *why* the screenshot does not exist.
 *
 * Every successful `toMatchSnapshot` also records the capture's
 * provenance — operation id, vehicle, frame geometry, backing scale,
 * occlusion and leakage — as a `panel-captures/*.json` attachment, so a
 * reviewer can see *which* pixels were compared (DPI/theme/locale
 * differences surface as metadata, not as hidden tolerance).
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import type { PanelCapture, PanelMeasurement } from "@ido-bata/ae-a8n";

import { AssertionError } from "./expect.js";
import type { ImageComparisonOptions } from "../reporting/image.js";
import type { SnapshotStore } from "../reporting/snapshot.js";

/**
 * The structural slice of `ae-a8n`'s `Panel` these assertions need.
 * `Panel` satisfies this without adaptation; tests substitute fakes.
 */
export type PanelExpectationTarget = {
  measure(): Promise<PanelMeasurement>;
  capture(): Promise<PanelCapture>;
};

/** The provenance record written for every compared GUI capture. */
export type PanelCaptureProvenance = {
  readonly schema: "ae-test.panel-capture/v1";
  /** The snapshot name this capture was compared under, when any. */
  readonly snapshot: string | null;
  readonly operationId: string;
  readonly kind: PanelCapture["kind"];
  readonly vehicle: PanelCapture["vehicle"];
  readonly capturedAt: string;
  readonly geometry: PanelCapture["geometry"];
  readonly original: {
    readonly path: string;
    readonly sha256: string;
    readonly bytes: number;
    readonly pixelSize: PanelCapture["original"]["pixelSize"];
  };
};

export type PanelExpectationOptions = {
  readonly snapshots: SnapshotStore;
  /**
   * Called once per successful capture, before the pixel comparison, so
   * the evidence exists even when the comparison then fails. Receives the
   * provenance record; the runner wires it to `fixture.attach`.
   */
  readonly recordCapture?: (provenance: PanelCaptureProvenance) => unknown;
};

function describeError(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? `${error.name}(${code}): ${error.message}` : `${error.name}: ${error.message}`;
  }
  return String(error);
}

export class PanelExpectation {
  readonly #panel: PanelExpectationTarget;
  readonly #snapshots: SnapshotStore;
  readonly #recordCapture: PanelExpectationOptions["recordCapture"];

  constructor(panel: PanelExpectationTarget, options: PanelExpectationOptions) {
    this.#panel = panel;
    this.#snapshots = options.snapshots;
    this.#recordCapture = options.recordCapture;
  }

  /**
   * Asserts the panel's OS-observed frame matches `expected` within
   * `tolerancePx` (default 0 — exact). `measure()` is observe-class and
   * re-resolves the surface, so this asserts the *current* geometry, not
   * a remembered one.
   */
  async toHaveSize(
    expected: { readonly width: number; readonly height: number },
    options?: { readonly tolerancePx?: number },
  ): Promise<void> {
    const tolerance = options?.tolerancePx ?? 0;
    if (!Number.isFinite(tolerance) || tolerance < 0) {
      throw new AssertionError(`tolerancePx must be a non-negative finite number, received ${tolerance}`);
    }
    let measurement: PanelMeasurement;
    try {
      measurement = await this.#panel.measure();
    } catch (error) {
      throw new AssertionError(
        `panel measure failed — the size cannot be asserted: ${describeError(error)}`,
      );
    }
    const { width, height } = measurement.frame;
    const dw = Math.abs(width - expected.width);
    const dh = Math.abs(height - expected.height);
    if (dw <= tolerance && dh <= tolerance) {
      return;
    }
    throw new AssertionError(
      `panel size does not match.\n` +
        `  expected ${expected.width}×${expected.height} ± ${tolerance}px\n` +
        `  measured ${width}×${height} (Δ ${dw}×${dh})\n` +
        `  readbackSource: ${measurement.readbackSource}` +
        (measurement.readback === null
          ? ""
          : `, in-AE readback ${measurement.readback.width}×${measurement.readback.height}`),
    );
  }

  /**
   * Compares the panel's captured original against a stored baseline.
   * The baseline lives in the GUI namespace of this test's environment
   * (`<envKey>/gui/`), separate from render baselines by construction.
   * A missing baseline, an unreadable capture, or a refused `capture()`
   * all fail the test — none of them is a pass.
   */
  async toMatchSnapshot(
    name: string,
    options?: ImageComparisonOptions,
  ): Promise<void> {
    let capture: PanelCapture;
    try {
      capture = await this.#panel.capture();
    } catch (error) {
      throw new AssertionError(
        `panel capture failed — no screenshot exists to compare: ${describeError(error)}`,
      );
    }
    if (capture.kind !== "original" || capture.derived !== null) {
      throw new AssertionError(
        `panel capture ${capture.operationId} is not an untouched original ` +
          `(kind=${capture.kind}); snapshot comparison requires the original artifact`,
      );
    }

    const digest = this.#digest(capture);
    const provenance: PanelCaptureProvenance = {
      schema: "ae-test.panel-capture/v1",
      snapshot: name,
      operationId: capture.operationId,
      kind: capture.kind,
      vehicle: capture.vehicle,
      capturedAt: capture.capturedAt,
      geometry: capture.geometry,
      original: {
        path: capture.original.path,
        sha256: digest,
        bytes: capture.original.bytes,
        pixelSize: capture.original.pixelSize,
      },
    };
    if (this.#recordCapture !== undefined) {
      await this.#recordCapture(provenance);
    }

    const pixel = capture.original.pixelSize;
    await this.#snapshots.match(
      name,
      digest,
      {
        path: capture.original.path,
        frame: 0,
        width: pixel?.width ?? 0,
        height: pixel?.height ?? 0,
      },
      options,
    );
  }

  #digest(capture: PanelCapture): string {
    try {
      return createHash("sha256").update(readFileSync(capture.original.path)).digest("hex");
    } catch (error) {
      throw new AssertionError(
        `panel capture artifact could not be read: ${capture.original.path} ` +
          `(${error instanceof Error ? error.message : String(error)})`,
      );
    }
  }
}
