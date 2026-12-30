# Consumer example

A minimal `@ido-bata/ae-test` project. The default examples run against
the fake host without After Effects. The real-host examples are separate.

## Try it

```bash
# This example ships inside the package — copy it into your project:
cp -R node_modules/@ido-bata/ae-test/examples ./my-ae-tests
cd my-ae-tests
npm install --save-dev @ido-bata/ae-test
# or, from a packed tarball:
npm install --save-dev /path/to/ae-test-<version>.tgz

npm run test:fake -- --update-snapshots   # record baselines once
npm run test:fake                          # compare
```

`ae-test.config.json` selects `specs/**/*.spec.mjs`, `"host": "fake"`, and
the `fixtures/` projects directory, so bare `ae-test` needs no flags.
Baselines land in `__snapshots__/fake-in-process/` (commit them); results
land in `.ae-test-results/` (do not commit).

`fixtures/fixture.aep` is a placeholder for the fake host; the fake never
reads its project bytes.

## Real After Effects — disposable project

`ae-test.disposable.config.json` selects only `real-host/disposable.spec.mjs`.
The spec starts from a fresh, empty, untitled project in an owned session.
A static ae-a8n extension creates one composition and saves it to
`fixture.aep` inside a newly created directory under the test's output
directory. The spec checks the saved file, clean project, and composition
through the public API and filesystem. It also checks that a deliberate
width-validation error is followed by a successful call.

**Native execution is blocked until the real-host route is qualified.**
The route must isolate both the AE project and a private, dedicated output
namespace on the host, with no other writers. A generated directory name,
the project's `owned` status, and the extension's checks do not establish
that isolation. Do not run against a user project or a shared output
directory, or change permissions, close user AE, or bypass admission to
make this example run.

The static build requires no AE. On a separately qualified route, point
`installDir` and `resultsDir` at the admitted installation and dedicated
output namespace before running the explicit config.

```bash
npx ae-a8n extension build \
  --extension real-host/disposable-extension.mjs \
  --out real-host/disposable-host.jsx
# Only after route qualification:
npx ae-test --config ae-test.disposable.config.json
```

The runner owns teardown. It refuses to quit if the project becomes
dirty after saving. The saved project, report, and trace are run artifacts.
The project assertions are not independent closure evidence: even
`quit: true` does not release a real-host claim without independent
verification. This example has been exercised against a fake host model
only, not native AE.

## Real After Effects — in-AE receiver

`ae-test.receiver.config.json` + `real-host/receiver.spec.mjs` are the
minimal receiver-route example (ae-test #207, ae-a8n #728–#730): a
read-only round-trip (`version()`) against an already-running After
Effects through ae-a8n's product-bundled receiver plug-in. The spec
asserts `ownership().kind === "attached"` and never creates, saves, or
discards project content — it is safe to point at a user's live AE.

```bash
npx ae-test --config ae-test.receiver.config.json \
  --transport in-ae-receiver \
  [--receiver-instance <id>] [--receiver-ae-version <ver>] \
  [--receiver-channel-dir <dir>] [--receiver-plugin-artifact <file>]
```

The transport attaches; it never starts or quits After Effects. Closure
is proven by the upstream verdict — bound instance, quarantine record,
and a bounded `requalify()` — not by `quit`, and an unproven verdict
keeps the route claim refused exactly like an unverifiable real-host
closure.

**Status:** the route record is `unknown` until verified-on-real-host
evidence exists under ae-a8n #675, so admission currently refuses. The
plug-in must also be built (`receiver/build.sh` in ae-a8n, needs
`AE_SDK_ROOT`) and placed in the target AE's user plug-ins folder — a
real placement change that requires explicit approval. The pinned
`@ido-bata/ae-a8n` dependency may predate `InAeReceiverTransport`; the
CLI detects the export and fails with a typed setup error rather than a
deep import failure.

### Receiver verification example

`ae-test.receiververify.config.json` + `real-host/verify.spec.mjs` +
`real-host/verify-extension.mjs` exercise the full receiver contract on a
live AE: extension round-trip, host-side exception and recovery,
deadline-bound return on a wedged job, and the next job afterwards. The
attached session needs an explicit authorization grant for extension
methods — the config carries a method-scoped one:

```json
"authorization": { "extensionMethods": ["aeverify.ping", "aeverify.fail", "aeverify.sleep"] }
```

Build the host script first (generated `verify-host.jsx` is not
committed):

```bash
npx ae-a8n extension build \
  --extension real-host/verify-extension.mjs \
  --out real-host/verify-host.jsx

npx ae-test --config ae-test.receiververify.config.json \
  --transport in-ae-receiver \
  --receiver-plugin-artifact <A8NReceiver.artifact.json> \
  --receiver-ae-version <internal version, e.g. 126.5>
```

## Real After Effects — render smoke

`ae-test.real.config.json` selects only `real-host/smoke.spec.mjs`. It
shows how to compare renders around a built-in effect and parameter edit.
It intentionally leaves the project unsaved, so it is **not viable for
native cleanup acceptance**: real-host teardown refuses to discard those
edits. Use the disposable-project example for that scenario.

## Real After Effects — panel lane

`ae-test.panel.config.json` + `real-host/panel.spec.mjs` are the
packed-consumer panel vertical slice (ae-test #153): a resizable ScriptUI
palette is shown through an ae-a8n extension host script, then identified,
measured (`expectPanel().toHaveSize`), captured and snapshot-compared
(`toMatchSnapshot`, stored under `__snapshots__/panel/<env>/gui/`),
resized and restored through `ae.panel()`. GUI baselines live in a `gui/`
subdirectory so they can never collide with render baselines.

### Setup

The same route qualification requirement applies. The commands below
are not authorization to launch a host or activate a window.

```bash
# Build the host script that declares the fixture's extension methods:
npx ae-a8n extension build \
  --extension real-host/panel-extension.mjs \
  --out real-host/panel-host.jsx

npm run test:real -- --config ae-test.panel.config.json --update-snapshots
npm run test:real -- --config ae-test.panel.config.json
```

(`ae-test` accepts `--config` directly too:
`npx ae-test --config ae-test.panel.config.json`.)

### Panel-lane notes

- **AX windows appear late.** After Effects vends no AX windows until the
  app has been frontmost (ae-a8n #406/#322); the spec activates the app and
  polls `identify()` for up to four minutes before giving up. On hosts
  where AX never populates, `identify` fails honestly — that is an
  ae-a8n/platform limitation, not a silent skip.
- **ScriptUI chrome.** `Window.size` is the client area; the OS frame adds
  the palette title bar (~24px on macOS). `expectPanel().toHaveSize`
  asserts the OS frame, so expected sizes include the chrome — while
  `ae.panel().resize()` addresses the OS frame directly and the requested
  size is the measured size.
- **Verified on:** AE 26.5.3x9 (macOS arm64), ae-test packed tarball,
  ae-a8n 0.7.0. Unverified: Windows/Linux panel resolution, DPI != 100%
  scaling, occluded-panel captures.
