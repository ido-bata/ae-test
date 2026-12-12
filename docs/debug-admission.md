# Debug-route admission

Issue #173 implements the `debug-execution` admission contract for every
execution path that can start or observe a real After Effects. This
document is the entry-point inventory and the current qualification state;
`debug-routes.json` is the machine-readable route record enforced by
`src/admission/routes.ts` + `src/admission/route-gate.ts` at `TestFixture.session()`.

## Rule

A route is admitted only when its record entry is `qualified` for the
current platform **and** the run's `RouteGate` is not quarantined. Any
other outcome — `unqualified`, `unknown` (NOT_RUN), missing, malformed or
an unrecognized transport kind — is refused before `AfterEffects.launch`
with a `RouteAdmissionError`. The refusal is reported in `report.json` as
`failure.admission` (route + reason), distinct from a test failure and
from a skip: nothing was launched.

After `session.close()`, the fixture records the closure residual on the
run's gate: `quit: true` → `zero`, `quit: false` → `present`, a thrown
close → `unknown`. `present`/`unknown` quarantines the gate — every later
session in the run is refused until `RouteGate.reconcile()` is called by
an operator. There is no automatic un-quarantine.

## Entry-point inventory

| Entry point | Route | Status |
| --- | --- | --- |
| `run()` / CLI with fake transport (`--fake-host`, `host: "fake"`) | `runner-fake-host` | `qualified` — in-process transport, no OS process |
| `run()` / CLI without fake transport (default = real AE) | `runner-real-host` | `unknown` — BLOCKED |
| `examples/real-host/` (incl. `activateAfterEffects` OS-level GUI activation) | `example-real-host-consumer` | `unqualified` — BLOCKED |
| GUI observation / action backend | `gui-backend` | `unqualified` — none exists; ae-test asserts through ae-a8n session evidence and snapshots only |
| OS-level / foreground input | `foreground-input` | `unqualified` — never a fallback |
| Unknown `HostTransport.kind` | `transport:<kind>` | no record entry → BLOCKED (deny-by-default) |

`ae-test` never reaches past `ae-a8n` (see AGENTS.md layering rule), so
process containment and AE lifecycle qualification live in `ae-a8n`'s own
route record; this record governs which ae-test entry points may ask
`ae-a8n` to launch a host at all.

## Why `runner-real-host` is NOT_RUN

The hard-timeout contract requires, before qualification:

1. a deadline enforcer **independent of the ae-test process** — the
   current budgets die with the runner, so runner death leaves a launched
   AE without an external deadline;
2. **non-escape containment** for AE descendants — process groups do not
   contain `setsid`/launchd/XPC-detached helpers, and ae-a8n does not yet
   provide Job Object / cgroup v2 / qualified isolated execution;
3. **fault fixtures** for detached-helper escape and controller death,
   not only timeout/cancel (timeout/cancel/quarantine fixtures exist in
   `test/execution/routes.test.ts` and `test/execution/cleanup.test.ts`).

Until those exist the real-host route reports an admission failure
instead of launching. Past real-host evidence under `docs/evidence/` is
preserved as observation history and is not reused as current
qualification. Admission refusals are never reported as test success or
skip.
