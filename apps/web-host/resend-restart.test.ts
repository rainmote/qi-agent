import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startWebHost } from "./server.js";
import type { SessionSnapshot } from "../web/src/types.js";
import { resendReceipt } from "../web/src/resend.js";

test("offline Host restart reopens the original resend receipt and fences new command IDs", { timeout: 45_000 }, async () => {
  const root = await mkdtemp("/tmp/qi-resend-");
  const workspace = join(root, "workspace"), preset = join(root, "presets", "offline");
  const env = { QI_AGENT_HOME: join(root, "home"), QI_AGENT_PRESET_USER_ROOT: join(root, "presets") };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  const options = { port: 0, workspace, stateDirectory: join(root, "web"), codexAuthFile: join(root, "missing-auth") };
  let host: Awaited<ReturnType<typeof startWebHost>> | undefined;
  try {
    await mkdir(workspace);
    await mkdir(preset, { recursive: true });
    await writeFile(join(preset, "preset.edn"), '{:name "Offline resend"}');
    await copyFile(join(import.meta.dirname, "../../test/fixtures/web-interaction-mock.edn"), join(preset, "agent.edn"));
    Object.assign(process.env, env);
    host = await startWebHost(options);
    const { worker, summary } = await host.sessions.create(host.workspaces.list()[0].id, "Resend", "offline");
    const waitFor = async (ready: (snapshot: SessionSnapshot) => boolean) => {
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        const snapshot = await worker.call("session.snapshot") as SessionSnapshot;
        if (ready(snapshot)) return snapshot;
        await delay(30);
      }
      throw new Error("Offline worker did not reach expected state");
    };
    await worker.call("command.execute", { command: "/trust allow" });
    await worker.call("turn.submit", { message: "start" });
    await waitFor(s => s.interactions.length > 0);
    const { id } = await worker.call("turn.follow-up", { message: "once" }) as { id: string };
    await worker.call("turn.abort");
    await waitFor(s => s.state.phase === "idle" && s.events.some(e => e.type === "queue/discarded"));
    const resend = { session_id: summary.id, generation: "initial", queue_id: id, confirmed: true as const };
    const params = { message: "once", resend };
    await worker.call("turn.submit", params, 5000, "resend-original");
    const before = await waitFor(s => s.state.phase === "idle" && !!resendReceipt(s.events, resend)?.run);
    await host.close();
    host = await startWebHost(options);
    const reopened = await host.sessions.open(summary.id);
    const snapshot = reopened.snapshot as SessionSnapshot;
    assert.deepEqual(resendReceipt(snapshot.events, resend), resendReceipt(before.events, resend));
    await assert.rejects(reopened.worker.call("turn.submit", params, 5000, "resend-duplicate"), /already claimed/);
    const after = await reopened.worker.call("session.snapshot") as SessionSnapshot;
    assert.equal(after.events.filter(e => e.type === "agent/run/start" && e.data.resend).length, 1);
    await reopened.worker.call("session.clear");
    await assert.rejects(reopened.worker.call("turn.submit", params, 5000, "resend-original"));
    await assert.rejects(reopened.worker.call("turn.submit", params, 5000, "resend-cleared"));
    await host.close();
    host = await startWebHost(options);
    const cleared = await host.sessions.open(summary.id);
    assert.equal(resendReceipt((cleared.snapshot as SessionSnapshot).events, resend), null);
    await assert.rejects(cleared.worker.call("turn.submit", params, 5000, "resend-original"));
    await assert.rejects(cleared.worker.call("turn.submit", params, 5000, "resend-after-reopen"));
    const page = await cleared.worker.call("session.snapshot", { limit: 200 }) as SessionSnapshot;
    assert.ok(!page.events.some(e => e.type === "agent/run/start" || e.type === "message"));
    const lookup = await cleared.worker.call("session.snapshot", { limit: 1, resend_lookup: resend }) as
      SessionSnapshot & { resend_audit: { retired_by: { id: string }; records: SessionSnapshot["events"] } };
    assert.equal(lookup.events.length, 1);
    assert.equal(lookup.resend_audit.retired_by.id, page.history!.origin!.id);
    assert.equal(resendReceipt(lookup.resend_audit.records, resend)?.run, resendReceipt(before.events, resend)?.run);
    assert.equal((await cleared.worker.call("turn.submit", { message: "independent" }) as { accepted: boolean }).accepted, true);
  } finally {
    await host?.close();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
});
