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
    routes.push({
      id: entry["id"],
      platform: platform as ExecutionRoute["platform"],
      entrypoint: entry["entrypoint"],
      containment: entry["containment"],
      deadline: entry["deadline"],
      ownership: entry["ownership"],
      evidence: entry["evidence"],
      qualification: entry["qualification"] as RouteQualification,
      ...(typeof entry["blockedReason"] === "string"
        ? { blockedReason: entry["blockedReason"] }
        : {}),
    });
  }
  return { version: 1, routes };
}

export function loadRouteRecord(path: string): RouteRecord {
  return parseRouteRecord(readFileSync(path, "utf8"));
}

/**
 * Decides whether `routeId` may execute on `platform`. Fails closed: a
 * missing route, an "unknown"/"unqualified" qualification, or a platform
 * mismatch all refuse before anything is launched.
 */
export function admitRoute(
  record: RouteRecord,
  platform: NodeJS.Platform,
  routeId: string,
): RouteAdmission {
  const route = record.routes.find(
    (entry) => entry.id === routeId && (entry.platform === "any" || entry.platform === platform),
  );
  if (route === undefined) {
    return {
      admit: false,
      reason: `no route record entry for "${routeId}" on ${platform}`,
    };
  }
  if (route.qualification !== "qualified") {
    return {
      admit: false,
      reason:
        `route "${routeId}" is ${route.qualification} on ${platform}` +
        (route.blockedReason === undefined ? "" : `: ${route.blockedReason}`),
    };
  }
  return { admit: true, route };
}
