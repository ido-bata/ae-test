import { createHash, createPublicKey, randomUUID, verify } from "node:crypto";
import { mkdirSync, readFileSync, renameSync } from "node:fs";
import { once } from "node:events";
import { join } from "node:path";
import { FakeAfterEffectsTransport } from "@ido-bata/ae-a8n/testing";
import type { RunOptions, runSuite } from "../runner.js";
import { EXTERNAL_ADMISSION } from "../recovery/pending.js";

export const fixedSpec = "ae-test:managed-fake/v1";
const channel = "ae-a8n.managed-fake/v1";
const now = () => Number(process.hrtime.bigint()) / 1e6;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

/** A reserved declaration, never a path to import. The target supervisor
 * consumes the parent's grant on this runner's inherited channel. */
export async function runManaged(options: RunOptions, execute: typeof runSuite) {
  if (process.env.AE_MANAGED_FAKE_CHANNEL !== "runner/v1" ||
      !process.connected || !process.send || options.files.length !== 1 ||
      !options.resultsDir || Object.keys(options).some(key => key !== "files" && key !== "resultsDir")) {
    throw new Error("Managed fake admission unavailable");
  }
  const root = options.resultsDir;
  // This deployment hint can shorten a wait, never authorize or extend work.
  const handoffUntil = Number(process.env.AE_MANAGED_FAKE_UNTIL);
  if (!Number.isFinite(handoffUntil) || handoffUntil <= now()) throw new Error("Expired managed handoff");
  const owner = createPublicKey(readFileSync(new URL("../../../.managed-fake.pub", import.meta.url)));
  if (owner.asymmetricKeyType !== "ed25519") throw new Error("Unsupported managed authority");
  const request = randomUUID();
  const { signature, ...grant } = await new Promise<Record<string, unknown>>((resolve, reject) => {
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
    const timer = setTimeout(lost, Math.min(3000, Math.max(0, Math.floor(handoffUntil - now()))));
    process.once("disconnect", lost);
    process.on("message", receive);
    process.send?.({ channel, request, spec: fixedSpec, action: "inherit" }, error => { if (error) lost(); });
  });
  const { started, generation, tMs, dMs, fault } = grant;
  const bytes = Buffer.from(JSON.stringify([process.ppid, process.pid, grant]));
  if (typeof signature !== "string" || !verify(null, bytes, owner, Buffer.from(signature, "base64")) ||
      typeof grant.job !== "string" || !uuid.test(grant.job) ||
      typeof grant.candidate !== "string" || !/^[a-f0-9]{64}$/.test(grant.candidate) ||
      grant.channel !== channel || grant.spec !== fixedSpec || typeof generation !== "string" ||
      !uuid.test(generation) || typeof started !== "number" || !Number.isFinite(started) ||
      started <= 0 || started > now() || typeof tMs !== "number" || typeof dMs !== "number" ||
      started + tMs !== handoffUntil ||
      !Number.isSafeInteger(tMs) || !Number.isSafeInteger(dMs) || tMs <= 250 || dMs < tMs || dMs > 60000 ||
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
  const controller = new AbortController();
  const lost = () => controller.abort();
  const timer = setTimeout(lost, left());
  process.once("disconnect", lost);
  const interrupted = new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => {
    reject(new Error("Managed supervision lost or expired; delivery unknown"));
  }, { once: true }));
  const suite = execute({
    files: [], resultsDir, transport, timeoutMs: left(), signal: controller.signal,
    // The managed child's session admission is the signed grant consumed
    // and verified above — single-use, parent-supervised, deadline-bound —
    // not the tmpdir marker store, which `node --permission` makes
    // unreadable. EXTERNAL_ADMISSION is minted here, after that verification
    // actually completed, and reaches the fixture only through runSuite's
    // internal channel — it is not a public run option, so a normal run
    // cannot declare its way past route-ownership claims (issue #192).
    // Pending-recovery markers are still claimed for other runs to see.
    deadline: {
      callerDeadlineMs: started + tMs,
      stopDeadlineMs: started + tMs,
      recoveryDeadlineMs: started + dMs,
    },
  }, {
    id: generation, title: "managed fake round trip", file: fixedSpec, capabilities: [],
    skip: false, timeoutMs: undefined,
    fn: async ({ ae }) => {
      left();
      const project = await ae.project();
      const invoke = transport.invoke.bind(transport);
      let sent = false;
      transport.invoke = async entry => {
        left();
        if (sent) throw new Error("Duplicate managed operation");
        sent = true;
        await invoke(entry);
        left();
        process.send?.({ channel, generation, action: "sent" }, error => { if (error) lost(); });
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
  }, started + dMs, { pendingRecoveryDelegation: EXTERNAL_ADMISSION });
  try {
    const result = await Promise.race([suite, interrupted]);
    left();
    // `returnedAtMs` is receipt metadata stamped on the returned summary
    // after the staged report was written — it is not part of the report
    // document, so the integrity check hashes the reportable fields only.
    const { returnedAtMs: _returnedAtMs, ...reportable } = result;
    const reportSha256 = createHash("sha256").update(`${JSON.stringify(reportable, null, 2)}\n`).digest("hex");
    const pending = `${result.reportPath}.pending`;
    if (createHash("sha256").update(readFileSync(pending)).digest("hex") !== reportSha256) {
      throw new Error("Staged report mismatch");
    }
    left();
    const proposal = { channel, action: "complete", request, generation, job: grant.job,
      candidate: grant.candidate, started, tMs, dMs, spec: fixedSpec, reportSha256 };
    const accepted = once(process, "message", { signal: controller.signal });
    process.send?.(proposal, error => { if (error) lost(); });
    const [reply] = await Promise.race([accepted, interrupted]) as [Record<string, unknown>];
    const receipt = Buffer.from(JSON.stringify([process.ppid, process.pid, proposal]));
    if (typeof reply.signature !== "string" || !verify(null, receipt, owner, Buffer.from(reply.signature, "base64"))) {
      throw new Error("Invalid completion receipt");
    }
    left();
    renameSync(pending, result.reportPath);
    left();
    return result;
  } finally {
    controller.abort();
    clearTimeout(timer);
    process.off("disconnect", lost);
  }
}
