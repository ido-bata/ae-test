import { test } from "@ido-bata/ae-test";

// Receiver-route smoke (ae-test #207): proves the in-AE receiver channel
// end-to-end against an already-running After Effects WITHOUT touching the
// user's project — no comp creation, no save, no discard. `version()` is a
// real round-trip through the plug-in, so a pass means scripts execute.
//
// Run only on a qualified route with the receiver plug-in installed:
//   npx ae-test --config ae-test.receiver.config.json \
//     --transport in-ae-receiver \
//     [--receiver-instance <id>] [--receiver-ae-version <ver>] \
//     [--receiver-plugin-artifact <A8NReceiver.artifact.json>]
test("receiver smoke: read-only host round-trip on an attached session", async ({
  ae,
  expect,
}) => {
  // Attached, never owned: the transport does not start or quit this AE.
  expect(ae.ownership().kind).toBe("attached");

  const info = ae.info();
  expect(typeof info.version).toBe("string");
  expect(info.version.length).toBeGreaterThan(0);

  // A live version() call travels the channel: heartbeat -> claim ->
  // ExtendScript -> result file -> state record. This is the minimal
  // proof that the receiver executes scripts on the bound instance.
  expect(await ae.version()).toBe(info.version);
});
