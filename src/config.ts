/**
 * Project configuration and spec discovery.
 *
 * A consumer project can carry one `ae-test.config.json` at its root instead of
 * repeating the same flags on every invocation. The file is JSON on purpose:
 * it loads under plain Node on every supported platform with no TypeScript
 * loader and no dependency, and `AeTestConfig` is the typed contract.
 *
 * Precedence is per option: CLI flag > config file > built-in default. Paths
 * inside the config are relative to the config file's own directory, so a
 * `--config` pointing elsewhere still resolves against the project it
 * describes.
 */

import { existsSync, globSync, readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";

import type { LaunchOptions } from "@ido-bata/ae-a8n";

export const CONFIG_FILE_NAME = "ae-test.config.json";

/**
 * Spec patterns used when neither positional files, `--spec`, nor
 * `config.specs` select anything. `.spec.` is the convention; `.test.` files
 * are deliberately not picked up — they are this repository's own harness
 * tests, not a consumer's suite.
 */
export const DEFAULT_SPEC_PATTERNS: readonly string[] = [
  "**/*.spec.ts",
  "**/*.spec.js",
  "**/*.spec.mjs",
];

export type AeTestHost = "real" | "fake";

/**
 * In-AE receiver transport selection (ae-test #207). Mirrors the CLI
 * `--receiver-*` flags; every field is forwarded to
 * `InAeReceiverTransport` unchanged. `ownedInstance` is the explicit
 * owned-route selection — it spawns and owns a dedicated After Effects
 * and is never implied by the attached defaults.
 */
export type AeTestReceiverConfig = {
  readonly ownedInstance?: boolean;
  readonly channelDir?: string;
  readonly instance?: string;
  readonly aeVersion?: string;
  readonly pluginArtifact?: string;
};

/**
 * Suite circuit-breaker overrides (Issue #149). Each field replaces the
 * corresponding DEFAULT_CIRCUIT_BREAKER_LIMITS value; absent fields keep
 * their defaults. The decision model itself lives in circuit-breaker.ts —
 * this is only the configuration boundary.
 */
export type AeTestCircuitBreakerConfig = {
  readonly maxConsecutiveEnvDamage?: number;
  readonly maxTotalRecoveries?: number;
  readonly totalRecoveryTimeBudgetMs?: number;
  readonly minRemainingDeadlineMs?: number;
};

export type AeTestConfig = {
  /** Glob patterns selecting spec files, relative to the config file. */
  readonly specs?: readonly string[];
  readonly projectsDir?: string;
  readonly resultsDir?: string;
  readonly baselineDir?: string;
  readonly timeoutMs?: number;
  readonly specLoadTimeoutMs?: number;
  readonly grep?: string;
  readonly capabilities?: readonly string[];
  /**
   * Which host the suite runs against. There is no implicit fake: absent
   * means "real", exactly like the CLI without `--fake-host`.
   */
  readonly host?: AeTestHost;
  readonly hostScript?: string;
  readonly installDir?: string;
  readonly hostEnv?: Readonly<Record<string, string>>;
  /**
   * Session authorization grant forwarded to `AfterEffects.launch`
   * unchanged — the caller's recorded consent for privileged operations on
   * attached routes (ae-a8n #145). Shape is validated here; scope semantics
   * are ae-a8n's.
   */
  readonly authorization?: LaunchOptions["authorization"];
  readonly receiver?: AeTestReceiverConfig;
  readonly circuitBreaker?: AeTestCircuitBreakerConfig;
};

export type LoadedConfig = {
  /** Absolute path of the file that was loaded. */
  readonly path: string;
  /** Directory the config's relative paths resolve against. */
  readonly dir: string;
  readonly config: AeTestConfig;
};

/** A config file that cannot be used. Always a setup error (exit 2). */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

/** The config file in `cwd`, when the project has one. */
export function findConfigFile(cwd: string = process.cwd()): string | undefined {
  const candidate = resolve(cwd, CONFIG_FILE_NAME);
  return existsSync(candidate) ? candidate : undefined;
}

/** Reads and validates a config file. Throws ConfigError on any problem. */
export function loadConfigFile(path: string): LoadedConfig {
  const absolute = resolve(path);
  let raw: string;
  try {
    raw = readFileSync(absolute, "utf-8");
  } catch (error) {
    throw new ConfigError(
      `cannot read config ${absolute}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new ConfigError(
      `config ${absolute} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return { path: absolute, dir: dirname(absolute), config: validateConfig(parsed, absolute) };
}

const KNOWN_KEYS = new Set([
  "specs",
  "projectsDir",
  "resultsDir",
  "baselineDir",
  "timeoutMs",
  "specLoadTimeoutMs",
  "grep",
  "capabilities",
  "host",
  "hostScript",
  "installDir",
  "hostEnv",
  "authorization",
  "receiver",
  "circuitBreaker",
]);

function validateConfig(raw: unknown, path: string): AeTestConfig {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ConfigError(`config ${path} must contain a JSON object`);
  }
  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!KNOWN_KEYS.has(key)) {
      throw new ConfigError(
        `config ${path} has unknown key "${key}". ` +
          `Known keys: ${[...KNOWN_KEYS].sort().join(", ")}`,
      );
    }
  }

  const config: { -readonly [K in keyof AeTestConfig]?: AeTestConfig[K] | undefined } = {};
  const set = <K extends keyof AeTestConfig>(key: K, value: AeTestConfig[K] | undefined): void => {
    if (value !== undefined) {
      config[key] = value;
    }
  };

  set("specs", stringList(record.specs, "specs", path));
  set("capabilities", stringList(record.capabilities, "capabilities", path));
  set("projectsDir", stringValue(record.projectsDir, "projectsDir", path));
  set("resultsDir", stringValue(record.resultsDir, "resultsDir", path));
  set("baselineDir", stringValue(record.baselineDir, "baselineDir", path));
  set("grep", stringValue(record.grep, "grep", path));
  set("hostScript", stringValue(record.hostScript, "hostScript", path));
  set("installDir", stringValue(record.installDir, "installDir", path));

  if (record.timeoutMs !== undefined) {
    if (
      typeof record.timeoutMs !== "number" ||
      !Number.isFinite(record.timeoutMs) ||
      record.timeoutMs <= 0
    ) {
      throw new ConfigError(`config ${path}: "timeoutMs" must be a positive number`);
    }
    config.timeoutMs = record.timeoutMs;
  }

  if (record.specLoadTimeoutMs !== undefined) {
    if (
      typeof record.specLoadTimeoutMs !== "number" ||
      !Number.isFinite(record.specLoadTimeoutMs) ||
      record.specLoadTimeoutMs <= 0
    ) {
      throw new ConfigError(
        `config ${path}: "specLoadTimeoutMs" must be a positive number`,
      );
    }
    config.specLoadTimeoutMs = record.specLoadTimeoutMs;
  }

  if (record.host !== undefined) {
    if (record.host !== "real" && record.host !== "fake") {
      throw new ConfigError(`config ${path}: "host" must be "real" or "fake"`);
    }
    config.host = record.host;
  }

  if (record.hostEnv !== undefined) {
    const env = record.hostEnv;
    if (typeof env !== "object" || env === null || Array.isArray(env)) {
      throw new ConfigError(`config ${path}: "hostEnv" must be an object of strings`);
    }
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(env as Record<string, unknown>)) {
      if (typeof value !== "string") {
        throw new ConfigError(
          `config ${path}: "hostEnv.${key}" must be a string, received ${typeof value}`,
        );
      }
      out[key] = value;
    }
    config.hostEnv = out;
  }

  if (record.authorization !== undefined) {
    config.authorization = validateAuthorization(record.authorization, path);
  }

  if (record.receiver !== undefined) {
    config.receiver = validateReceiver(record.receiver, path);
  }

  if (record.circuitBreaker !== undefined) {
    config.circuitBreaker = validateCircuitBreaker(record.circuitBreaker, path);
  }

  // `set` only assigns defined values, so the result satisfies AeTestConfig;
  // the wider property types above are what let the assignments typecheck.
  return config as AeTestConfig;
}

const AUTHORIZATION_SCOPES = ["extensionMethods", "hostEnv", "menuCommands"] as const;

function validateAuthorization(
  raw: unknown,
  path: string,
): NonNullable<LaunchOptions["authorization"]> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ConfigError(`config ${path}: "authorization" must be an object`);
  }
  const record = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (!(AUTHORIZATION_SCOPES as readonly string[]).includes(key)) {
      throw new ConfigError(
        `config ${path}: "authorization.${key}" is not a grant scope; ` +
          `known scopes: ${AUTHORIZATION_SCOPES.join(", ")}`,
      );
    }
    if (key === "extensionMethods") {
      const valid =
        typeof value === "boolean" ||
        (Array.isArray(value) &&
          value.every((name) => typeof name === "string" && name.length > 0));
      if (!valid) {
        throw new ConfigError(
          `config ${path}: "authorization.extensionMethods" must be true, false, or a list of method names`,
        );
      }
    } else if (typeof value !== "boolean") {
      throw new ConfigError(`config ${path}: "authorization.${key}" must be a boolean`);
    }
    out[key] = value;
  }
  return out;
}

const RECEIVER_KEYS = new Set([
  "ownedInstance",
  "channelDir",
  "instance",
  "aeVersion",
  "pluginArtifact",
]);

function validateReceiver(
  raw: unknown,
  path: string,
): AeTestReceiverConfig {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ConfigError(`config ${path}: "receiver" must be an object`);
  }
  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!RECEIVER_KEYS.has(key)) {
      throw new ConfigError(
        `config ${path}: "receiver" has unknown key "${key}". ` +
          `Known keys: ${[...RECEIVER_KEYS].sort().join(", ")}`,
      );
    }
  }
  const out: { -readonly [K in keyof AeTestReceiverConfig]?: AeTestReceiverConfig[K] } = {};
  if (record.ownedInstance !== undefined) {
    if (typeof record.ownedInstance !== "boolean") {
      throw new ConfigError(
        `config ${path}: "receiver.ownedInstance" must be a boolean`,
      );
    }
    out.ownedInstance = record.ownedInstance;
  }
  for (const key of ["channelDir", "instance", "aeVersion", "pluginArtifact"] as const) {
    const value = record[key];
    if (value !== undefined) {
      if (typeof value !== "string" || value.length === 0) {
        throw new ConfigError(
          `config ${path}: "receiver.${key}" must be a non-empty string`,
        );
      }
      out[key] = value;
    }
  }
  return out;
}

const CIRCUIT_BREAKER_KEYS = new Set([
  "maxConsecutiveEnvDamage",
  "maxTotalRecoveries",
  "totalRecoveryTimeBudgetMs",
  "minRemainingDeadlineMs",
]);

function validateCircuitBreaker(
  raw: unknown,
  path: string,
): AeTestCircuitBreakerConfig {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ConfigError(`config ${path}: "circuitBreaker" must be an object`);
  }
  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!CIRCUIT_BREAKER_KEYS.has(key)) {
      throw new ConfigError(
        `config ${path}: "circuitBreaker" has unknown key "${key}". ` +
          `Known keys: ${[...CIRCUIT_BREAKER_KEYS].sort().join(", ")}`,
      );
    }
    const value = record[key];
    const minimum = key === "minRemainingDeadlineMs" ? 0 : Number.MIN_VALUE;
    if (typeof value !== "number" || !Number.isFinite(value) || value < minimum) {
      throw new ConfigError(
        `config ${path}: "circuitBreaker.${key}" must be a ${
          key === "minRemainingDeadlineMs" ? "non-negative" : "positive"
        } number`,
      );
    }
  }
  return record;
}

function stringValue(value: unknown, key: string, path: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string" || value.length === 0) {
    throw new ConfigError(`config ${path}: "${key}" must be a non-empty string`);
  }
  return value;
}

function stringList(value: unknown, key: string, path: string): readonly string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (
    !Array.isArray(value) ||
    value.some((entry) => typeof entry !== "string" || entry.length === 0)
  ) {
    throw new ConfigError(`config ${path}: "${key}" must be a list of non-empty strings`);
  }
  return value as readonly string[];
}

/**
 * Expands spec patterns into absolute spec file paths.
 *
 * `baseDir` is the directory the patterns are relative to — the config file's
 * directory for `config.specs`, the working directory for `--spec` and the
 * defaults. Results are sorted and deduplicated so the run order does not
 * depend on filesystem enumeration order. `node_modules` and dot-directories
 * are never descended into.
 */
export function discoverSpecs(patterns: readonly string[], baseDir: string): string[] {
  const found = new Set<string>();
  for (const pattern of patterns) {
    for (const match of globSync(pattern, { cwd: baseDir })) {
      // The match is relative to baseDir, so its segments — not the absolute
      // path's — decide whether it sits under node_modules or a dot-directory.
      const segments = match.split(/[\\/]+/);
      if (segments.some((segment) => segment === "node_modules" || segment.startsWith("."))) {
        continue;
      }
      const absolute = resolve(baseDir, match);
      try {
        if (statSync(absolute).isFile()) {
          found.add(absolute);
        }
      } catch {
        // A match that vanished between glob and stat is not a spec.
      }
    }
  }
  return [...found].sort();
}
