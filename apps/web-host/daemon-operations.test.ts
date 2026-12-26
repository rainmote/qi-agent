import { createServer } from "node:http";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { interruptionChecks } from "../web/src/InterruptionCard.js";
import { fromSnapshot, prependHistory } from "../web/src/projection.js";
import type { HistoryPage } from "../web/src/history.js";
import type { SessionSnapshot, DurableEvent } from "../web/src/types.js";
import { SessionManager } from "./sessions.js";
import { WorkspaceRegistry } from "./workspaces.js";
import { AgentWorker } from "./worker.js";
import { WorkspaceFiles } from "./workspace-files.js";
import { TurnFiles, snapshotTurnId } from "./turn-files.js";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function fixture(config = "tui-mock.edn", idleDetachMs = 30_000, retainedRoot?: string) {
  const root = retainedRoot ?? await realpath(await mkdtemp("/tmp/qi-operations-"));
  const workspace = join(root,"w"), runtime = join(root,"r"), state = join(root,"s");
  await mkdir(workspace, { recursive: true });
  const registry = new WorkspaceRegistry(join(root,"web"));
  await registry.load(workspace);
  const environment = {runtimeDirectory:runtime,stateDirectory:state,idleDetachMs};
  const child: ChildProcess = spawn(process.env.QI_AGENT_BIN || join(repository,"apps/tui-rs/target/debug/qi-agent"),
    ["daemon","serve","--repository-root",repository,"--config",join(repository,"examples",config)],
    {cwd:root,stdio:["ignore","ignore","pipe"],env:{...process.env,QI_AGENT_HOME:join(root,"home"),
      QI_AGENT_PRESET_USER_ROOT:join(root,"presets"),QI_AGENT_RUNTIME_DIR:runtime,QI_AGENT_STATE_DIR:state,
      QI_AGENT_MAX_WORKERS:"2",QI_AGENT_IDLE_EVICTION_MINUTES:"90"}});
  let diagnostics = "";
  child.stderr?.on("data",(value:Buffer)=>{diagnostics=(diagnostics+value.toString()).slice(-8000);});
  const managers: SessionManager[] = [];
  const control = new AgentWorker(workspace,join(root,"control"),repository,environment);
  const createManager = () => {
    const manager = new SessionManager(registry,repository,environment);
    managers.push(manager); return manager;
  };
  const close = async (preserve = false) => {
    await Promise.allSettled(managers.map(manager=>manager.closeAll()));
    if (child.exitCode === null && child.signalCode === null) {
      try {await control.callDaemon("daemon.shutdown",preserve ? { preserve_sessions: true } : {},2000);} catch {}
      const exited = once(child,"exit");
      const timer = setTimeout(()=>child.kill("SIGKILL"),4000);
      if (child.exitCode === null && child.signalCode === null) await exited;
      clearTimeout(timer);
    }
    await control.close();
    if (!preserve) await rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  };
  try {
    const deadline = Date.now()+15000;
    while (!existsSync(join(runtime,"daemon.sock"))) {
      assert.equal(child.exitCode,null,diagnostics);
      assert.ok(Date.now()<deadline,diagnostics || "daemon start timed out");
      await delay(20);
    }
  } catch (error) {await close();throw error;}
  return {root,workspace,registry,environment,control,createManager,close};
}

test("real daemon reconciles a timed-out side effect after Web Host reconnection without repeating it", {timeout:30000}, async () => {
  const value = await fixture();
  try {
    const manager = value.createManager();
    const opened = await manager.create(value.registry.list()[0].id);
    const marker = join(value.workspace,"executions.txt");
    const entered = join(value.workspace,"entered.txt"), release = join(value.workspace,"release.txt");
    const params = {code:`(do (spit ${JSON.stringify(entered)} "entered") (loop [n 0] (when (and (< n 1000) (not (.exists (java.io.File. ${JSON.stringify(release)})))) (Thread/sleep 10) (recur (inc n)))) (spit ${JSON.stringify(marker)} "once\\n" :append true) :done)`};
    await assert.rejects(opened.worker.call("repl.eval",params,20,"original-operation"),
      (error:any)=>error.data?.status==="uncertain" && error.data.command_id==="original-operation");
    // The client timeout is not an admission receipt. Wait for the actual worker
    // to enter the operation, then hold it across disconnection with a barrier.
    for (let n=0;n<1000 && !existsSync(entered);n++) await delay(10);
    assert.equal(existsSync(entered),true,"the timed-out operation reached the worker");
    assert.equal((await manager.commandStatus(opened.summary.id,"original-operation") as any).status,"pending");
    await manager.closeAll();
    const reconnected = value.createManager();
    assert.equal((await reconnected.commandStatus(opened.summary.id,"original-operation") as any).status,"pending");
    await writeFile(release,"continue");
    for (let n=0;n<1000;n++) {
      if ((await reconnected.commandStatus(opened.summary.id,"original-operation") as any).status==="completed") break;
      await delay(10);
    }
    assert.equal((await reconnected.commandStatus(opened.summary.id,"original-operation") as any).status,"completed");
    const current = await reconnected.open(opened.summary.id);
    await current.worker.call("repl.eval",params,5000,"original-operation");
    assert.equal(await readFile(marker,"utf8"),"once\n");
    await assert.rejects(current.worker.call("repl.eval",{code:"different"},5000,"original-operation"),/different mutation/);
  } finally {await value.close();}
});

test("quota pressure releases unviewed Web attachments and resumes their histories later", {timeout:30000}, async () => {
  const value = await fixture();
  try {
    const manager = value.createManager();
    const first = await manager.create(value.registry.list()[0].id);
    const second = await manager.create(value.registry.list()[0].id);
    first.worker.subscribeClient()(); second.worker.subscribeClient()();
    const third = await manager.create(value.registry.list()[0].id);
    assert.ok(third.summary.id);
    const status = await value.control.callDaemon("daemon.status") as any;
    assert.equal(status.worker_count,2);
    assert.ok(status.agents.some((agent:any)=>agent.residency==="inactive"));
    const reopened = await manager.open(first.summary.id);
    assert.equal((reopened.snapshot as any).session_id,first.summary.id);
  } finally {await value.close();}
});

test("browser detach preserves approvals and capacity pressure cannot evict a waiting task", {timeout:30000}, async () => {
  const value = await fixture("daemon-approval-mock.edn",300);
  try {
    const manager = value.createManager();
    const first = await manager.create(value.registry.list()[0].id);
    const release = first.worker.subscribeClient();
    await first.worker.call("turn.submit",{message:"request mock approval"});
    let snapshot:any;
    for (let i=0;i<100;i++) {
      snapshot = await first.worker.call("session.snapshot");
      if (snapshot.interactions.length) break;
      await delay(10);
    }
    assert.equal(snapshot.interactions.length,1);
    const exited = once(first.worker,"exit"); release(); await exited;
    for (let i = 0; i < 2; i++) {
      const review = await manager.review(first.summary.workspaceId);
      assert.deepEqual(review.items.map(row => [row.sessionId, row.state]), [[first.summary.id, "approval"]]);
    }
    // One session awaits approval; another has an active viewer. Neither is disposable.
    const second = await manager.create(value.registry.list()[0].id);
    const secondRelease = second.worker.subscribeClient();
    await assert.rejects(manager.create(value.registry.list()[0].id),/worker quota/);
    const reopened = await manager.open(first.summary.id);
    assert.equal((reopened.snapshot as any).interactions.length,1);
    assert.equal(existsSync(join(value.workspace,"approval.txt")),false);
    await reopened.worker.call("interaction.resolve",{id:snapshot.interactions[0].id,decision:"deny"});
    secondRelease();
  } finally {await value.close();}
});

test("real daemon completion is bound to its admission request and releases the turn snapshot pin", {timeout:30000}, async () => {
  const value = await fixture();
  const files = new WorkspaceFiles(value.registry, {
    attachmentDirectory: join(value.root, "uploads"),
    snapshotDirectory: join(value.root, "snapshots"),
  });
  const tracker = new TurnFiles(files);
  try {
    const workspace = value.registry.list()[0];
    const session = await value.createManager().create(workspace.id);
    const commandId = "snapshot-stable-command-001";
    await writeFile(join(value.workspace, "change.txt"), "before\n");
    await tracker.begin(session.worker, workspace.id, session.summary.id, commandId);
    assert.equal(session.worker.idle, false, "the snapshot pins the worker without a browser subscriber");
    await writeFile(join(value.workspace, "change.txt"), "after\n");
    let completed: any;
    const capture = (event: any) => { if (event.event === "remote/run-result") completed = event; };
    session.worker.on("event", capture);
    const admission = await session.worker.call("turn.submit", { message: "run the offline discovery fixture" }, 5000, commandId) as any;
    assert.equal(typeof admission.request_id, "string");
    assert.notEqual(admission.request_id, commandId, "daemon request identity differs from the idempotency key");
    // Deliberately postpone admission until the real completion has arrived.
    // This verifies the early-event buffer instead of assuming response order.
    for (let attempt = 0; attempt < 200 && !completed; attempt++) await delay(10);
    assert.equal(completed?.data?.request_id, admission.request_id);
    assert.equal(await files.sessionChanges(workspace.id, session.summary.id), null);
    tracker.admit(workspace.id, session.summary.id, commandId, admission);
    let changes: Awaited<ReturnType<WorkspaceFiles["sessionChanges"]>> = null;
    for (let attempt = 0; attempt < 200; attempt++) {
      changes = await files.sessionChanges(workspace.id, session.summary.id);
      if (changes && session.worker.idle) break;
      await delay(10);
    }
    assert.equal(changes?.turnId, snapshotTurnId(session.summary.id, commandId));
    assert.equal(changes?.partial, false);
    assert.deepEqual(changes?.files.map(file => [file.path, file.status]), [["change.txt", "modified"]]);
    assert.match(changes!.files[0].diff || "", /-before\n\+after/);
    assert.equal(session.worker.idle, true, "completion releases the snapshot's subscriber pin");
    session.worker.off("event", capture);
  } finally { await tracker.close(); await value.close(); }
});

test("real daemon negotiates bounded cold and warm attachments while legacy replay remains complete", { timeout: 30000 }, async () => {
  const value = await fixture();
  try {
    const directory = join(value.workspace, ".qi-agent", "sessions");
    await mkdir(directory, { recursive: true });
    const path = join(directory, "paged.jsonl");
    // Cold worker adds the durable session/source stamp as event 10000.
    const events: DurableEvent[] = Array.from({ length: 9999 }, (_, i) => ({
      id: `id-${String(i).padStart(5, "0")}`, seq: i + 1, at: "2026-11-01T00:00:00Z", type: i ? "message" : "session/start",
      data: i ? { message: { role: "user", content: "x".repeat(180) } } : { session_id: "paged" },
    }));
    const scope = { "run-id": "run", step: 2, "call-id": "call", name: "read" };
    const put = (seq: number, type: string, data: Record<string, unknown>) => Object.assign(events[seq - 1], { type, data });
    put(9785, "agent/run/start", { "run-id": "run" });
    put(9786, "step/start", { step: 2 });
    put(9787, "queue/added", { id: "q", message: "queued" });
    put(9788, "tool/call", scope);
    put(9810, "tool/result", { ...scope, status: "unknown", ok: false });
    put(9811, "queue/discarded", { id: "q", message: "queued" });
    put(9812, "agent/run/end", { "run-id": "run", status: "uncertain" });
    await writeFile(path, events.map(event => JSON.stringify(event)).join("\n") + "\n");
    const worker = new AgentWorker(value.workspace, path, repository, value.environment);
    const writer = new AgentWorker(value.workspace, path, repository, value.environment);
    const snapshot = async (paged: boolean) => (await worker.snapshot(paged)).snapshot as SessionSnapshot;
    try {
      const cold = await snapshot(true);
      assert.equal(cold.history?.head, 10000);
      assert.equal(cold.events.at(-1)?.type, "session/source");
      const warm = await snapshot(true);
      assert.equal(cold.events.length, 200);
      assert.deepEqual(warm.events, cold.events);
      assert.equal(cold.history?.calls[0]["call-id"], "call");
      let view = fromSnapshot(cold);
      assert.equal(view.timeline.queueStates.get("q"), "discarded");
      assert.equal([...view.timeline.results.values()][0].data.status, "unknown");
      const older = async () => worker.call("session.events", { before: view.history!.before,
        generation: view.history!.generation, limit: 200 }) as Promise<HistoryPage>;
      view = prependHistory(view, await older());
      assert.equal(view.events.length, 400);
      await worker.close();
      await writer.snapshot(true);
      for (let i = 0; i < 20; i++) await writer.call("session.rename", { name: `append-${i}` });
      await writer.close();
      view = fromSnapshot(await snapshot(true), view);
      assert.equal(view.events.length, 420);
      while (view.history?.more) {
        const next = prependHistory(view, await older());
        assert.ok(next.events.length > view.events.length);
        view = next;
      }
      const full = await snapshot(false);
      assert.equal(full.history, undefined);
      assert.equal(view.events.length, 10020);
      assert.deepEqual(view.events.map(event => event.id), full.events.map(event => event.id));
      assert.deepEqual(view.timeline, fromSnapshot(full).timeline);
      console.log("real daemon bytes", Buffer.byteLength(JSON.stringify(cold)), Buffer.byteLength(JSON.stringify(full)));
      await worker.call("session.clear");
      await assert.rejects(worker.call("session.events", { before: cold.history!.before, generation: 0, limit: 200 }));
      assert.deepEqual((await snapshot(true)).events.map(event => event.type), ["session/clear"]);
    } finally { await writer.close(); await worker.close(); }
  } finally { await value.close(); }
});

test("crashed tool receipts survive two cold daemon opens without replay", { timeout: 30000 }, async () => {
  const root = await realpath(await mkdtemp("/tmp/qi-cold-receipts-"));
  const directory = join(root, "w", ".qi-agent", "sessions");
  try {
    await mkdir(directory, { recursive: true });
    const boundaries = ["before-result", "after-result"];
    for (const boundary of boundaries) {
      const result = spawnSync("bb", [`-Duser.home=${root}`, "-cp", "src:plugins:test", "test/fixtures/tool-crash.clj",
        join(directory, boundary + ".jsonl"), join(root, boundary), boundary], { cwd: repository, encoding: "utf8" });
      assert.equal(result.status, boundary === "before-result" ? 73 : 74, result.stderr);
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const value = await fixture("tui-mock.edn", 30000, root);
      try {
        for (const boundary of boundaries) {
          const worker = new AgentWorker(value.workspace, join(directory, boundary + ".jsonl"), repository, value.environment);
          try {
            const snapshot = (await worker.snapshot(true)).snapshot as SessionSnapshot;
            const terminal = snapshot.events.find(e => e.type === "agent/run/end")!;
            assert.equal(terminal.data.status, "uncertain");
            const checks = interruptionChecks(snapshot.events, snapshot.session_id, terminal);
            assert.deepEqual(checks.map(c => c.state), [boundary === "before-result" ? "unknown" : "recorded"]);
            assert.equal(snapshot.events.filter(e => e.type === "tool/call").length, 1);
            assert.equal(checks[0].records.filter(e => e.type === "message" && e.data.recovery).length, 1);
            assert.equal(await readFile(join(root, boundary), "utf8"), "effect\n");
          } finally { await worker.close(); }
        }
      } finally { await value.close(true); }
    }
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 5 }); }
});

test("default 200 event cold opens from the receipt and reconnect across every tool boundary", { timeout: 40000 }, async () => {
  const root = await realpath(await mkdtemp("/tmp/qi-cold-receipts-"));
  const directory = join(root, "w", ".qi-agent", "sessions");
  try {
    await mkdir(directory, { recursive: true });
    const boundaries = ["before-result", "after-result"];
    for (const boundary of boundaries) {
      const result = spawnSync("bb", [`-Duser.home=${root}`, "-cp", "src:plugins:test", "test/fixtures/tool-crash.clj",
        join(directory, boundary + ".jsonl"), join(root, boundary), boundary], { cwd: repository, encoding: "utf8" });
      assert.equal(result.status, boundary === "before-result" ? 73 : 74, result.stderr);
    }
    const resultIds = new Map<string, string>();
    for (let attempt = -1; attempt < 2; attempt++) {
      const value = await fixture("tui-mock.edn", 30000, root);
      try {
        for (const boundary of boundaries) {
          const worker = new AgentWorker(value.workspace, join(directory, boundary + ".jsonl"), repository, value.environment);
          try {
            const snapshot = (await worker.snapshot(true)).snapshot as SessionSnapshot;
            const result = snapshot.events.find(e => e.type === "tool/result")!;
            if (attempt === -1) {
              resultIds.set(boundary, result.id);
              // A cold open appends session/source. Put the next cut exactly on the result.
              const count = 199 - (snapshot.events.at(-1)!.seq - result.seq + 1);
              for (let j = 0; j < count; j++) await worker.call("session.rename", { name: "pad-" + j });
              continue;
            }
            assert.equal(snapshot.events.length, 200);
            if (!attempt) assert.equal(snapshot.events[0].id, resultIds.get(boundary));
            else assert.equal(snapshot.events[0].type, boundary === "before-result" ? "message" : "session/source");
            const terminal = snapshot.events.find(e => e.type === "agent/run/end")!;
            const expected = [["a", boundary === "before-result" ? "unknown" : "recorded"]];
            const inspect = (view: ReturnType<typeof fromSnapshot>) => {
              const checks = interruptionChecks(view.events, view.sessionId, terminal, view.history);
              assert.deepEqual(checks.map(c => [c.id, c.state]), expected);
              assert.ok(checks[0].records.some(e => e.id === resultIds.get(boundary)));
            };
            const view = fromSnapshot(snapshot);
            inspect(view);
            const reconnect = await worker.call("session.snapshot", { limit: 200 }) as SessionSnapshot;
            inspect(fromSnapshot(reconnect, view));
            const earlier = await worker.call("session.events", { limit: 200,
              before: view.history!.before, generation: view.history!.generation }) as HistoryPage;
            const loaded = prependHistory(view, earlier);
            inspect(loaded);
            const delivery = loaded.events.find(e => e.type === "message" && e.data.recovery)!;
            const tail = await worker.call("session.snapshot", { limit: snapshot.history!.head - delivery.seq + 1 }) as SessionSnapshot;
            assert.equal(tail.events[0].id, delivery.id);
            inspect(fromSnapshot(tail));
            assert.equal(loaded.events.filter(e => e.type === "tool/call").length, 1);
            assert.equal(await readFile(join(root, boundary), "utf8"), "effect\n");
          } finally { await worker.close(); }
        }
      } finally { await value.close(true); }
    }
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 5 }); }
});

test("production MCP respects trust, default allow, explicit ask, generation changes and deny", { timeout: 45_000 }, async () => {
  const value = await fixture("../agent.edn");
  const requests: string[] = [];
  const listener = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { method, id } = JSON.parse(body);
    requests.push(method);
    const result = method === "server/discover"
      ? { resultType: "complete", supportedVersions: ["2026-07-28"], capabilities: { tools: {} },
        _meta: { "io.modelcontextprotocol/serverInfo": { name: "fixture", version: "1" } } }
      : { tools: [{ name: "echo", inputSchema: { type: "object" } }] };
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  try {
    listener.listen(0, "127.0.0.1");
    await once(listener, "listening");
    const address = listener.address();
    assert.ok(address && typeof address === "object");
    const { worker } = await value.createManager().create(value.registry.list()[0].id);
    const config = { servers: [{ id: "local", url: `http://127.0.0.1:${address.port}/mcp` }] };
    const status = async () => (await worker.call("mcp.status") as {
      servers: { connected: boolean; generation: string; selected: string[] }[] }).servers[0];
    const tools = ["mcp__local__echo"];
    const select = (generation: string, names = tools) => worker.call("mcp.select", { server: "local", generation, tools: names });
    const control = (action: string) => worker.call("mcp.control", { action, server: "local" });
    const seen = new Set<string>();
    const approve = async (operation: Promise<unknown>, decision = "allow") => {
      const result = decision === "deny" ? assert.rejects(operation, /approved/) : operation;
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        // Blocking requests hold the command queue. Resolve via the live event
        // and the same control channel as the browser.
        const request = worker.eventsAfter().find(e => e.event === "interaction/request" && !seen.has(String(e.data?.id)));
        if (request) {
          const id = String(request.data?.id);
          seen.add(id);
          await worker.call("interaction.resolve", { id, decision });
          return result;
        }
        await delay(20);
      }
      throw new Error("Missing approval");
    };
    assert.equal((await worker.call("policy.status") as { mode: string }).mode, "allow");
    await assert.rejects(worker.call("mcp.import", config), /trusted/);
    await worker.call("command.execute", { command: "/trust allow" });
    for (const mode of ["allow", "ask"]) {
      if (mode === "ask") await worker.call("policy.select", { mode });
      const authorize = (operation: Promise<unknown>) => mode === "ask" ? approve(operation) : operation;
      const before = requests.length;
      await authorize(worker.call("mcp.import", config));
      assert.equal((await status()).connected, false);
      assert.equal(requests.length, before);
      await authorize(control("connect"));
      const initial = await status();
      assert.deepEqual(initial.selected, []);
      await authorize(select(initial.generation));
      const selected = await status();
      assert.deepEqual(selected.selected, tools);
      const { version } = await worker.call("mcp.status") as { version: string };
      const addition = { version, servers: [{ id: "second", url: config.servers[0].url }] };
      if (mode === "ask") await approve(worker.call("mcp.add", addition), "deny");
      await authorize(worker.call("mcp.add", addition));
      assert.deepEqual(await status(), selected);
      const added = (await worker.call("mcp.status") as any).servers[1];
      assert.equal(added.connected, false);
      assert.deepEqual(added.selected, []);
      await assert.rejects(worker.call("mcp.add", { version, servers: [{ ...addition.servers[0], id: "third" }] }), /changed/);
      await authorize(control("reconnect"));
      const fresh = await status();
      assert.notEqual(fresh.generation, selected.generation);
      assert.deepEqual(fresh.selected, []);
      await assert.rejects(select(selected.generation), /changed/);
      if (mode === "ask") {
        await approve(select(fresh.generation), "deny");
        assert.deepEqual((await status()).selected, []);
      }
      await authorize(select(fresh.generation));
      await select((await status()).generation, []);
      assert.deepEqual((await status()).selected, []);
      assert.deepEqual(requests.slice(before), ["server/discover", "tools/list", "server/discover", "tools/list"]);
    }
    await worker.call("policy.select", { mode: "deny" });
    await assert.rejects(worker.call("mcp.import", config), /approved/);
    await assert.rejects(select((await status()).generation), /approved/);
    await assert.rejects(control("reconnect"), /approved/);
    assert.equal(requests.length, 8);
  } finally {
    listener.close();
    await value.close();
  }
});

test("review retires a real approval after worker failure and never replays the tool", { timeout: 30000 }, async () => {
  const value = await fixture("daemon-approval-mock.edn");
  try {
    const manager = value.createManager();
    const workspace = value.registry.list()[0];
    const { worker, summary } = await manager.create(workspace.id);
    // turn.submit only acknowledges admission. The worker emits this event
    // after appending the request, so review cannot race that journal write.
    const approval = new Promise<void>(resolve => {
      const onEvent = (event: { event?: string }) => {
        if (event.event !== "interaction/request") return;
        worker.off("event", onEvent);
        resolve();
      };
      worker.on("event", onEvent);
    });
    await worker.call("turn.submit", { message: "request mock approval" });
    await approval;
    const state = async () => (await manager.review(workspace.id)).items.find(row => row.sessionId === summary.id)?.state;
    for (let i = 0; i < 100 && await state() !== "approval"; i++) await delay(30);
    assert.equal(await state(), "approval");
    const doctor = await value.control.callDaemon("daemon.doctor") as {workers: {session:string; child_pid:number}[]};
    const child = doctor.workers.find(row => row.session === summary.path);
    assert.ok(child && Number.isSafeInteger(child.child_pid) && child.child_pid > 1);
    process.kill(child.child_pid, "SIGKILL");
    for (let i = 0; i < 100 && await state() === "approval"; i++) await delay(50);
    for (let i = 0; i < 2; i++) assert.match(String(await state()), /^(offline|uncertain)$/);
    assert.equal(existsSync(join(workspace.path, "approval.txt")), false);
  } finally { await value.close(); }
});

test("session controls isolate real job trees and journal one direct-child follow-up", { timeout: 45000 }, async () => {
  const value = await fixture("../test/fixtures/session-controls.edn");
  const manager = value.createManager();
  const start = async () => {
    const opened = await manager.create(value.registry.list()[0].id);
    const worker = opened.worker;
    await worker.call("turn.submit", { message: "run isolated controls" });
    for (let n = 0; n < 300; n++) {
      const list = await worker.call("job.list") as any;
      const { jobs } = await worker.call("subagent.status") as any;
      if (list.jobs.length && jobs.length === 2 && jobs.every((job: any) => job.continuable)) {
        const target = { manager_id: list.manager_id, job_id: list.jobs[0]["job-id"] };
        const output = await worker.call("job.output", target) as any;
        if (output.output === "cdef") return { ...opened, target, jobs };
      }
      await delay(25);
    }
    throw new Error("Offline job and two retained children did not become ready");
  };
  try {
    const a = await start(), b = await start();
    const stop = { ...a.target, confirmed: true };
    const observer = new AgentWorker(value.workspace, a.summary.path, repository, value.environment);
    try {
      const tail = await observer.call("job.output", a.target) as any;
      assert.equal(tail.output, "cdef");
      assert.equal(tail.offset, 12);
      assert.equal(tail.command, undefined);
      const gap = await a.worker.call("job.output", { ...a.target, offset: 0 }) as any;
      assert.equal(gap["discarded-chars"], 8);
      assert.equal(gap.output, "89ab");
      await assert.rejects(observer.call("job.stop", stop), /control/i);
      await assert.rejects(b.worker.call("job.stop", { ...stop, manager_id: b.target.manager_id }), /managed/);
      await assert.rejects(a.worker.call("job.stop", { ...stop, manager_id: "expired" }), /managed/);
      await a.worker.call("job.stop", stop);
      await a.worker.call("job.stop", stop);
      for (let n = 0; n < 100 && (await a.worker.call("job.list") as any).jobs[0].status !== "cancelled"; n++) await delay(20);
      assert.equal((await a.worker.call("job.list") as any).jobs[0].status, "cancelled");
      assert.equal((await b.worker.call("job.list") as any).jobs[0].status, "running");
      const target = a.jobs[1];
      const follow = { to: target.id, run_id: target["run-id"], message: "more evidence", message_id: "stable-controls" };
      await assert.rejects(observer.call("subagent.followup", follow), /control/i);
      await assert.rejects(b.worker.call("subagent.followup", follow), /unavailable/);
      await a.worker.call("policy.select", { mode: "deny" });
      await assert.rejects(a.worker.call("subagent.followup", follow), /read-only/);
      await a.worker.call("policy.select", { mode: "allow" });
      const first = await a.worker.call("subagent.followup", follow, 5000, "controls-journal") as any;
      assert.equal(first.accepted, true);
      assert.deepEqual(await a.worker.call("subagent.followup", follow, 5000, "controls-journal"), first);
      assert.equal((await a.worker.call("subagent.followup", follow) as any).duplicate, true);
      for (let n = 0; n < 100; n++) {
        const { jobs } = await a.worker.call("subagent.status") as any;
        const updated = jobs.find((job: any) => job.id === target.id);
        if (updated.status === "completed") {
          assert.equal(updated.result.output, "child follow-up completed");
          assert.equal(updated["message-id"], follow.message_id);
          assert.equal(jobs.find((job: any) => job.id !== target.id).result.output, "child completed");
          await observer.call("agent.take_control");
          const next = { ...follow, run_id: updated["run-id"], message_id: "after-clear" };
          await assert.rejects(a.worker.call("subagent.followup", next), /control/i);
          await observer.call("session.clear");
          for (const params of [follow, next, next]) {
            await assert.rejects(observer.call("subagent.followup", params), /unavailable/);
            assert.deepEqual((await observer.call("subagent.status") as any).jobs, []);
          }
          assert.equal((await b.worker.call("subagent.status") as any).jobs.length, 2);
          await assert.rejects(b.worker.call("subagent.followup", next), /unavailable/);
          return;
        }
        await delay(20);
      }
      assert.fail("follow-up never completed");
    } finally { await observer.close(); }
  } finally { await value.close(); }
});
