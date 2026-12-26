import { reviewSessions } from "./session-review.js";
import type { Workspace, SessionSummary } from "./types.js";
import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startWebHost } from "./server.js";
import { WorkspaceRegistry } from "./workspaces.js";
import { SessionManager } from "./sessions.js";

const event = (id: string, type: string, data: object) => JSON.stringify({ id, type, data }) + "\n";
const start = (id: string) => event("first", "session/start", { session_id: id }) + event("title", "session/name", { name: "同名" });
const run = event("run", "agent/run/start", { "run-id": "r" });
const end = (status: string) => event("end", "agent/run/end", { "run-id": "r", status });

for (const search of [true, false]) test(search ? "search only current public text and retire stale locators" : "review interrupted runs without opening a worker", async () => {
  const root = await mkdtemp(join(tmpdir(), "qi-review-"));
  const workspace = join(root,"w"), other = join(root,"other");
  const dir = (path: string) => join(path, ".qi-agent", "sessions");
  for (const path of [workspace, other]) await mkdir(dir(path), { recursive: true });
  const host = await startWebHost({ workspace, port: 0, stateDirectory: join(root,"state"), token:"review",
    codexAuthFile: join(root,"missing") });
  try {
    const workspaceId = host.workspaces.list()[0].id;
    await host.workspaces.add(other);
    const path = join(dir(workspace),"a.jsonl");
    const query = search ? "中文 E402" : undefined;
    const request = async (offset = 0) => {
      const response = await fetch(`http://127.0.0.1:${host.port}/api/session-review`, {
        method:"POST", headers:{ Authorization:"Bearer review", "Content-Type":"application/json" },
        body:JSON.stringify({ workspaceId, query, offset }) });
      assert.equal(response.status, 200);
      return (await response.json() as any).result;
    };
    const message = (id:string, role:string, content:unknown) => event(id,"message",{ message:{role, content, reasoning_content:query, tool_calls:[{arguments:query}] } });
    await writeFile(join(dir(other),"b.jsonl"), start("b") + run + message("foreign","user",query));
    if (search) {
      await writeFile(path, start("a") + message("early","assistant",[{type:"text",text:query},{type:"attachment",text:"secret"}])
        + message("tool","tool",query) + message("system","system",query) + message("hidden","user",[{type:"attachment",text:query}])
        + Array.from({length:220},(_,i)=>message(String(i),"user",i<20?query:"other")).join(""));
      const result = await request();
      assert.equal(result.items.length,20);
      assert.equal(result.next,20);
      assert.deepEqual((await request(20)).items.map((item:any)=>[item.eventId,item.seq,item.excerpt]), [["early",3,query]]);
      await appendFile(path,event("clear","session/clear",{}));
      assert.deepEqual((await request()).items,[]);
      await appendFile(path,message("new","user",query));
      assert.equal((await request()).items[0].generation,227);
    } else {
      await writeFile(path,start("a")+run+event("tool","tool/call",{"run-id":"r"}));
      for (const status of ["completed","cancelled","uncertain"]) await writeFile(join(dir(workspace),status+".jsonl"),start(status)+run+end(status));
      for (let i=0;i<2;i++) assert.deepEqual((await request()).items.map((item:any)=>item.state).sort(),["offline","uncertain"]);
      await appendFile(path,end("completed"));
      assert.deepEqual((await request()).items.map((item:any)=>item.state),["uncertain"]);
      await rm(join(dir(workspace),"uncertain.jsonl"));
    }
    const broken = join(dir(workspace),"broken.jsonl");
    await writeFile(broken, start("root") + message("secret","user","secret " + query)
      + event("transition","session/fork",{ session_id:"broken", parent_session_id:"missing" }) + run);
    const healthy = join(dir(workspace),"healthy.jsonl");
    if (!search) await writeFile(healthy,start("healthy") + run);
    const partial = await request();
    assert.equal(partial.incomplete, true);
    assert.doesNotMatch(JSON.stringify(partial), /secret|broken|missing/);
    assert.deepEqual(partial.items.map((item:any)=>item.sessionId), search ? ["a"] : ["healthy"]);
    if (!search) await rm(healthy);
    await rm(broken);
    await rename(path,path+".archived");
    assert.deepEqual((await request()).items,[]);
    await rename(path+".archived",path);
    await host.workspaces.remove(workspaceId);
    await assert.rejects(request(), /400|403|404/);
  } finally { await host.close(); await rm(root,{recursive:true,force:true}); }
});

test("five concurrent sessions correlate live run IDs, isolate branches and accept late terminals", async () => {
  const root = await mkdtemp(join(tmpdir(), "qi-review-five-"));
  // Exercise a temporary-directory alias even on hosts where /tmp is canonical.
  const target = join(root, "workspace"), alias = join(root, "alias");
  await mkdir(join(target, ".qi-agent", "sessions"), { recursive: true });
  await symlink(target, alias, "dir");
  const registry = new WorkspaceRegistry(join(root, "state"));
  const workspace = await registry.add(alias);
  assert.equal(workspace.path, await realpath(target));
  const path = (id: string) => join(workspace.path, ".qi-agent", "sessions", id + ".jsonl");
  const requests: string[] = [];
  const manager = new SessionManager(registry, root, {}, (_cwd, _path, _repo, environment) => ({
    async callDaemon(method: string) {
      requests.push(method);
      assert.equal(environment.allowLaunch, false);
      return ["waiting", "live", "lost"].map(id => ({
        workspace_path: workspace.path, session_path: path(id), session_id: id, residency: "resident",
        active_run_id: id === "lost" ? "previous-run" : "r", pending_count: id === "live" ? 0 : 1,
      }));
    },
    async close() {},
  }));
  try {
    for (const id of ["completed","cancelled","waiting","live","lost"]) {
      await writeFile(path(id), start(id) + run + (["completed","cancelled"].includes(id) ? end(id) : "")
        + (id === "lost" ? event("call","tool/call",{"run-id":"r","call-id":"lost"}) : ""));
    }
    for (let i=0;i<2;i++) {
      const result = await manager.review(workspace.id);
      assert.deepEqual(Object.fromEntries(result.items.map(item => [item.sessionId,item.state])),
        { waiting:"approval", live:"running", lost:"offline" });
    }
    await appendFile(path("lost"),end("completed"));
    await appendFile(path("live"),end("cancelled"));
    assert.deepEqual((await manager.review(workspace.id)).items.map(item=>item.sessionId), ["waiting"]);
    const fork = start("parent") + run + event("before","message",{message:{ role:"assistant", content:"inherited" }})
      + event("fork","session/fork",{session_id:"child", parent_session_id:"parent"})
      + event("conflict","message",{session_id:"parent",message:{role:"user",content:"inherited"}})
      + event("summary","message",{message:{role:"user","context-summary":true,content:"inherited"}});
    await writeFile(path("child"),fork);
    assert.deepEqual((await manager.review(workspace.id,"inherited")).items.map(item => [item.sessionId,item.origin,item.eventId]),
      [["child","fork","before"]]);
    assert.deepEqual((await manager.review(workspace.id)).items.map(item=>item.sessionId), ["waiting"]);
    assert.deepEqual(requests, Array(4).fill("agent.list"));
    await appendFile(path("child"),event("clear","session/clear",{}));
    const cold = new SessionManager(registry, root);
    try { assert.deepEqual((await cold.review(workspace.id,"inherited")).items, []); }
    finally { await cold.closeAll(); }
    const pending = assert.rejects(manager.review(workspace.id, "inherited"), /revoked|allowlisted/);
    await registry.remove(workspace.id);
    await pending;
  } finally { await manager.closeAll(); await rm(root,{ recursive:true, force:true }); }
});

test("clear retires delayed outcomes and checkout keeps only the active path across cold scans", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "qi-path-")));
  const path = join(root, "history.jsonl");
  const scan = async (query?: string) => (await reviewSessions({ id: "w", path: root } as Workspace,
    [{ id: "s", path, workspaceId: "w", eventCount: 12 } as SessionSummary], [], query, 0, () => {})).items;
  try {
    const msg = (id: string, extra = {}) => event(id, "message", { ...extra, message: { role: "assistant", content: "text " + id } });
    const late = { run_id: "r", status: "uncertain", host_arbitrated: true };
    await writeFile(path, start("s") + run + msg("old") + end("cancelled") + event("clear", "session/clear", {})
      + event("late", "agent.run/end", late) + event("later", "agent/run/end", { ...late, "run-id": "r" })
      + msg("shared") + msg("abandoned") + JSON.stringify({ id: "checkout", type: "session/compaction",
        parent_id: "shared", data: { checkout_event_id: "shared" } }) + "\n"
      + event("compacted", "session/compaction", { replacement_messages: [] }) + msg("current")
      + msg("foreign", { session_id: "other" }) + msg("wrong-run", { run_id: "r" }));
    for (let i = 0; i < 2; i++) {
      assert.deepEqual(await scan(), []);
      assert.deepEqual((await scan("text")).map(x => [x.eventId, x.seq, x.checkout]),
        [["current", 13, "checkout"], ["shared", 9, "checkout"]]);
    }
    await appendFile(path, event("fresh", "agent/run/start", { "run-id": "new" })
      + event("ended", "agent/run/end", { "run-id": "new", status: "uncertain" }));
    assert.deepEqual((await scan()).map(x => x.runId), ["new"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("assistant checkout reconciles only the visible run in this generation", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "qi-checkout-")));
  const path = join(root, "a.jsonl");
  const scan = async () => (await reviewSessions({ id: "w", path: root } as Workspace,
    [{ id: "a", path, workspaceId: "w" } as SessionSummary], [], undefined, 0, () => {})).items;
  try {
    const visible = start("a") + run + event("answer","message",{ run_id:"r", message:{ role:"assistant",content:"done" } });
    const checkout = JSON.stringify({ id:"checkout", type:"session/compaction", parent_id:"answer", data:{ checkout_event_id:"answer" } }) + "\n";
    const side = event("side","agent/run/start",{ run_id:"other" }) + event("failed","agent/run/end",{ run_id:"other", status:"failed" });
    await writeFile(path, visible + end("completed") + side + checkout);
    assert.deepEqual(await scan(), []);
    for (const extra of ["", event("foreign","agent.run/end",{ run_id:"r",session_id:"foreign",status:"completed" })]) {
      await writeFile(path, visible + extra + side + checkout);
      assert.deepEqual((await scan()).map(x => [x.runId,x.state]), [["r","offline"]]);
    }
  } finally { await rm(root,{recursive:true,force:true}); }
});

test("review rejects a journal append during the scan", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "qi-review-append-")));
  const path = join(root, "a.jsonl");
  try {
    await writeFile(path, start("a") + run);
    let checks = 0;
    await assert.rejects(reviewSessions({ id: "w", path: root } as Workspace,
      [{ id: "a", path, workspaceId: "w" } as SessionSummary], [], undefined, 0, () => {
        // First check admits the session, second check reads its first record.
        if (++checks === 2) appendFileSync(path, end("completed"));
      }), /Session changed during review/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
