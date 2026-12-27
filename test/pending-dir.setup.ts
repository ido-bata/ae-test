import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Each test file gets a private deferred-recovery marker directory so an
// unreconciled marker left by one file can never refuse admission in
// another (issue #189). Spawned children inherit this through process.env;
// lifecycle.test.ts still overrides it per test for finer isolation.
process.env.AE_TEST_PENDING_DIR = mkdtempSync(
  join(tmpdir(), "ae-test-pending-file-"),
);
