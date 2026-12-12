# How `ae-test` gets `ae-a8n`

From npm, as one exact published version:

```json
"@ido-bata/ae-a8n": "0.7.0"
```

- **Exact, not a range.** It is an early-development `0.x` release, and a
  range would accept later minors that may break the API. Bump on purpose,
  in its own pull request.
- **Pinned by integrity.** `package-lock.json` records the tarball URL on
  registry.npmjs.org and its sha512. CI installs with `npm ci`, which refuses
  a tarball that does not match, and writes the version, URL and integrity
  to the job summary. A green run is attributable to one immutable tarball.
- **No credentials.** Installing a public package needs none, so the job has
  `contents: read` only: no `id-token: write`, no secret, no second
  repository.

`test/tooling/dependency.test.ts` fails on a range, a `file:` link, a git URL, a
lockfile entry that does not match the version, or a leftover sibling
checkout entry.

## Capability integration

The exact npm pin is not a guarantee that every exported GUI operation is enabled or verified. [Consumer integration tasks](consumer-capability-gates.md) define per-capability contract and real-host gates; do not make unrelated GUI acceptance a prerequisite for runner recovery.

## Bumping

```bash
npm install --save-exact @ido-bata/ae-a8n@<version>
npm run build && npm run check
```

Then run `npm run check` and `npm run check:package`. Real After Effects
verification is separate evidence recorded in `docs/verification.md`; it is
not a routine merge gate for an `ae-a8n` pin bump unless the change alters
After Effects-facing behavior that the fake host cannot represent.

## Trying an unpublished ae-a8n

`npm install ../ae-a8n` against a sibling checkout (after `npm run build`
there) works for local experiments. Do not commit the resulting
`package.json` or lockfile: the test above fails on purpose. A sibling link
resolves to whatever that checkout's `dist/` holds, so a branch switch over
there silently changes what is tested here — the reason this arrangement
ended.

## History

- `0.7.0` (this pin) is the `release-0-7-0` train: Resilient Execution
  (Program #337) — per-operation contracts with declared effect scope
  and an execution store, supervision independent axes, UNKNOWN
  non-resend enforcement, a bounded modal-recovery ladder, and a gated
  experimental GUI surface (panels, workspace, timeline, menus, input,
  recording) whose capabilities report their own verification level.
  ae-test does not consume the new surfaces yet; the owned-session lane
  remains the primary path.
- `0.6.0` was the `release-0-6-0` train: the GUI Supervision
  feature release (ae-a8n Epic #278) — durable supervision state
  (`ae.supervisionState()`, `ae-a8n supervise`), a detached
  observation-only supervisor, macOS/Windows GUI probes, measured safe
  recovery, and verified session rebuild (`AfterEffects.rebuild()`).
  ae-test does not consume the supervision surface; the owned-session
  lane remains the primary path.
- `0.5.0` was the `release-0-5-0` train: `AfterEffects.attach`
  (attach-only API, ae-a8n #269), host script hardening (#265) and the
  attach-path review fixes (#272/#274). ae-test keeps its owned-session
  lane as the primary path; the attach hardening matters where a run
  meets a foreign After Effects.
- `0.2.0` was the `release-0-2-0` train: the static host extension
  API plus the macOS LaunchServices launch path (ae-a8n #106, fixing the
  dual-process launch of #105) and `readinessTimeoutMs` (#124). The previous
  pin could not prove After Effects ownership on AE 26.5/27.0 — ae-test #52.
- `0.1.0-alpha.2` was the first published version with the static
  host extension API (`hostScript`, `extensionMethods()`, `call()`) and the
  macOS/Windows isolated CLI. `test/execution/extension.test.ts` ran for the first time
  against a published version with this pin; before it, the same cases were
  run against the packed, unpublished candidate in a throwaway consumer
  project. It also carries `A8N_VERSION` and the typed `HostOwnership.code`.
- `0.1.0-alpha.0` was the first published version, without the extension API.

Until `0.1.0-alpha.0` was published, `ae-test` depended on
`"file:../ae-a8n"`, and CI was to reach the private `ido-bata/ae-a8n`
repository with a fine-grained token held in Infisical and fetched through
GitHub OIDC. That was never set up (decision of 2026-10-15, ido-bata/ae-test
#8): CI stayed red, labelled BLOCKED, until the package was on npm. If any
of it was created anyway, remove it — nothing uses it:

- the `AE_A8N_TOKEN` fine-grained token (revoke on GitHub, delete in
  Infisical);
- the Infisical machine identity for `repo:ido-bata/ae-test:*`;
- the repository variables `INFISICAL_*` and `AE_A8N_REF`.
