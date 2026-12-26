import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeAfterEffectsTransport } from "@ido-bata/ae-a8n/testing";
import type { RunOptions, runSuite } from "../runner.js";

export const fixedSpec = "ae-test:managed-fake/v1";
const channel = "ae-a8n.managed-fake/v1";
const now = () => Number(process.hrtime.bigint()) / 1e6;

/** A reserved declaration, never a path to import. The target supervisor
 * consumes the parent's grant on this runner's inherited channel. */
export async function runManaged(options: RunOptions, execute: typeof runSuite) {
  if (process.env.AE_MANAGED_FAKE_CHANNEL !== "runner/v1" ||
      !process.connected || !process.send || options.files.length !== 1 ||
      !options.resultsDir || Object.keys(options).some(key => key !== "files" && key !== "resultsDir")) {
    throw new Error("Managed fake admission unavailable");
  }
  const root = options.resultsDir;
  const request = crypto.randomUUID();
  const grant = await new Promise<Record<string, unknown>>((resolve, reject) => {
    function stop() {
      clearTimeout(timer);
      process.off("message", receive);
      process.off("disconnect", lost);
    }
    function lost() {
      stop();
      reject(new Error("Managed fake handoff refused"));
    }
    function receive(value: unknown) {
      if (!value || typeof value !== "object" || !("request" in value) || value.request !== request) return;
      stop();
      resolve(value);
    }
    const timer = setTimeout(lost, 3000);
    process.once("disconnect", lost);
    process.on("message", receive);
    process.send?.({ channel, request, spec: fixedSpec, action: "inherit" }, error => { if (error) lost(); });
  });
  const { started, generation, tMs, dMs, fault } = grant;
  if (grant.channel !== channel || grant.spec !== fixedSpec || typeof generation !== "string" ||
      !/^[a-f0-9-]{36}$/.test(generation) || typeof started !== "number" || !Number.isFinite(started) ||
      started <= 0 || started > now() || typeof tMs !== "number" || typeof dMs !== "number" ||
      !Number.isSafeInteger(tMs) || !Number.isSafeInteger(dMs) || tMs <= 0 || dMs < tMs || dMs > 60000 ||
      (fault !== "none" && fault !== "lost-response")) throw new Error("Invalid managed grant");
  const left = () => {
    const ms = Math.floor(started + tMs - now());
    if (ms <= 0 || !process.connected) throw new Error("Inactive managed grant");
    return ms;
  };
  left();
  const resultsDir = join(root, generation);
  mkdirSync(resultsDir);
  const transport = new FakeAfterEffectsTransport();
  return execute({
    files: [], resultsDir, transport, timeoutMs: left(), signal: AbortSignal.timeout(left()),
    teardownTimeoutMs: Math.max(1, Math.floor(started + dMs - now())),
  }, {
    id: generation, title: "managed fake round trip", file: fixedSpec, capabilities: [],
    skip: false, timeoutMs: undefined,
    fn: async ({ ae }) => {
      const project = await ae.project();
      const invoke = transport.invoke.bind(transport);
      let sent = false;
      transport.invoke = async entry => {
        left();
        if (sent) throw new Error("Duplicate managed operation");
        sent = true;
        await invoke(entry);
        process.send?.({ channel, generation, action: "sent" });
        if (fault === "lost-response") {
          return new Promise<void>(() => undefined);
        }
      };
      await project.createComp({ name: generation, width: 400, height: 300, duration: 1, frameRate: 30 });
      transport.invoke = invoke;
      left();
      if (!sent || (await ae.comps()).filter(item => item.name === generation).length !== 1) {
        throw new Error("Managed readback failed");
      }
      left();
    },
  });
}
