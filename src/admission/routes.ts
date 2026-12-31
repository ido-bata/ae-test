/**
 * Debug-route admission records (issue #173, debug-execution hard-timeout
 * contract). A route record declares which execution routes this runner may
 * admit, what containment each one actually provides, and the evidence that
 * qualifies it. The record is data, not enforcement: `admitRoute` is the
 * gate, and the fixture refuses to launch a session when no qualified route
 * exists.
 *
 * Qualification is scoped honestly: a route is qualified only for the
 * containment it declares. Anything the record does not declare — detached
 * helpers, launchd/XPC escape, GUI backends, foreground input — is not
 * admitted by this runner at all.
 */

import { readFileSync } from "node:fs";

export type RouteQualification = "qualified" | "unqualified" | "unknown";

export type ExecutionRoute = {
  readonly id: string;
  /** Platforms this route applies to; "any" matches every platform. */
  readonly platform: NodeJS.Platform | "any";
  /**
   * Process architectures this route applies to ("x64", "arm64", ...).
   * Absent means every architecture. A qualification is only as wide as
   * its evidence: an unmeasured arch is refused, not inherited from a
   * sibling entry (ae-test #207).
   */
  readonly arch?: string;
  /** Code entrypoint that performs the admitted execution. */
  readonly entrypoint: string;
  /**
   * The containment actually enforced, stated without inflation. Process
   * groups do NOT contain setsid/launchd/XPC-detached descendants; that
   * limitation is part of the contract, not a bug to hide.
   */
  readonly containment: string;
  /** Deadline semantics: monotonic T (runner budget) and final D. */
  readonly deadline: string;
  /** What owns the spawned population and how it is identified. */
  readonly ownership: string;
  /** Qualification evidence reference (tests, real-host runs, issues). */
  readonly evidence: string;
  readonly qualification: RouteQualification;
  /** Why the route is not qualified; required when not "qualified". */
  readonly blockedReason?: string;
  /**
   * Structured hard-timeout contract declaration. Required on every
   * `qualified` route: `osProcess` states whether the route spawns an OS
   * process, and when it does `independentDeadline` (an enforcer that
   * survives runner death) and `nonEscapeContainment` (detached helpers
   * cannot escape the boundary) must both be true — a qualified
   * OS-process route that cannot show both is refused at admission.
   */
  readonly hardTimeout?: {
    readonly osProcess: boolean;
    readonly independentDeadline: boolean;
    readonly nonEscapeContainment: boolean;
  };
};

export type RouteRecord = {
  readonly version: 1;
  readonly routes: readonly ExecutionRoute[];
};

export type RouteAdmission =
  | { readonly admit: true; readonly route: ExecutionRoute }
  | { readonly admit: false; readonly reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const QUALIFICATIONS: readonly RouteQualification[] = [
  "qualified",
  "unqualified",
  "unknown",
];

/** Parses and validates a route record; throws on malformed input. */
export function parseRouteRecord(raw: string): RouteRecord {
  const json: unknown = JSON.parse(raw);
  if (!isRecord(json) || json["version"] !== 1 || !Array.isArray(json["routes"])) {
    throw new Error("route record must be {version: 1, routes: [...]}");
  }
  const routes: ExecutionRoute[] = [];
  for (const entry of json["routes"]) {
    if (
      !isRecord(entry) ||
      typeof entry["id"] !== "string" ||
      typeof entry["entrypoint"] !== "string" ||
      typeof entry["containment"] !== "string" ||
      typeof entry["deadline"] !== "string" ||
      typeof entry["ownership"] !== "string" ||
      typeof entry["evidence"] !== "string" ||
      typeof entry["qualification"] !== "string" ||
      !QUALIFICATIONS.includes(entry["qualification"] as RouteQualification)
    ) {
      throw new Error("route record contains a malformed route entry");
    }
    const platform = entry["platform"];
    if (platform !== "any" && typeof platform !== "string") {
      throw new Error(`route ${String(entry["id"])}: platform must be a string or "any"`);
    }
    const arch = entry["arch"];
    if (arch !== undefined && typeof arch !== "string") {
      throw new Error(`route ${String(entry["id"])}: arch must be a string`);
    }
    const hardTimeout = entry["hardTimeout"];
    if (
      hardTimeout !== undefined &&
      (!isRecord(hardTimeout) ||
        typeof hardTimeout["osProcess"] !== "boolean" ||
        typeof hardTimeout["independentDeadline"] !== "boolean" ||
        typeof hardTimeout["nonEscapeContainment"] !== "boolean")
    ) {
      throw new Error(
        `route ${String(entry["id"])}: hardTimeout must declare osProcess, independentDeadline and nonEscapeContainment booleans`,
      );
    }
    routes.push({
      id: entry["id"],
      platform: platform as ExecutionRoute["platform"],
      ...(typeof arch === "string" ? { arch } : {}),
      entrypoint: entry["entrypoint"],
      containment: entry["containment"],
      deadline: entry["deadline"],
      ownership: entry["ownership"],
      evidence: entry["evidence"],
      qualification: entry["qualification"] as RouteQualification,
      ...(typeof entry["blockedReason"] === "string"
        ? { blockedReason: entry["blockedReason"] }
        : {}),
      ...(hardTimeout === undefined
        ? {}
        : {
            hardTimeout: hardTimeout as NonNullable<ExecutionRoute["hardTimeout"]>,
          }),
    });
  }
  return { version: 1, routes };
}

export function loadRouteRecord(path: string): RouteRecord {
  return parseRouteRecord(readFileSync(path, "utf8"));
}

/**
 * How specifically an entry scopes the current host: a concrete platform
 * beats "any", a declared arch beats an undeclared one. The most specific
 * matching entry decides — a qualified generic entry must never override
 * a measured-unknown specific one.
 */
function specificity(route: ExecutionRoute): number {
  return (route.platform === "any" ? 0 : 1) + (route.arch === undefined ? 0 : 1);
}

/**
 * Decides whether `routeId` may execute on `platform`/`arch`. Fails
 * closed: a missing route, an "unknown"/"unqualified" qualification, an
 * ambiguous scope, or a platform/arch mismatch all refuse before
 * anything is launched.
 */
export function admitRoute(
  record: RouteRecord,
  platform: NodeJS.Platform,
  routeId: string,
  arch: string = process.arch,
): RouteAdmission {
  const matches = record.routes.filter(
    (entry) =>
      entry.id === routeId &&
      (entry.platform === "any" || entry.platform === platform) &&
      (entry.arch === undefined || entry.arch === arch),
  );
  if (matches.length === 0) {
    return {
      admit: false,
      reason: `no route record entry for "${routeId}" on ${platform}/${arch}`,
    };
  }
  const best = Math.max(...matches.map(specificity));
  const route = matches.filter((entry) => specificity(entry) === best);
  if (route.length !== 1) {
    return {
      admit: false,
      reason:
        `route "${routeId}" has ${route.length} equally specific record ` +
        `entries on ${platform}/${arch}; the scope is ambiguous`,
    };
  }
  const selected = route[0] as ExecutionRoute;
  if (selected.qualification !== "qualified") {
    return {
      admit: false,
      reason:
        `route "${routeId}" is ${selected.qualification} on ${platform}/${arch}` +
        (selected.blockedReason === undefined ? "" : `: ${selected.blockedReason}`),
    };
  }
  // A qualified route must carry the structured hard-timeout contract.
  // OS-process routes additionally must declare BOTH an independent
  // deadline enforcer and non-escape containment — a qualified claim
  // without them is refused here even if the record was hand-built and
  // never passed through parseRouteRecord.
  const ht = selected.hardTimeout;
  if (ht === undefined) {
    return {
      admit: false,
      reason: `route "${routeId}" is qualified but declares no hardTimeout contract`,
    };
  }
  if (
    ht.osProcess &&
    !(ht.independentDeadline && ht.nonEscapeContainment)
  ) {
    return {
      admit: false,
      reason:
        `route "${routeId}" is qualified for an OS-process workload but ` +
        `lacks the required contract: independentDeadline=${ht.independentDeadline}, ` +
        `nonEscapeContainment=${ht.nonEscapeContainment}`,
    };
  }
  return { admit: true, route: selected };
}
