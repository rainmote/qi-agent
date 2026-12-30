import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { appendFile, copyFile, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startWebHost } from "./server.js";
import { snapshotTurnId } from "./turn-files.js";
import { SessionManager } from "./sessions.js";

const repository = resolve(import.meta.dirname, "../..");
const record = (type: string, seq: number, data: unknown) => JSON.stringify({
  type, seq, id: `s${seq}`, at: seq === 1 ? "2026-12-28T00:00:00Z" : "2030-12-29T12:00:00Z", data,
}) + "\n";
const start = (session_id: string) => record("session/start", 1, { session_id });

async function twins(t: TestContext, setup?: (sibling: string, projects: string[]) => Promise<void>) {
  const root = await realpath(await mkdtemp("/tmp/qi-route-"));
  const preset = join(root, "presets", "offline"), config = join(preset, "agent.edn");
  const projects = [join(root, "alpha"), join(root, "beta")];
  const paths = projects.map(project => join(project, ".qi-agent", "sessions", "one.jsonl"));
  const sibling = join(dirname(paths[0]), "two.jsonl");
  let daemon: ChildProcess | undefined, server: Awaited<ReturnType<typeof startWebHost>> | undefined;
  t.after(async () => {
    try { await server?.close(); } finally {
      if (daemon?.pid && daemon.exitCode === null && daemon.signalCode === null) {
        const exit = once(daemon, "exit"), timer = setTimeout(() => daemon?.kill("SIGKILL"), 4000);
        try { await exit; } finally { clearTimeout(timer); }
      }
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  await mkdir(preset, { recursive: true });
  await mkdir(join(root, "home"));
  await copyFile(join(repository, "examples/tui-mock.edn"), config);
  await writeFile(join(preset, "preset.edn"), '{:name "Offline" :order 0}');
  for (const path of paths) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, start("same"));
  }
  await writeFile(sibling, start("diff"));
  await setup?.(sibling, projects);
  const host = server = await startWebHost({ port: 0, workspace: projects[0], stateDirectory: join(root, "web"),
    codexAuthFile: join(root, "no-subscription.json") });
  const a = host.workspaces.list()[0].id, b = (await host.workspaces.add(projects[1])).id;
  const env = host.sessions.daemonEnvironment;
  daemon = spawn(process.env.QI_AGENT_BIN || join(repository, "apps/tui-rs/target/debug/qi-agent"),
    ["daemon", "serve", "--repository-root", repository, "--config", config], {
      cwd: root, stdio: ["ignore", "ignore", "inherit"], env: { ...process.env,
        QI_AGENT_HOME: join(root, "home"), QI_AGENT_PRESET_USER_ROOT: join(root, "presets"),
        QI_AGENT_RUNTIME_DIR: env.runtimeDirectory, QI_AGENT_STATE_DIR: env.stateDirectory,
        QI_AGENT_ATTACHMENT_DIR: env.attachmentDirectory, QI_AGENT_PROVIDER_SETTINGS_FILE: env.providerSettingsPath,
        QI_AGENT_MAX_WORKERS: "2" },
    });
  const deadline = Date.now() + 15000;
  while (!existsSync(join(env.runtimeDirectory!, "daemon.sock"))) {
    assert.equal(daemon.exitCode, null);
    assert.ok(Date.now() < deadline, "daemon startup timed out");
    await delay(20);
  }
  const origin = new URL(host.url).origin;
  async function request(resource: string, input?: unknown) {
    const response = await fetch(`${origin}/api/${resource}`, { method: input ? "POST" : "GET",
      headers: { Authorization: `Bearer ${host.token}`, Origin: origin, "Content-Type": "application/json" },
      body: input ? JSON.stringify(input) : undefined });
    return { status: response.status, body: await response.json() };
  }
  const route = (action: string, workspace?: string, input?: unknown) =>
    request(`sessions/same/${action}${workspace ? `?workspace=${workspace}` : ""}`, input);
  const rename = (workspace: string | undefined, name: string, commandId: string) =>
    route("rpc", workspace, { method: "session.rename", params: { name }, commandId });
  for (const workspace of [a, b]) {
    const opened = await route("open", workspace, {});
    assert.equal(opened.body.result?.session.workspaceId, workspace, JSON.stringify(opened.body.error));
    assert.equal((await rename(workspace, workspace === a ? "alpha" : "beta", "shared-command")).status, 200);
  }
  assert.equal((await route("operations/shared-command")).status, 400);
  return { host, paths, sibling, a, b, route, request, rename };
}

test("growing sibling with an overwritten interior fork ID blocks hot open, receipt and durable rename", { timeout: 45000 }, async t => {
  const event = (seq: number, type: string, data: unknown) => JSON.stringify({
    seq, id: `s${seq}`, parent_id: `s${seq - 1}`, at: "2026-12-28T01:00:00Z", type, data,
  }) + "\n";
  const message = (seq: number, content: string) => event(seq, "message", { message: { role: "user", content } });
  const fork = (id: string) => start("base") + message(2, "A".repeat(2048))
    + event(3, "session/fork", { parent_session_id: "base", session_id: id }) + message(4, "B".repeat(2048));
  const { a, paths, sibling, host, route, request, rename } = await twins(t, path => writeFile(path, fork("diff")));
  const ids = async () => (await request(`sessions?workspace=${a}`)).body.result.map((r: { id: string }) => r.id).sort();
  assert.deepEqual(await ids(), ["diff", "same"]);
  const before = await readFile(sibling, "utf8"), inode = (await stat(sibling)).ino;
  await writeFile(sibling, fork("same") + message(5, "new message"));
  const after = await readFile(sibling, "utf8");
  assert.equal((await stat(sibling)).ino, inode);
  assert.equal(after.slice(0, 1024), before.slice(0, 1024));
  assert.equal(after.slice(before.length - 1024, before.length), before.slice(-1024));
  assert.equal(JSON.parse(after.split("\n")[2]).data.session_id, "same");
  const hot = await route("open", a, {}), scan = await ids(), receipt = await route("operations/shared-command", a);
  const change = await rename(a, "BAD-INTERIOR", "bad-interior");
  host.sessions.catalog.invalidate(sibling);
  assert.deepEqual(await ids(), ["same", "same"]);
  const retry = await rename(a, "BAD-AFTER-INVALIDATION", "bad-after-invalidation");
  const durable = (await readFile(paths[0], "utf8")).includes("BAD-");
  const statuses = [hot, receipt, change, retry].map(r => r.status);
  console.log(JSON.stringify({ interior: [before.length, after.length], scan, statuses, durable }));
  assert.deepEqual({ scan, statuses, durable }, { scan: ["same", "same"], statuses: [400, 400, 400, 400], durable: false });
  for (const r of [hot, receipt, change, retry]) assert.match(r.body.error.message, /ambiguous/i);
});

for (const count of [1, 6]) test(`2000 transcripts remain usable during 25ms appends to ${count} siblings`, { timeout: 60000 }, async t => {
  const { host, a, paths, sibling, route, rename } = await twins(t, async (other, projects) => {
    for (const project of projects) {
      await mkdir(join(project, "apps/tui-rs/src"), { recursive: true });
      await writeFile(join(project, "README.md"), "Offline review fixture");
      await writeFile(join(project, "apps/tui-rs/src/example.rs"), "// ToolGroup");
    }
    for (let i = 2; i < 2000; i += 40) {
      await Promise.all(Array.from({ length: Math.min(40, 2000 - i) }, (_, j) =>
        writeFile(join(dirname(other), `a${i + j}.jsonl`), start(`unique${i + j}`))));
    }
  });
  const busyFiles = Array.from({ length: count }, (_, i) => i ? join(dirname(sibling), `a${i + 1}.jsonl`) : sibling);
  const writes = busyFiles.map(() => 0);
  const results: Array<{ action: string; status: number; ms: number; appends: number; reads: number;
    bytes: number; reason?: string; accepted?: boolean }> = [];
  let running = true, seq = 1;
  const writer = (async () => {
    while (running) {
      const i = seq++ % count;
      await appendFile(busyFiles[i], record("message", ++writes[i] + 1, { message: { role: "assistant", content: `other progress ${seq}` } }));
      await delay(25);
    }
  })();
  const query = async (action: string, request: () => ReturnType<typeof route>) => {
    const before = host.sessions.catalog.statistics, started = performance.now(), n = seq;
    const { status, body } = await request();
    const after = host.sessions.catalog.statistics;
    results.push({ action, status, ms: performance.now() - started, appends: seq - n, reads: after.directoryReads - before.directoryReads,
      bytes: after.bytesRead - before.bytesRead, reason: body.error?.message, accepted: body.result?.accepted });
    return body.result;
  };
  const submit = async (mark: string) => {
    const result = await query(mark, () => route("rpc", a, { sessionId: "same", workspaceId: a, method: "turn.submit",
      params: { message: mark }, commandId: mark }));
    if (result) {
      assert.equal(result.accepted, true);
      for (let i = 0; i < 60 && !(await readFile(paths[0], "utf8")).includes(mark); i++) await delay(50);
    }
  };
  try {
    await delay(count * 25 + 10);
    await query("open", () => route("open", a, {}));
    const receipt = await query("receipt", () => route("operations/shared-command", a));
    if (receipt) assert.equal(receipt.status, "completed");
    await submit("BUSY-SUBMIT");
    for (let i = 0; i < 5; i++) {
      await delay(26);
      await query(`rename-${i}`, () => rename(a, `busy-${i}`, `busy-rename-${i}`));
    }
  } finally { running = false; await writer; }
  await delay(350);
  await submit("QUIET-SUBMIT");
  await delay(350);
  const durable = await Promise.all(paths.map(async path => {
    const messages = (await readFile(path, "utf8")).trim().split("\n").map(line => JSON.parse(line))
      .filter(e => e.type === "message" && e.data.message?.role === "user").map(e => e.data.message.content);
    return messages.filter(s => s === "BUSY-SUBMIT" || s === "QUIET-SUBMIT");
  }));
  console.log(JSON.stringify({ busyWriters: count, writes, results, durable }));
  assert.ok(writes.every(n => n > 0));
  assert.deepEqual(results.map(r => r.status), Array(9).fill(200));
  assert.deepEqual(durable, [["BUSY-SUBMIT", "QUIET-SUBMIT"], []]);
});

test("in-place sibling rewrite blocks hot reads, durable rename, receipts and the newer @session excerpt", { timeout: 45000 }, async t => {
  const { paths, sibling, a, route, request, rename } = await twins(t);
  const dir = dirname(sibling), before = await stat(dir, { bigint: true });
  await writeFile(sibling, start("same") + record("message", 2, { message: { role: "user", content: "SIBLING-CONTENT" } }));
  const after = await stat(dir, { bigint: true });
  const hot = [await route("open", a, {}), await rename(a, "HOT-AMBIGUOUS", "hot-ambiguity"), await route("operations/shared-command", a)];
  const list = await request(`sessions?workspace=${a}`);
  assert.deepEqual(list.body.result.map((row: { id: string }) => row.id), ["same", "same"]);
  const cold = [await route("open", a, {}), await rename(a, "COLD-AMBIGUOUS", "cold-ambiguity")];
  const ref = await request(`workspaces/${a}/resolve-references`, { message: '@session:"same"' });
  const responses = [...hot, ...cold, ref];
  const statuses = responses.map(r => r.status), written = (await readFile(paths[0], "utf8")).includes("-AMBIGUOUS");
  const leaked = JSON.stringify(ref.body).includes("SIBLING-CONTENT");
  console.log(JSON.stringify({ sameDirectoryTimes: before.ctimeNs === after.ctimeNs && before.mtimeNs === after.mtimeNs, statuses, written, leaked }));
  assert.deepEqual({ statuses, written, leaked }, { statuses: [400, 400, 400, 400, 400, 400], written: false, leaked: false });
  for (const response of responses) assert.match(response.body.error.message, /ambiguous/i);
  await writeFile(sibling, start("diff"));
  assert.equal((await route("open", a, {})).status, 200);
  await appendFile(sibling, record("session/fork", 2, { session_id: "same" }));
  assert.equal((await rename(a, "FORK-AMBIGUOUS", "fork-ambiguity")).status, 400);
  assert.equal((await readFile(paths[0], "utf8")).includes("FORK-AMBIGUOUS"), false);
});

test("duplicate discovered during beginTurn blocks actual dispatch and discards the snapshot and subscription", { timeout: 45000 }, async t => {
  const { host, paths, a, route, request } = await twins(t);
  const worker = await host.sessions.worker("same", a);
  const listeners = () => ["event", "exit", "reset"].map(name => worker.listenerCount(name));
  const before = listeners(), original = host.files.beginTurn.bind(host.files);
  let signal!: () => void, release!: () => void;
  const entered = new Promise<void>(r => { signal = r; }), paused = new Promise<void>(r => { release = r; });
  host.files.beginTurn = async (...args) => { signal(); await paused; return original(...args); };
  const commandId = "wait-duplicate", message = "AFTER-DUPLICATE-WAS-KNOWN";
  const send = route("rpc", a, { sessionId: "same", workspaceId: a, method: "turn.submit", params: { message }, commandId });
  try {
    await Promise.race([entered, send.then(r => { throw new Error(JSON.stringify(r)); })]);
    await writeFile(join(dirname(paths[0]), "three.jsonl"), start("same"));
    const rows = (await request(`sessions?workspace=${a}`)).body.result;
    assert.equal(rows.filter((row: {id: string}) => row.id === "same").length, 2);
    assert.equal((await route("open", a, {})).status, 400);
  } finally { release(); }
  const result = await send;
  const files = () => readFile(paths[0], "utf8");
  for (let i = 0; result.body.ok && i < 50 && !(await files()).includes(message); i++) await delay(50);
  const written = (await files()).includes(message), turn = snapshotTurnId("same", commandId);
  const snapshot = existsSync(join(host.files.snapshotDirectory, `${a}-${turn}.before.json`));
  console.log(JSON.stringify({ preflight: result.status, accepted: result.body.result?.accepted, written, snapshot }));
  assert.deepEqual([result.status, written, snapshot], [400, false, false]);
  assert.match(result.body.error.message, /ambiguous/i);
  assert.deepEqual(listeners(), before);
  assert.equal(worker.idle, true);
});

for (const change of ["sibling rewrite", "inode replacement", "revoke and re-add"]) {
  test(`preflight rejects ${change} after creating a snapshot without a list refresh`, { timeout: 45000 }, async t => {
    const { host, paths, sibling, a, route } = await twins(t);
    const original = host.files.beginTurn.bind(host.files);
    const workspace = host.workspaces.get(a);
    const commandId = "post-snapshot-check", message = "REJECT-BEFORE-TURN";
    const before = join(host.files.snapshotDirectory, `${a}-${snapshotTurnId("same", commandId)}.before.json`);
    let changed = false;
    host.files.beginTurn = async (...args) => {
      const created = await original(...args);
      assert.equal(existsSync(before), true);
      if (change === "sibling rewrite") await writeFile(sibling, start("same"));
      else if (change === "inode replacement") {
        await rename(paths[0], `${paths[0]}.old`);
        await writeFile(paths[0], start("same"));
      } else {
        await host.workspaces.remove(a);
        await host.workspaces.add(workspace.path);
      }
      changed = true;
      return created;
    };
    const response = await route("rpc", a, { method: "turn.submit", params: { message }, commandId });
    assert.equal(changed, true);
    assert.equal(response.status, 400);
    assert.match(response.body.error.message, /ambiguous|identity|revoked|allowlisted/i);
    assert.equal(existsSync(before), false);
    for (const path of [...paths, `${paths[0]}.old`]) {
      if (existsSync(path)) assert.equal((await readFile(path, "utf8")).includes(message), false);
    }
  });
}

test("removing A cannot redirect a legacy receipt, provider retry or durable rename to B", { timeout: 45000 }, async t => {
  const { host, paths, a, b, route, request, rename } = await twins(t);
  await host.workspaces.remove(a);
  const receipt = await route("operations/shared-command"), scoped = await route("operations/shared-command", b);
  assert.equal(scoped.body.result?.status, "completed");
  const reload = (await request("providers/reload", { sessionIds: ["same"] })).body.result;
  const marker = "UNSCOPED-AFTER-REVOKE", write = await rename(undefined, marker, "legacy-write");
  const durable = await Promise.all(paths.map(async path => (await readFile(path, "utf8")).includes(marker)));
  const observed = { receipt: receipt.status, matchesB: JSON.stringify(receipt.body.result) === JSON.stringify(scoped.body.result),
    applied: reload.applied.length, write: write.status, durable };
  console.log(JSON.stringify({ revokedTwin: observed }));
  assert.deepEqual(observed, { receipt: 400, matchesB: false, applied: 0, write: 400, durable: [false, false] });
  assert.equal(reload.failures[0].code, "ambiguous_session");
  assert.equal((await rename(a, marker, "removed-write")).status, 400);
  assert.equal((await rename(b, "EXPLICIT-B", "scoped-write")).status, 200);
  assert.match(await readFile(paths[1], "utf8"), /EXPLICIT-B/);
  const target = { sessionId: "same", workspaceId: b };
  assert.deepEqual((await request("providers/reload", { sessionIds: [target] })).body.result.appliedTargets, [target]);
  const restarted = new SessionManager(host.workspaces, repository);
  try { await assert.rejects(restarted.resolveWorkspace("same"), /ambiguous/i); }
  finally { await restarted.closeAll(); }
});
