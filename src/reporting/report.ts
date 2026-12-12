/**
 * Human-readable run output.
 *
 * A failure has to name the operation that broke, not just the assertion. The
 * ae-a8n trace already knows, so the report surfaces the last operations ahead
 * of the stack rather than making the reader go find the trace file.
 */

import type { RunSummary, TestResult } from "../types.js";
import { countByStatus, hasFailures } from "../runner.js";

const SYMBOL: Record<TestResult["status"], string> = {
  passed: "✓",
  failed: "✗",
  "timed-out": "⏱",
  interrupted: "■",
  skipped: "-",
  blocked: "⊘",
};

export function formatResultLine(result: TestResult): string {
  const ms = `${result.durationMs}ms`;
  return `  ${SYMBOL[result.status]} ${result.title} (${ms})`;
}

export function formatFailure(result: TestResult): string {
  if (result.status === "blocked") {
    return ["", `  ${result.title}`, `    not run: ${result.blockedReason ?? "host state unknown"}`].join("\n");
  }
  if (result.failure === undefined) {
    return "";
  }
  const lines = [
    "",
    `  ${result.title}`,
    `    ${result.failure.name}: ${result.failure.message}`,
  ];
  if (result.cleanup?.status === "failed" && result.failure.phase !== "cleanup") {
    // The body's failure is the reason; the teardown failure still happened.
    lines.push(`    teardown also failed: ${result.cleanup.name}: ${result.cleanup.message}`);
  }
  if (result.failure.ownership !== undefined) {
    lines.push(
      `    host ownership: ${result.failure.ownership.kind} (${result.failure.ownership.evidence})`,
    );
  }
  if (result.failure.bodyStillRunning === true) {
    lines.push(
      "    the test body was still running when teardown began; it was not re-run or re-sent",
    );
  }
  if (result.failure.lastOperations.length > 0) {
    lines.push("    last operations:");
    for (const op of result.failure.lastOperations) {
      lines.push(`      ${op}`);
    }
  }
  if (result.failure.stack !== undefined) {
    lines.push(...indent(result.failure.stack.split("\n").slice(1, 6), "    "));
  }
  const artifacts = result.artifacts.filter((artifact) => artifact.kind !== "trace");
  if (artifacts.length > 0) {
    lines.push("    artifacts:");
    for (const artifact of artifacts) {
      lines.push(`      ${artifact.name} (${artifact.bytes} bytes)`);
    }
  }
  return lines.join("\n");
}

export function formatSummary(summary: RunSummary): string {
  const counts = countByStatus(summary.results);
  const parts = [
    `${counts.passed} passed`,
    `${counts.failed} failed`,
    `${counts["timed-out"]} timed out`,
    `${counts.interrupted} interrupted`,
    `${counts.skipped} skipped`,
    `${counts.blocked} blocked`,
  ];
  return [
    "",
    `${parts.join(", ")} in ${summary.durationMs}ms`,
    ...(summary.noTestsSelected === true ? ["no tests selected"] : []),
    `report: ${summary.reportPath}`,
    ...(summary.conformancePath === undefined
      ? []
      : [
          `conformance: ${summary.conformancePath} (${
            summary.conformanceOk === false ? "not ok" : "ok"
          })`,
        ]),
  ].join("\n");
}

export function formatRun(summary: RunSummary): string {
  const blocks = [""];
  for (const result of summary.results) {
    blocks.push(formatResultLine(result));
    const failure = formatFailure(result);
    if (failure !== "") {
      blocks.push(failure);
    }
  }
  blocks.push(formatSummary(summary));
  return blocks.join("\n");
}

export function exitCodeFor(summary: RunSummary): number {
  return hasFailures(summary.results) ||
    summary.conformanceOk === false ||
    summary.noTestsSelected === true
    ? 1
    : 0;
}

function indent(lines: readonly string[], prefix: string): string[] {
  return lines.map((line) => `${prefix}${line}`);
}
