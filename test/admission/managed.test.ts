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
  for (const mode of ["write-late", "write-disconnect", "no-receipt", "wrong-hash", "late", "stalled", "silent", "changed", "disconnect", "passed"]) {
    const output = join(root, mode);
    mkdirSync(output);
    const child = spawn(process.execPath, ["--permission", `--allow-fs-read=${root}`,
      `--allow-fs-read=${resolve("node_modules")}`, `--allow-fs-write=${output}`, "--input-type=module", "-e", `
      import { run, TestFixture } from ${JSON.stringify(pathToFileURL(join(pkg, "dist/index.js")).href)};
      import { once } from "node:events";
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const input = once(process, "message");
      process.send("ready");
      const [{until, mode}] = await input;
      process.env.AE_MANAGED_FAKE_UNTIL = String(until);
      const now = () => Number(process.hrtime.bigint())/1e6;
      if (mode.startsWith("write-")) {
        const write = fs.writeFileSync;
        fs.writeFileSync = (file, data, ...args) => {
          if (typeof data === "string" && data.includes("ae-test.report/v1") && !JSON.parse(data).partial) {
            console.log("final-write");
            if (mode === "write-disconnect") process.disconnect();
            else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, until-now()+100);
          }
          return write(file, data, ...args);
        };
        syncBuiltinESMExports();
      }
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
      if (message.action === "complete") {
        if (mode === "no-receipt") { child.disconnect(); return; }
        const payload = mode === "wrong-hash" ? { ...message, reportSha256: "b".repeat(64) } : message;
        const signature = sign(null, Buffer.from(JSON.stringify([process.pid, child.pid, payload])), privateKey);
        child.send({ signature: signature.toString("base64") });
        return;
      }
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
    // A "stalled" teardown never answers: the runner returns its typed
    // failure inside the caller deadline and the deferred tracker keeps the
    // close bounded by the same recovery deadline (issue #189), so the
    // managed handoff completes with an honest failed result instead of
    // being refused for overrunning the budget. "late" still blocks past
    // the deadline inside the teardown call itself and is refused as before.
    const completed = mode === "passed" || mode === "stalled";
    expect(text).toContain(
      mode === "passed" ? "passed" : completed ? "failed" : "refused",
    );
    if (mode === "silent") expect(Number(process.hrtime.bigint()) / 1e6 - started).toBeLessThan(1500);
    if (["silent", "changed", "disconnect"].includes(mode)) {
      expect(sent).toBe(0);
      expect(readdirSync(output)).toEqual([]);
    } else {
      expect(sent).toBe(1);
      if (mode !== "passed") {
        if (mode.startsWith("write-")) expect(text).toContain("final-write");
        if (mode === "late" || mode === "stalled") expect(text).toContain("cleanup");
      }
      const report = JSON.parse(readFileSync(join(output, generation, "report.json"), "utf8")) as Record<string, unknown>;
      if (completed) expect(report).not.toHaveProperty("partial");
      else expect(report).toMatchObject({ partial: true });
    }
  }
}, 180000);
