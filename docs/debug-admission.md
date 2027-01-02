# Debug-route admission

Issue #173 implements the `debug-execution` admission contract for every
execution path that can start or observe a real After Effects. This
document is the entry-point inventory and the current qualification state;
`.config/debug-routes.json` is the machine-readable route record enforced by
`src/admission/routes.ts` + `src/admission/route-gate.ts` at `TestFixture.session()`.

## Synthetic target probes

`runSyntheticProbe` runs only `fake.version` on the in-process fake transport.
`handleWorkerProbe` accepts the same operation over a supervisor-provided
channel. Both require `ae-a8n.synthetic-probe/v1` and a test authority.
The worker's monotonic start time is valid only on the same host. The
runner acquires once and passes the original deadline and one-use grant
to the fixture path. A missing authority or expired grant prevents launch.

The nine request fields are schema, operation, job, target, resource,
candidate, runner, tMs and dMs (positive integer milliseconds, T <= D <= 60000).
The runner digest is SHA-256 of the concatenated binary SHA-256 digests of
`dist/runner.js`, `dist/admission/synthetic-probe.js`, `dist/fixture.js` and
`package.json`, in that order. It detects drift, not caller identity.
Worker replies echo the scope and bind request ID, monotonic start, generation
and report digest without returning the grant nonce. The regular suite
lifecycle writes `report.json`; no external spec is loaded. T bounds the
operation and D bounds the wait including teardown. A failed or stalled
teardown cannot promote a confirmed operation to a successful probe.

The result confirms delivery, not cleanup. Treat a lost response as unknown;
do not retry. Even successful teardown leaves re-entry blocked pending
independent reconciliation and requalification. The synthetic authority
does not authenticate callers or contain OS processes. These functions
neither qualify native execution nor change ordinary CLI admission.

## Managed fake jobs

`run` reserves `ae-test:managed-fake/v1` as a single in-process fake test.
It cannot be mixed with imported files or a caller-selected transport. Only
`files` and `resultsDir` are accepted. The supervisor sets
`AE_MANAGED_FAKE_CHANNEL=runner/v1` to distinguish its inherited IPC from
unrelated process channels. This marker is not a credential. The runner
requires a one-use handoff before creating the generation directory. The
test deployment pins an Ed25519 public key at
`node_modules/@ido-bata/.managed-fake.pub` outside the child's write scope.
The signature covers the parent and child PIDs, the runner challenge, job,
candidate, generation, operation and budgets. `AE_MANAGED_FAKE_UNTIL`
caps the handshake using the same host's monotonic clock; it must agree
with the signed cutoff. Teardown consumes only the time remaining to the
original recovery deadline. Neither the key nor a grant ships in the package.
The runner stages final bytes in `report.json.pending`, leaving `report.json`
partial until the supervisor accepts the proposal for this generation and
digest. A staged file is never a result. The worker separately requires the
signed receipt for the same bytes after runner exit; a file alone proves
neither job success nor eligibility for another run.

The declaration creates one composition and checks its name. The
`lost-response` fault withholds the transport response after invocation.
Only the outside supervisor can stop the runner and independently decide
whether re-entry is safe. This test contract is not native admission,
an arbitrary spec executor, or a replacement for ordinary CLI policy.

## Rule

A route is admitted only when its record entry is `qualified` for the
current platform **and** the run's `RouteGate` is not quarantined. Any
other outcome — `unqualified`, `unknown` (NOT_RUN), missing, malformed or
an unrecognized transport kind — is refused before `AfterEffects.launch`
with a `RouteAdmissionError`. The refusal is reported in `report.json` as
`failure.admission` (route + reason), distinct from a test failure and
from a skip: nothing was launched.

Route entries may additionally scope `arch`; when several entries match a
platform/arch pair the most specific one decides, and equally specific
duplicates refuse as ambiguous. An `arch`-less entry never overrides a
measured-unknown sibling — qualification is only as wide as its evidence
(ae-test #207).

The in-AE receiver transport selects its route from the ownership
contract it declares **before** launch via `ownershipMode()`: `attached`
admits `transport:in-ae-receiver`, `owned` admits
`transport:in-ae-receiver-owned`. A transport that cannot declare its
mode — an ae-a8n too old to expose `ownershipMode()`, a throwing probe,
or an unrecognized value — has no qualified route and is refused before
admission or launch; there is no implicit fallback to the attached
route.

Every `qualified` route must also carry the structured `hardTimeout`
contract in `.config/debug-routes.json`: `osProcess` states whether the route
spawns an OS process, and an OS-process route must additionally declare
`independentDeadline` and `nonEscapeContainment` as `true`. `admitRoute`
refuses a qualified route missing the declaration, or an OS-process route
missing either requirement — a qualification claim cannot be slipped in
without explicitly asserting both halves of the hard-timeout contract.
The shipped record uses this to state the real-host gap in machine-readable
form: `runner-real-host` and `example-real-host-consumer` declare
`osProcess: true` with both requirements `false`.

After `session.close()`, the fixture classifies the closure residual on
the run's gate via `RouteGate.closureResidual`:

- `quit: false` → `present` (the host reports it was not quit);
- close threw → `unknown`;
- `quit: true` on a route that owns no OS process (`runner-fake-host`)
  → `not-applicable` — there is no population to verify;
- `quit: true` on a route that launched a real host → `unknown`, **not**
  `zero`. `quit` is the session's own report; ae-test has no independent
  owned-membership/port/window/lease check, so self-report alone cannot
  prove the owned population is gone. `zero` is reserved for closure
  proven by an independent verifier (e.g. a watchdog verdict from the
  ae-a8n execution boundary).
- Both receiver routes instead classify closure from the transport's
  verdict (`closureVerdict()` + quarantine/requalify + bound instance).
  On the owned route `quit: false` is `present` — the session reports
  its owned host still runs; on the attached route `quit` carries no
  information at all. The owned route additionally requires every
  captured owned pid (spawned AE + watchdog) to verify dead after close;
  a survivor or an unanswerable probe keeps the residual `unknown`.

`present`/`unknown` quarantines the gate — every later session in the
run is refused. Re-admission takes `RouteGate.reconcile(evidence)`,
which refuses an empty assertion and records the closure evidence it
was conditioned on (`reconcileEvidence`). There is no automatic
un-quarantine.

The per-run gate is not the only hold. A run that ends unreconciled
also leaves a route claim in the deferred-recovery marker store, and
that claim is what the *next* `run()`/CLI invocation meets. On
`transport:in-ae-receiver-owned` the claim carries `ownedEvidence` —
the owned pids the session proved at launch (the dedicated After
Effects and its watchdog), the bound receiver instance, and the
plug-in build identity (ae-test #216). A later generation may then
settle such a claim `recovered` itself during acquisition, but only
when the record's own evidence proves the owning generation gone: the
claim owner's pid dead **and** every recorded owned pid dead, probed
with `kill(pid, 0)` — the same OS check teardown's owned-residual
verdict uses. A live owner (it may still be running its own deferred
recovery), a surviving owned pid, absent or inconsistent evidence, an
unanswerable probe, or a throwing verdict all keep the hold: the
operator verifies closure and removes the marker, exactly as before.
Every other route keeps the operator-only contract — no evidence is
recorded for them, so nothing about them can auto-reconcile.

## Entry-point inventory

| Entry point | Route | Status |
| --- | --- | --- |
| `run()` / CLI with fake transport (`--fake-host`, `host: "fake"`) | `runner-fake-host` | `qualified` — in-process transport, no OS process |
| `run()` / CLI without fake transport (default = real AE) | `runner-real-host` | `unknown` — BLOCKED |
| `run()` / CLI `--transport in-ae-receiver` (attached) | `transport:in-ae-receiver` | scoped per OS/arch/AE-version/candidate — `qualified` on darwin/arm64 (AE 26.5.3x9) and win32/x64 (AE 2026 26.5.4x3); `unknown` elsewhere |
| `run()` / CLI `--transport in-ae-receiver --receiver-owned-instance` | `transport:in-ae-receiver-owned` | scoped per OS/arch/candidate — `qualified` on win32/x64 (packed-candidate CLI proof, ae-test #207); `unknown` elsewhere |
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

1. a deadline enforcer **independent of the ae-test process** — ae-a8n
   now ships one (`src/admission/watchdog.ts` + `scripts/deadline-watchdog.mjs`,
   PR ido-bata/ae-a8n#645) but it is not yet wired into the launch path
   this route consumes, so a launched AE is still only covered by
   ae-a8n session ownership evidence, not an external deadline;
2. **non-escape containment** for AE descendants — process groups do not
   contain `setsid`/launchd/XPC-detached helpers, and ae-a8n does not yet
   provide Job Object / cgroup v2 / qualified isolated execution;
3. **fault fixtures** for detached-helper escape and controller death —
   the enforcer-side fixtures now exist in ae-a8n
   (`test/admission/watchdog.test.ts`); ae-test still owes its own
   runner-death / hang / modal / post-recovery re-entry fixtures
   (timeout and cleanup are already recorded separately).

Until those exist the real-host route reports an admission failure
instead of launching. Past real-host evidence under `docs/evidence/` is
preserved as observation history and is not reused as current
qualification. Admission refusals are never reported as test success or
skip.
