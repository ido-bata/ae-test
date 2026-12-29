/**
 * Test registration.
 *
 * Deliberately small: tests are declared as a side effect of importing a file,
 * and the runner imports the files and then reads the registry. No globbing,
 * no config file, no watcher — those are the CLI's problem, not the core's.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { realpathSync } from "node:fs";
import { relative, resolve } from "node:path";

import type { ConformanceExpectation, TestDeclaration, TestFn } from "./types.js";

export const DEFAULT_TIMEOUT_MS = 60_000;

let sequence = 0;
const registry: TestDeclaration[] = [];
let currentFile = "<unknown>";

/**
 * The spec module instance a `test()` call belongs to, carried through
 * `AsyncLocalStorage` by the runner's dynamic `import()`. Unlike a stack
 * frame, the store reaches the module's own timers and promise continuations
 * — exactly the detached work that can register after the import settled —
 * and it survives test runners that rewrite module URLs.
 */
export const specModuleContext = new AsyncLocalStorage<{
  readonly generation: number;
  readonly file: string;
}>();

/**
 * The load generation the runner is currently importing under, and the set
 * of `${generation}\n${path}` module instances whose import has already
 * settled. The runner cache-busts spec imports with `?run=<generation>`;
 * a module that resolves after its bound — or during a later generation —
 * must not be able to register tests into a run it does not belong to
 * (issue #201).
 */
let activeGeneration = 0;
const settledModules = new Set<string>();

/**
 * The path form `resolve()` and the module loader can disagree on: the
 * loader realpaths spec URLs (e.g. `/tmp` -> `/private/tmp` on macOS), so
 * seal keys and caller origins are compared on the real path when it can
 * be resolved.
 */
function canonicalModulePath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** Called by the runner before importing a batch of spec files. */
export function setLoadGeneration(generation: number): void {
  activeGeneration = generation;
}

/**
 * Marks one spec module instance as settled: its import resolved, rejected,
 * or hit its bound. Any `test()` it registers afterwards is dropped.
 */
export function sealSpecModule(file: string): void {
  settledModules.add(`${activeGeneration}\n${canonicalModulePath(resolve(file))}`);
}

/** Called by the runner before importing a file, so declarations know their origin. */
export function setDeclaringFile(file: string): void {
  currentFile = file;
}

export function projectRelative(file: string): string {
  const rel = relative(process.cwd(), file);
  return rel.startsWith("..") ? file : rel;
}

export type TestOptions = {
  /**
   * Millisecond budget for the test body — the fixture's After Effects
   * work. Session launch and teardown have their own bounds and are not
   * covered by this value.
   */
  readonly timeoutMs?: number;
  readonly skip?: boolean;
  /** Capability IDs this test is conformance evidence for. */
  readonly capabilities?: readonly string[];
  /** The strongest conformance claim this test is allowed to make. */
  readonly conformance?: ConformanceExpectation;
};

const CONFORMANCE_EXPECTATIONS: readonly ConformanceExpectation[] = [
  "pass",
  "unsupported",
  "refused",
  "unknown",
];

export function test(title: string, fn: TestFn, options: TestOptions = {}): void {
  // A spec module whose import already settled — resolved, rejected, or
  // expired — may keep running (top-level await, timers) and call test()
  // later. Those registrations belong to a file the run already judged,
  // so they are dropped here rather than contaminating whichever file
  // happens to be loading (or the next run) at that moment. Calls outside
  // a spec import — programmatic registration, this package's own tests —
  // carry no module context and keep the previous behaviour.
  const origin = specModuleContext.getStore();
  if (
    origin !== undefined &&
    (origin.generation !== activeGeneration ||
      settledModules.has(`${origin.generation}\n${canonicalModulePath(origin.file)}`))
  ) {
    return;
  }
  if (typeof title !== "string" || title.length === 0) {
    throw new TypeError("test title must be a non-empty string");
  }
  if (typeof fn !== "function") {
    throw new TypeError(`test "${title}" needs a function`);
  }
  const capabilities = options.capabilities ?? [];
  if (!Array.isArray(capabilities) || capabilities.some((id) => typeof id !== "string" || id.length === 0)) {
    throw new TypeError(`test "${title}" capabilities must be non-empty strings`);
  }
  if (
    options.conformance !== undefined &&
    !CONFORMANCE_EXPECTATIONS.includes(options.conformance)
  ) {
    throw new TypeError(
      `test "${title}" conformance must be one of ${CONFORMANCE_EXPECTATIONS.join(", ")}`,
    );
  }
  sequence += 1;
  registry.push({
    id: `${slug(projectRelative(currentFile))}#${sequence}`,
    title,
    file: projectRelative(currentFile),
    fn,
    timeoutMs: options.timeoutMs,
    skip: options.skip ?? false,
    capabilities,
    ...(options.conformance === undefined ? {} : { conformance: options.conformance }),
  });
}

export function skip(title: string, _fn: TestFn, options: TestOptions = {}): void {
  test(title, _fn, { ...options, skip: true });
}

export function registeredTests(): readonly TestDeclaration[] {
  return registry;
}

export function clearRegistry(): void {
  registry.length = 0;
  sequence = 0;
  settledModules.clear();
}

function slug(value: string): string {
  return value.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-|-$/g, "").toLowerCase();
}
