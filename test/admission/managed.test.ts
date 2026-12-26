import { spawn } from "node:child_process";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { once } from "node:events";
import { cpSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";

it("binds a single inherited channel and never renews a managed cleanup budget", async () => {
  const root = resolve(".tmp", "runs", randomUUID());
  const pkg = join(root, "suite");
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  cpSync("dist", join(pkg, "dist"), { recursive: true });
  cpSync(".config", join(pkg, ".config"), { recursive: true });
  cpSync("package.json", join(pkg, "package.json"));
  writeFileSync(join(root, ".managed-fake.pub"), publicKey.export({ type: "spki", format: "pem" }));
  const spec = "ae-test:managed-fake/v1";
  for (const mode of ["late", "stalled", "silent", "changed", "disconnect", "passed"]) {
    const output = join(root, mode);
    mkdirSync(output);
    const child = spawn(process.execPath, ["--input-type=module", "-e", `
      import { run, TestFixture } from ${JSON.stringify(pathToFileURL(join(pkg, "dist/index.js")).href)};
      import { once } from "node:events";
      const input = once(process, "message");
      process.send("ready");
      const [{until, mode}] = await input;
      process.env.AE_MANAGED_FAKE_UNTIL = String(until);
      const now = () => Number(process.hrtime.bigint())/1e6;
      if (mode === "late" || mode === "stalled") {
        TestFixture.prototype.teardown = async () => {
          console.log("cleanup");
          if (mode === "stalled") return new Promise(() => {});
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, until-now()+100);
          return {status:"ok"};
        };
      }
      try {
        const summary = await run({files:["${spec}"],resultsDir:${JSON.stringify(output)}});
        console.log(summary.results[0].status);
      } catch { console.log("refused"); }
    `], { timeout: 10000, env: { ...process.env, AE_MANAGED_FAKE_CHANNEL: "runner/v1" },
      stdio: ["ignore", "pipe", "inherit", "ipc"] });
    let text = "", sent = 0;
    child.stdout?.on("data", (data: Buffer) => { text += data.toString(); });
    const done = once(child, "exit");
    if (!child.stdout) throw new Error("Missing runner output");
    const drained = once(child.stdout, "end");
    expect((await once(child, "message"))[0]).toBe("ready");
    const started = Number(process.hrtime.bigint()) / 1e6;
    const tMs = mode === "silent" ? 300 : 3000;
    const generation = randomUUID();
    child.on("message", (message: Record<string, unknown>) => {
      if (message.action === "sent") { sent++; return; }
      if (mode === "silent") return;
      if (mode === "disconnect") { child.disconnect(); return; }
      const grant = { ...message, spec, generation, started, tMs, dMs: tMs,
        fault: "none", job: randomUUID(), candidate: "a".repeat(64) };
      const signature = sign(null, Buffer.from(JSON.stringify([process.pid, child.pid, grant])), privateKey);
      child.send({ ...grant, generation: mode === "changed" ? randomUUID() : generation,
        signature: signature.toString("base64") });
    });
    child.send({ until: started + tMs, mode });
    expect((await done)[0]).toBe(0);
    await drained;
    expect(text).toContain(mode === "passed" ? "passed" : "refused");
    if (mode === "silent") expect(Number(process.hrtime.bigint()) / 1e6 - started).toBeLessThan(1500);
    if (["silent", "changed", "disconnect"].includes(mode)) {
      expect(sent).toBe(0);
      expect(readdirSync(output)).toEqual([]);
    } else {
      expect(sent).toBe(1);
      if (mode !== "passed") {
        expect(text).toContain("cleanup");
        expect(JSON.parse(readFileSync(join(output, generation, "report.json"), "utf8"))).toMatchObject({ partial: true });
      }
    }
  }
}, 60000);
