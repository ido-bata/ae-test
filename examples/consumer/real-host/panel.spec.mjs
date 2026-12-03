import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "@ido-bata/ae-test";

const execFileP = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));

// Real-host panel vertical slice (ae-test #153): identify → measure →
// capture → GUI snapshot → resize → restore → cleanup, all through the
// packed consumer's public API. Run with:
//   ae-test --config ae-test.panel.config.json
// after building real-host/panel-host.jsx (see panel-extension.mjs).
const LOCATOR = { title: "AETest Panel", titleMatch: "exact" };

// After Effects vends no AX windows until the app has been frontmost
// (ae-a8n #406/#322 measured the AX tree populating only after minutes of
// activation). Activating the app is a host-environment precondition, not
// an AE operation, so it goes through the OS — the app name is derived
// from this config's installDir.
async function activateAfterEffects() {
  const config = JSON.parse(
    await readFile(join(here, "..", "ae-test.panel.config.json"), "utf8"),
  );
  const appName = basename(config.installDir);
  await execFileP("osascript", [
    "-e",
    `tell application "${appName}" to activate`,
  ]).catch(() => {});
}

async function identifyWithActivation(panel, budgetMs = 240_000) {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    try {
      return await panel.identify();
    } catch {
      await activateAfterEffects();
      await new Promise((r) => setTimeout(r, 10_000));
    }
  }
  return panel.identify(); // surface the final typed refusal
}

test("panel size and screenshot assertions on a real panel", async ({
  ae, expect, expectPanel,
}) => {
  // Show the fixture palette through the host script's declared
  // extension method — the packed consumer exercises ae.call end to end.
  const shown = await ae.call("aetest.panel.show", { width: 400, height: 300 });
  expect(shown.shown).toBe(true);

  const panel = ae.panel(LOCATOR);
  const target = await identifyWithActivation(panel);
  expect(target === null).toBe(false);

  // OS-observed geometry. win.size is the ScriptUI client area, so the
  // OS frame adds the ~24px palette title bar (400x324 — the same frame
  // the ae-a8n panel PoC measured on this host).
  await expectPanel(panel).toHaveSize({ width: 400, height: 324 }, { tolerancePx: 4 });
  await expectPanel(panel).toMatchSnapshot("panel-400x300");

  // ae.panel().resize addresses the OS frame directly through the gated
  // mutate-gui vehicle, so the requested size IS the measured frame.
  await panel.resize({ width: 520, height: 380 });
  await expectPanel(panel).toHaveSize({ width: 520, height: 380 }, { tolerancePx: 4 });
  await expectPanel(panel).toMatchSnapshot("panel-520x380");

  await panel.restore();
  await expectPanel(panel).toHaveSize({ width: 400, height: 324 }, { tolerancePx: 4 });

  // In-AE readback agrees the fixture survived every OS-level mutation.
  const readback = await ae.call("aetest.panel.readback");
  expect(readback === null).toBe(false);

  await ae.call("aetest.panel.hide");
}, { timeoutMs: 360_000 });

// Cleanup/restore must leave the session healthy for later tests.
test("session stays usable after panel restore", async ({ ae, expect }) => {
  const readback = await ae.call("aetest.panel.readback");
  expect(readback === null || typeof readback === "object").toBe(true);
});
