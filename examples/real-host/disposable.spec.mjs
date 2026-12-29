import { lstatSync, mkdtempSync, realpathSync } from "node:fs";
import { join } from "node:path";

import { test } from "@ido-bata/ae-test";

test("creates and saves one disposable composition", async ({ ae, testInfo, expect }) => {
  expect(ae.ownership().kind).toBe("owned");
  const project = await ae.project();
  expect(await project.info()).toMatchObject({ file: null, itemCount: 0 });
  expect(await project.state()).toMatchObject({ dirty: false, itemCount: 0 });

  const folder = mkdtempSync(join(realpathSync(testInfo.outputDir), "ae-test-"));
  const path = join(folder, "fixture.aep");
  expect(await ae.call("aetest.createDisposable", { folder })).toEqual({ saved: true });

  const saved = await project.info();
  expect(saved.itemCount).toBe(1);
  expect(saved.file).not.toBe(null);
  expect(realpathSync(saved.file)).toBe(path);
  expect(lstatSync(path).isFile()).toBe(true);
  expect(await project.state()).toMatchObject({ dirty: false, itemCount: 1 });
  const comp = await (await project.comp("Main")).info();
  expect(comp).toMatchObject({ name: "Main", width: 320, height: 180, duration: 1, frameRate: 30 });

  let error;
  try {
    await ae.call("aetest.checkWidth", { width: 319 });
  } catch (caught) {
    error = caught;
  }
  expect(error?.cause?.message).toBe("Disposable fixture width must be 320");
  expect(await ae.call("aetest.checkWidth", { width: comp.width })).toBe(320);
});
