/**
 * Workspace assertions (ae-test #155, upstream ae-a8n#345
 * `specs/workspace-editing` slice W1).
 *
 * `expectWorkspace(workspace)` wraps the `ae.workspace()` handle. The
 * upstream contract keeps three evidence channels separate: the
 * menu-bar checkmark (active-workspace identity), panel frames
 * (OS geometry + docked-pane state) and the read-only workspace XML
 * store — XML is inspection evidence, never a mutation channel. The
 * assertions here judge the operation proofs those channels produce:
 *
 *   - `toHaveSwitched(result)` — the Window > Workspace menu checkmark
 *     postcondition was observed (`checkConfirmed`), with frame/XML
 *     deltas reported but not required.
 *   - `toHaveArranged(result)` — the post-drag `verified` flag held and
 *     the before/after frame delta is reported.
 *   - `toHaveRestored(report)` — `verifyRestore` verdict is `"restored"`;
 *     `"unknown"` (unreadable checkmark) and `"mismatch"` fail with the
 *     per-section detail, never counted as a pass.
 *
 * `arrange`/`switchTo` are gated mutate-gui acts: refusals and
 * `unsupported` (the drag vehicle is not implemented upstream yet)
 * surface as `WorkspaceError`, which the spec sees as a failure — the
 * honest classification, not a silent skip.
 *
 * Verification level: `automated test` — proof-record assertions; real
 * workspace drags are the real-host lane.
 */
import type {
  DockedPaneLocator,
  WorkspaceArrangeRequest,
  WorkspaceMenuEntry,
  WorkspaceArrangeResult,
  WorkspaceMonitorReport,
  WorkspaceObservation,
  WorkspaceRestoreReport,
  WorkspaceSwitchResult,
} from "@ido-bata/ae-a8n";

import { AssertionError } from "./expect.js";

/** The `ae.workspace()` surface the assertions need. */
export type WorkspaceExpectationTarget = {
  observe(options?: { dockedPanes?: readonly DockedPaneLocator[] }): Promise<WorkspaceObservation>;
  listWorkspaces(): Promise<readonly WorkspaceMenuEntry[]>;
  switchTo(name: string): Promise<WorkspaceSwitchResult>;
  arrange(request: WorkspaceArrangeRequest): Promise<WorkspaceArrangeResult>;
  verifyRestore(
    expected: WorkspaceObservation,
    options?: { tolerance?: number },
  ): Promise<WorkspaceRestoreReport>;
  monitorReport(options?: {
    dockedPanes?: readonly DockedPaneLocator[];
  }): Promise<WorkspaceMonitorReport>;
};

export class WorkspaceExpectation {
  readonly #workspace: WorkspaceExpectationTarget;

  constructor(workspace: WorkspaceExpectationTarget) {
    this.#workspace = workspace;
  }

  observe(options?: { dockedPanes?: readonly DockedPaneLocator[] }): Promise<WorkspaceObservation> {
    return this.#workspace.observe(options);
  }

  listWorkspaces(): Promise<readonly WorkspaceMenuEntry[]> {
    return this.#workspace.listWorkspaces();
  }

  switchTo(name: string): Promise<WorkspaceSwitchResult> {
    return this.#workspace.switchTo(name);
  }

  arrange(request: WorkspaceArrangeRequest): Promise<WorkspaceArrangeResult> {
    return this.#workspace.arrange(request);
  }

  verifyRestore(
    expected: WorkspaceObservation,
    options?: { tolerance?: number },
  ): Promise<WorkspaceRestoreReport> {
    return this.#workspace.verifyRestore(expected, options);
  }

  monitorReport(options?: {
    dockedPanes?: readonly DockedPaneLocator[];
  }): Promise<WorkspaceMonitorReport> {
    return this.#workspace.monitorReport(options);
  }

  /**
   * Assert a workspace switch proved itself through the menu checkmark.
   * `framesChanged`/`xmlChanged` are reported in the failure but do not
   * gate — a same-layout switch legitimately moves nothing.
   */
  toHaveSwitched(result: WorkspaceSwitchResult): void {
    if (result.checkConfirmed) {
      return;
    }
    throw new AssertionError(
      `workspace switch to "${result.requested}" was not confirmed by the ` +
        `menu checkmark (activeAfter ${result.activeAfter.status}` +
        `${result.activeAfter.status === "resolved" ? ` "${result.activeAfter.item.title}"` : ""}, ` +
        `framesChanged ${result.framesChanged}, xmlChanged ${result.xmlChanged.length})`,
    );
  }

  /**
   * Assert an arrange proved its postcondition. `verified === false`
   * fails with the frame delta; `after === null` (panel became a docked
   * pane) is reported as the honest unresolvable shape.
   */
  toHaveArranged(result: WorkspaceArrangeResult): void {
    if (result.verified) {
      return;
    }
    const delta =
      result.frameDelta === null
        ? "no frame delta recorded"
        : `frame delta ${result.frameDelta.dx},${result.frameDelta.dy} ` +
          `${result.frameDelta.dWidth}x${result.frameDelta.dHeight}`;
    throw new AssertionError(
      `workspace arrange (${result.expectation.kind} expectation) was not verified ` +
        `(${delta}; after ${result.after === null ? "unresolvable (docked?)" : "resolved"})`,
    );
  }

  /**
   * Assert a restore verification reached `"restored"`. `"unknown"` and
   * `"mismatch"` both fail — an unreadable checkmark is never a match,
   * and the failure names which sections disagreed.
   */
  toHaveRestored(report: WorkspaceRestoreReport): void {
    if (report.verdict === "restored") {
      return;
    }
    const parts = [
      `activeNameMatches ${report.activeNameMatches ?? "unknown"}`,
      `frames ${report.frames.matched}/${report.frames.compared} matched`,
      report.xml === null
        ? "xml not compared"
        : `xml ${report.xml.unchanged}/${report.xml.checked} unchanged` +
          (report.xml.changed.length + report.xml.missing.length > 0
            ? ` (${report.xml.changed.length} changed, ${report.xml.missing.length} missing)`
            : ""),
    ];
    throw new AssertionError(
      `workspace restore verdict is "${report.verdict}" — ${parts.join("; ")}`,
    );
  }
}
