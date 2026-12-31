import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, Socket } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { AgentWorker } from "./worker.js";

interface MockCommand { request_id: string; method: string; agent_id?: string | null; command_id?: string; client_id?: string; journal_id?: string; params?: Record<string, unknown> }

async function mockDaemon(handle?: (command: MockCommand, socket: Socket) => boolean) {
  const root = await mkdtemp("/tmp/qi-web-worker-test-");
  let socket: Socket | undefined;
  const server = createServer((connection) => {
    socket = connection;
    const lines = createInterface({ input: connection });
    lines.on("line", (line) => {
      const command = JSON.parse(line) as MockCommand;
      if (handle?.(command, connection)) return;
      const result = command.method === "agent.list"
        ? [{ agent_id: "test-agent", session_path: join(root, "session.jsonl"), status: "running" }]
        : command.method === "agent.attach"
          ? { snapshot: { session_id: "test-session", cursor: { generation: 7, sequence: 0 } } }
          : {};
      connection.write(`${JSON.stringify({ type: "response", version: 1,
        id: command.request_id, ok: true, result })}\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(join(root, "daemon.sock"), resolve));
  const worker = new AgentWorker(root, join(root, "session.jsonl"), root,
    { runtimeDirectory: root });
  await worker.callDaemon("test.ready");
  return {
    worker,
    push: (messages: unknown[]) => socket!.write(messages.map((value) => JSON.stringify(value)).join("\n") + "\n"),
    disconnect: () => socket!.destroy(),
    close: async () => {
      await worker.close();
      socket?.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("legacy hello without a config is usable only when no profile was requested", async () => {
  const calls: string[] = [];
  const daemon = await mockDaemon(command => { calls.push(command.method); return false; });
  const { workspaceRoot, sessionPath, repositoryRoot, daemonEnvironment } = daemon.worker;
  const checked = new AgentWorker(workspaceRoot, sessionPath, repositoryRoot, {
    ...daemonEnvironment, allowLaunch: false, configPath: join(import.meta.dirname, "../../agent.edn"),
  });
  try {
    assert.equal((await daemon.worker.start()).session_id, "test-session");
    calls.length = 0;
    await assert.rejects(checked.start(), /--config/);
    assert.deepEqual(calls, ["daemon.hello"]);
    assert.equal(checked.metrics.pendingRequests, 0);
  } finally {
    await checked.close();
    await daemon.close();
  }
});

test("worker replay detects initial, malformed, stale, future, and foreign cursors", async () => {
  const daemon = await mockDaemon();
  try {
    const initial = daemon.worker.eventCursor;
    const epoch = initial.split(":")[0];
    assert.equal(daemon.worker.replayAfter().reset, "initial");
    assert.equal(daemon.worker.replayAfter("42").reset, "invalid-cursor");
    assert.equal(daemon.worker.replayAfter(`${epoch}:9000`).reset, "invalid-cursor");
    assert.equal(daemon.worker.replayAfter("previous:0").reset, "generation");
    const delivered = new Promise<void>((resolve) => daemon.worker.on("event", (event) => {
      if (event.hostSeq === 2_001) resolve();
    }));
    daemon.push(Array.from({ length: 2_001 }, (_, index) => ({
      type: "event", version: 1, event: "agent/state", data: { revision: index + 1 },
      cursor: { generation: 1, sequence: index + 1 },
    })));
    await delivered;
    assert.equal(daemon.worker.replayAfter(initial).reset, "buffer-gap");
    const replay = daemon.worker.replayAfter(`${epoch}:1`);
    assert.equal(replay.reset, null);
    assert.equal(replay.events.length, 2_000);
    assert.equal(replay.events[0].hostSeq, 2);
    assert.equal(replay.events.at(-1)?.hostSeq, 2_001);
    assert.deepEqual(daemon.worker.replayAfter(daemon.worker.eventCursor).events, []);
  } finally { await daemon.close(); }
});

test("worker generation changes reset the host epoch and retained events", async () => {
  const daemon = await mockDaemon();
  try {
    let delivered = once(daemon.worker, "event");
    daemon.push([{ type: "event", version: 1, event: "agent/state",
      cursor: { generation: 1, sequence: 1 } }]);
    await delivered;
    const previous = daemon.worker.eventCursor;
    const reset = once(daemon.worker, "reset");
    delivered = once(daemon.worker, "event");
    daemon.push([{ type: "event", version: 1, event: "worker/restarting",
      cursor: { generation: 2, sequence: 0 } }]);
    await reset;
    await delivered;
    assert.notEqual(daemon.worker.eventCursor.split(":")[0], previous.split(":")[0]);
    assert.equal(daemon.worker.replayAfter(previous).reset, "generation");
    assert.equal(daemon.worker.eventsAfter().length, 1);
    assert.equal(daemon.worker.eventsAfter()[0].hostSeq, 1);
  } finally { await daemon.close(); }
});

test("worker uses the attached snapshot generation before any live event arrives", async () => {
  const daemon = await mockDaemon();
  try {
    await daemon.worker.start();
    const before = daemon.worker.eventCursor;
    const reset = once(daemon.worker, "reset");
    daemon.push([{ type: "event", version: 1, event: "worker/restarting",
      cursor: { generation: 8, sequence: 0 } }]);
    await reset;
    assert.equal(daemon.worker.replayAfter(before).reset, "generation");
  } finally { await daemon.close(); }
});

test("worker reports both socket loss and explicit detach to stream subscribers", async () => {
  const daemon = await mockDaemon();
  try {
    const exited = once(daemon.worker, "exit");
    daemon.disconnect();
    await exited;
  } finally { await daemon.close(); }
  const detached = await mockDaemon();
  try {
    const exited = once(detached.worker, "exit");
    await detached.worker.close();
    await exited;
  } finally { await detached.close(); }
});

test("daemon socket resets reject pending calls without an uncaught readline error", async (t) => {
  const connections: Socket[] = [];
  const original = Socket.prototype.connect;
  t.mock.method(Socket.prototype, "connect", function (this: Socket, ...args: unknown[]) {
    connections.push(this);
    return Reflect.apply(original, this, args);
  });
  const received = new EventEmitter();
  const daemon = await mockDaemon((command) => {
    if (command.method !== "test.pending-reset") return false;
    received.emit("pending");
    return true;
  });
  try {
    const admitted = once(received, "pending");
    const pending = daemon.worker.callDaemon("test.pending-reset").then(
      () => ({ error: null }), (error: Error) => ({ error }));
    await admitted;
    const error = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
    assert.doesNotThrow(() => connections.at(-1)!.emit("error", error));
    assert.match((await pending).error?.message || "", /ECONNRESET/);
  } finally { await daemon.close(); }
});

test("worker exit notifications terminate streams even while the daemon socket remains open", async () => {
  const daemon = await mockDaemon();
  try {
    const exited = once(daemon.worker, "exit");
    daemon.push([{ type: "event", version: 1, event: "worker/exited",
      cursor: { generation: 1, sequence: 1 } }]);
    await exited;
    assert.match(daemon.worker.stderr, /worker exited/);
  } finally { await daemon.close(); }
});

for (const method of ["session.archive", "agent.stop", "daemon.update"]) {
test(`worker exit rejects agent calls but preserves the ${method} response`, async () => {
  const received = new EventEmitter();
  const held = new Map<string, MockCommand>();
  const daemon = await mockDaemon((command) => {
    if (!["test.agent-wait", method].includes(command.method)) return false;
    held.set(command.method, command);
    received.emit(command.method);
    return true;
  });
  try {
    await daemon.worker.start();
    const agentSent = once(received, "test.agent-wait");
    const agentResult = assert.rejects(daemon.worker.call("test.agent-wait"), /worker exited.*uncertain/);
    await agentSent;
    const archiveSent = once(received, method);
    const archived = method === "session.archive"
      ? daemon.worker.callDaemon(method, {}) : daemon.worker.call(method, {});
    await archiveSent;
    assert.equal(held.get("test.agent-wait")?.agent_id, "test-agent");
    assert.equal(held.get(method)?.agent_id, method === "session.archive" ? null : "test-agent");
    const exited = once(daemon.worker, "exit");
    daemon.push([{ type: "event", version: 1, event: "worker/exited",
      cursor: { generation: 7, sequence: 1 } }]);
    await exited;
    await agentResult;
    daemon.push([{ type: "response", version: 1, ok: true,
      id: held.get(method)!.request_id, result: { completed: true } }]);
    assert.deepEqual(await archived, { completed: true });
  } finally { await daemon.close(); }
});

}

test("daemon socket EOF still rejects pending daemon control outcomes after worker exit", async () => {
  const received = new EventEmitter();
  const daemon = await mockDaemon((command) => {
    if (command.method !== "session.archive") return false;
    received.emit("archive");
    return true;
  });
  try {
    await daemon.worker.start();
    const sent = once(received, "archive");
    const archived = assert.rejects(daemon.worker.callDaemon("session.archive"), /daemon connection closed.*uncertain/);
    await sent;
    const exited = once(daemon.worker, "exit");
    daemon.push([{ type: "event", version: 1, event: "worker/exited",
      cursor: { generation: 7, sequence: 1 } }]);
    await exited;
    daemon.disconnect();
    await archived;
  } finally { await daemon.close(); }
});

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

test("unknown outcomes retain command identity across socket reconnects and completed replay", async () => {
  let executions = 0;
  const journal = new Map<string, unknown>();
  const daemon = await mockDaemon((command, socket) => {
    if (command.method !== "turn.submit" && command.method !== "command.status") return false;
    const key = `${command.journal_id}:${command.method === "command.status" ? command.params?.command_id : command.command_id}`;
    const reply = (result: unknown) => socket.write(`${JSON.stringify({type:"response", id:command.request_id, ok:true, result})}\n`);
    if (command.method === "command.status") reply(journal.has(key)
      ? { status: "completed", result: journal.get(key) } : { status: "not_found" });
    else if (journal.has(key)) reply(journal.get(key));
    else { executions++; journal.set(key, { accepted: true }); /* response lost */ }
    return true;
  });
  try {
    await assert.rejects(daemon.worker.call("turn.submit", {message:"once"}, 20, "stable-operation"),
      (error: any) => error.data?.status === "uncertain" && error.data?.command_id === "stable-operation");
    await daemon.worker.close();
    assert.deepEqual(await daemon.worker.callDaemon("command.status", {command_id:"stable-operation"}),
      {status:"completed",result:{accepted:true}});
    assert.deepEqual(await daemon.worker.call("turn.submit", {message:"once"}, 1000, "stable-operation"), {accepted:true});
    assert.equal(executions, 1);
  } finally { await daemon.close(); }
});

test("snapshot reuse carries an earlier cursor so events during and after snapshot remain replayable", async () => {
  let snapshots = 0;
  const daemon = await mockDaemon((command, socket) => {
    if (command.method === "session.snapshot") snapshots++;
    if (command.method !== "agent.attach") return false;
    socket.write(JSON.stringify({type:"event",event:"message",event_id:"during",durable:true,seq:1,
      cursor:{generation:7,sequence:1}}) + "\n");
    socket.write(JSON.stringify({type:"response",id:command.request_id,ok:true,
      result:{snapshot:{session_id:"test-session",events:[{id:"during"}],state:{revision:1},interactions_revision:0,cursor:{generation:7}}}}) + "\n");
    return true;
  });
  try {
    const cold = await daemon.worker.snapshot();
    assert.equal(snapshots, 0, "cold open reuses attach snapshot");
    assert.equal(daemon.worker.replayAfter(cold.eventCursor).events[0].event_id, "during");
    await daemon.worker.snapshot();
    assert.equal(snapshots, 1, "warm open requests one current snapshot");
    await daemon.worker.call("policy.select", {mode:"deny"});
  } finally { await daemon.close(); }
});

test("idle detach respects multiple browser references and in-flight calls without stopping the agent", async () => {
  const calls: string[] = [];
  let complete: (() => void) | undefined;
  const daemon = await mockDaemon((command, socket) => {
    calls.push(command.method);
    if (command.method !== "repl.eval") return false;
    complete = () => socket.write(JSON.stringify({type:"response",id:command.request_id,ok:true,result:{done:true}}) + "\n");
    return true;
  });
  daemon.worker.daemonEnvironment.idleDetachMs = 25;
  try {
    await daemon.worker.start();
    const first = daemon.worker.subscribeClient();
    const second = daemon.worker.subscribeClient();
    first(); first();
    await delay(60);
    assert.equal(calls.includes("agent.detach"), false);
    const pending = daemon.worker.call("repl.eval", {code:"mock"});
    while (!complete) await delay(2);
    second();
    await delay(60);
    assert.equal(calls.includes("agent.detach"), false);
    const exited = once(daemon.worker,"exit");
    complete(); await pending; await exited;
    await delay(10);
    assert.ok(calls.includes("agent.detach"));
    assert.ok(!calls.includes("agent.stop") && !calls.includes("interaction.resolve"));
    await daemon.worker.start();
    assert.equal(calls.filter(method => method === "agent.attach").length, 2);
  } finally { await daemon.close(); }
});

function snapshotFrames(transfer_id: string, parts: string[]) {
  const bytes = Buffer.byteLength(parts.join(""));
  const begin = { type: "snapshot.begin", version: 1, transfer_id, chunks: parts.length, bytes };
  const chunks = parts.map((data, index) => ({ type: "snapshot.chunk", version: 1, transfer_id, index, data }));
  const end = { type: "snapshot.end", version: 1, transfer_id };
  const response = (id: string, extra = {}) => ({ type: "response", version: 1, id, ok: true,
    result: { ...extra, snapshot_transfer_id: transfer_id } });
  return { begin, chunks, end, response, frames: [begin, ...chunks, end] };
}

function sendFrames(socket: Socket, frames: unknown[]) {
  socket.write(frames.map(frame => JSON.stringify(frame)).join("\n") + "\n");
}

function assertReleased(worker: AgentWorker, pending = 0) {
  const metrics = worker.metrics;
  assert.equal(metrics.pendingRequests, pending);
  assert.equal(metrics.snapshotTransfers, 0);
  assert.equal(metrics.snapshotBytes, 0);
  assert.equal(metrics.snapshotReservedBytes, 0);
}

test("large UTF-8 snapshots hydrate both attach and direct responses on a persistent connection", async () => {
  const parts = ['{"session_id":"test-session","events":["', ...Array(8).fill("界🌐".repeat(8800)), '"]}'];
  const expected = JSON.parse(parts.join(""));
  const daemon = await mockDaemon((command, socket) => {
    const attach = command.method === "agent.attach";
    if (!attach && command.method !== "session.snapshot") return false;
    const wire = snapshotFrames(command.request_id, parts);
    sendFrames(socket, [...wire.frames, wire.response(command.request_id, attach ? { agent_id: "test-agent" } : {})]);
    return true;
  });
  try {
    assert.deepEqual((await daemon.worker.snapshot()).snapshot, expected);
    assert.deepEqual((await daemon.worker.snapshot()).snapshot, expected);
    assertReleased(daemon.worker);
  } finally { await daemon.close(); }
});

test("snapshot framing rejects gaps even when truncated JSON parses, disorder, duplicate and incomplete frames", async () => {
  const { begin, chunks: [a, b, c], end, frames, response } = snapshotFrames("bad", ['{"v":"', "中", '"}']);
  const invalid = [
    [begin, a, c, end], [begin, b, a, c, end], [begin, a, a, b, c, end],
    [begin, a, b, c], [begin, a, b, end, c], [...frames, c], [begin, ...frames],
    [{ ...begin, bytes: begin.bytes - 1 }, a, b, c, end],
    [{ ...begin, bytes: begin.bytes + 1 }, a, b, c, end],
    [begin, { ...a, index: -1 }, a, b, c, end], [begin, a, { ...b, data: 100 }, c, end],
    [begin, a, b, { ...c, data: "xx" }, end],
  ];
  let next = 0;
  const daemon = await mockDaemon((command, socket) => {
    if (command.method !== "session.snapshot") return false;
    sendFrames(socket, [...invalid[next++], response(command.request_id)]);
    return true;
  });
  try {
    for (const index of invalid.keys()) {
      await assert.rejects(daemon.worker.callDaemon("session.snapshot"), /snapshot/i, `case ${index}`);
      assertReleased(daemon.worker);
    }
    assert.deepEqual(await daemon.worker.callDaemon("daemon.status"), {});
  } finally { await daemon.close(); }
});

test("repeated timeouts release snapshots and ignore late frames without detaching the subscriber", async () => {
  const wire = snapshotFrames("late", ['{"v":"', "x".repeat(65536), '"}']);
  let request = "";
  const daemon = await mockDaemon((command, socket) => {
    if (command.method !== "session.snapshot") return false;
    request = command.request_id;
    sendFrames(socket, [...wire.frames, { type: "event", event: "sent" }]);
    return true;
  });
  const release = daemon.worker.subscribeClient();
  const cursor = daemon.worker.eventCursor;
  try {
    for (let i = 0; i < 6; i++) {
      const sent = once(daemon.worker, "event");
      const timeout = assert.rejects(daemon.worker.callDaemon("session.snapshot", {}, 40), /timed out/);
      await sent;
      await timeout;
      const flushed = once(daemon.worker, "event");
      daemon.push([wire.response(request), ...wire.frames, { type: "event", event: "flushed" }]);
      await flushed;
      assertReleased(daemon.worker);
    }
    assert.equal(daemon.worker.metrics.timedOutRequests, 6);
    assert.equal(daemon.worker.replayAfter(cursor).reset, null);
  } finally { release(); await daemon.close(); }
});

test("late replies are discarded without parsing or evicting a concurrent transfer", async () => {
  const old = snapshotFrames("old", ["not JSON"]);
  const live = snapshotFrames("live", ['{"ok":true}']);
  const ids: string[] = [];
  const daemon = await mockDaemon((command, socket) => {
    if (command.method !== "session.snapshot") return false;
    ids.push(command.request_id);
    if (ids.length === 2) sendFrames(socket, [old.begin, live.begin, ...old.chunks, ...live.chunks,
      old.end, live.end, { type: "event", event: "buffered" }]);
    return true;
  });
  const controller = new AbortController();
  try {
    const buffered = once(daemon.worker, "event");
    const first = assert.rejects(daemon.worker.callDaemon("session.snapshot", {}, 5000, controller.signal),
      { name: "AbortError" });
    const second = daemon.worker.callDaemon("session.snapshot");
    await buffered;
    assert.equal(daemon.worker.metrics.snapshotTransfers, 2);
    assert.equal(daemon.worker.metrics.pendingRequests, 2);
    controller.abort();
    await first;
    const delivered = once(daemon.worker, "event");
    daemon.push([old.response(ids[0]), { type: "event", event: "late" }]);
    await delivered;
    assert.equal(daemon.worker.metrics.snapshotBytes, live.begin.bytes);
    assert.equal(daemon.worker.metrics.snapshotTransfers, 1);
    daemon.push([live.response(ids[1])]);
    assert.deepEqual(await second, { ok: true });
    assertReleased(daemon.worker);
  } finally { await daemon.close(); }
});

test("snapshot TTL is absolute and expired transfers cannot be revived by late chunks", async (t) => {
  const wire = snapshotFrames("expire", ['{"a":', "1}"]);
  let id = "";
  const daemon = await mockDaemon((command, socket) => {
    if (command.method !== "session.snapshot") return false;
    id = command.request_id;
    sendFrames(socket, [wire.begin, { type: "event", event: "ready" }]);
    return true;
  });
  try {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const ready = once(daemon.worker, "event");
    const result = assert.rejects(daemon.worker.callDaemon("session.snapshot", {}, 90_000), /snapshot.*expired/);
    await ready;
    t.mock.timers.tick(29_000);
    const received = once(daemon.worker, "event");
    daemon.push([wire.chunks[0], { type: "event", event: "chunk" }]);
    await received;
    assert.equal(daemon.worker.metrics.snapshotBytes, 5);
    t.mock.timers.tick(1001);
    assertReleased(daemon.worker, 1);
    assert.equal(daemon.worker.metrics.snapshotExpired, 1);
    daemon.push([wire.chunks[1], wire.end, ...wire.frames, wire.response(id)]);
    await result;
    assertReleased(daemon.worker);
  } finally { t.mock.timers.reset(); await daemon.close(); }
});

test("untrusted snapshot lengths and host-wide reservations fail explicitly without allocating the claim", async () => {
  const max = 128 * 1024 * 1024;
  const wire = snapshotFrames("over", ["{}"]);
  const claims = [
    { bytes: max + 1 }, { chunks: 2 ** 32, bytes: max }, { chunks: 1.5 }, { chunks: -1 },
    { bytes: 0 }, { bytes: "2" }, { bytes: 1 },
  ];
  let next = 0;
  const daemon = await mockDaemon((command, socket) => {
    if (command.method !== "session.snapshot") return false;
    const claim = claims[next++];
    sendFrames(socket, [claim ? { ...wire.begin, ...claim } : wire.begin, ...wire.chunks,
      wire.end, wire.response(command.request_id)]);
    return true;
  });
  const other = await mockDaemon((command, socket) => {
    if (command.method !== "session.snapshot") return false;
    sendFrames(socket, [{ ...wire.begin, transfer_id: "one", bytes: max },
      { ...wire.begin, transfer_id: "two", bytes: max }, { type: "event", event: "full" }]);
    return true;
  });
  try {
    for (const index of claims.keys()) {
      await assert.rejects(daemon.worker.callDaemon("session.snapshot"),
        index === 0 ? /snapshot.*limit/ : /snapshot/);
      assertReleased(daemon.worker);
    }
    const ready = once(other.worker, "event");
    const abort = new AbortController();
    const held = assert.rejects(other.worker.callDaemon("session.snapshot", {}, 5000, abort.signal), { name: "AbortError" });
    await ready;
    assert.equal(other.worker.metrics.snapshotBytes, 0);
    assert.equal(other.worker.metrics.snapshotReservedBytes, 2 * max);
    await assert.rejects(daemon.worker.callDaemon("session.snapshot"), /snapshot.*capacity/);
    abort.abort();
    await held;
    assertReleased(other.worker);
    assert.equal(daemon.worker.metrics.hostSnapshotReservedBytes, 0);
    assert.deepEqual(await daemon.worker.callDaemon("session.snapshot"), {});
  } finally { await other.close(); await daemon.close(); }
});

for (const reason of ["disconnect", "revoke", "close", "worker exit", "invalid JSON", "abort", "failed response"]) {
  test(`partial snapshot releases bytes on ${reason} and preserves mutation identity`, async () => {
    const wire = snapshotFrames("partial", ['{"v":', "1}"]);
    let client: Socket;
    let id = "";
    const daemon = await mockDaemon((command, socket) => {
      if (command.method !== "turn.submit") return false;
      id = command.request_id;
      client = socket;
      sendFrames(socket, [wire.begin, wire.chunks[0], { type: "event", event: "buffered" }]);
      return true;
    });
    const controller = new AbortController();
    try {
      const ready = once(daemon.worker, "event");
      const result = assert.rejects(daemon.worker.call("turn.submit", {}, 5000, "once", controller.signal),
        (error: any) => error.data?.command_id === "once" &&
          (reason === "failed response" ? error.message === "denied" : error.data?.status === "uncertain"));
      await ready;
      assert.equal(daemon.worker.metrics.snapshotBytes, 5);
      if (reason === "disconnect") daemon.disconnect();
      if (reason === "revoke") daemon.worker.revoke();
      if (reason === "close") await daemon.worker.close();
      if (reason === "worker exit") daemon.push([{ type: "event", event: "worker/exited" }]);
      if (reason === "invalid JSON") client!.write("invalid\n");
      if (reason === "abort") controller.abort();
      if (reason === "failed response") daemon.push([{ id, type: "response", ok: false, error: { message: "denied" } }]);
      await result;
      if (reason === "worker exit") await daemon.worker.close();
      assertReleased(daemon.worker);
    } finally { await daemon.close(); }
  });
}

test("serialization failure and pre-dispatch cancellation leave no pending call", async () => {
  const daemon = await mockDaemon();
  try {
    await assert.rejects(daemon.worker.callDaemon("session.snapshot", { invalid: 1n }), /BigInt/);
    await assert.rejects(daemon.worker.callDaemon("session.snapshot", {}, 1000, AbortSignal.abort()), { name: "AbortError" });
    assertReleased(daemon.worker);
  } finally { await daemon.close(); }
});

test("same session, transfer and command IDs stay scoped to each workspace connection and journal", async () => {
  const journals = new Map<string, string>();
  const held = new Map<string, { socket: Socket; id: string }>();
  const clients = new Set<string>();
  const ready = new EventEmitter();
  const daemon = await mockDaemon((command, socket) => {
    const reply = (result: unknown) => sendFrames(socket, [{ type: "response", id: command.request_id, ok: true, result }]);
    if (command.method === "agent.list") {
      reply(["a", "b"].map(agent_id => ({ agent_id, session_path: join(daemon.worker.workspaceRoot, agent_id, "same.jsonl") })));
    } else if (command.method === "session.snapshot") {
      const agent = command.agent_id!;
      clients.add(command.client_id!);
      held.set(agent, { socket, id: command.request_id });
      sendFrames(socket, [...snapshotFrames("shared", [JSON.stringify({ agent })]).frames,
        { type: "event", event: "buffered", agent_id: agent }]);
      if (held.size === 2) ready.emit("both");
    } else if (command.method === "turn.submit") {
      journals.set(`${command.journal_id}:${command.command_id}`, command.agent_id!);
      reply({ accepted: true });
    } else if (command.method === "command.status") {
      const agent = journals.get(`${command.journal_id}:${command.params?.command_id}`);
      reply(agent ? { status: "completed", agent } : { status: "not_found" });
    } else return false;
    return true;
  });
  const root = daemon.worker.workspaceRoot;
  const [a, b] = ["a", "b"].map(name => new AgentWorker(join(root, name), join(root, name, "same.jsonl"),
    root, { runtimeDirectory: root, clientNamespace: "same-host", allowLaunch: false }));
  const status = (worker: AgentWorker) => worker.callDaemon("command.status", { command_id: "same-command" });
  try {
    const both = once(ready, "both");
    const buffered = Promise.all([once(a, "event"), once(b, "event")]);
    const first = a.call("session.snapshot");
    const second = b.call("session.snapshot");
    await both;
    await buffered;
    assert.equal(clients.size, 2);
    assert.equal(a.metrics.snapshotTransfers, 1);
    assert.equal(b.metrics.snapshotTransfers, 1);
    for (const [agent, result] of [["b", second], ["a", first]] as const) {
      const { socket, id } = held.get(agent)!;
      sendFrames(socket, [snapshotFrames("shared", []).response(id)]);
      assert.deepEqual(await result, { agent });
    }
    assert.equal(a.replayAfter(b.eventCursor).reset, "generation");
    assert.deepEqual(a.eventsAfter().map(event => event.agent_id), ["a"]);
    assert.deepEqual(b.eventsAfter().map(event => event.agent_id), ["b"]);
    await a.call("turn.submit", {}, 1000, "same-command");
    assert.deepEqual(await status(b), { status: "not_found" });
    await b.call("turn.submit", {}, 1000, "same-command");
    await a.close();
    assert.deepEqual(await status(a), { status: "completed", agent: "a" });
    assert.deepEqual(await status(b), { status: "completed", agent: "b" });
    assert.equal(journals.size, 2);
    assertReleased(a);
    assertReleased(b);
  } finally { await a.close(); await b.close(); await daemon.close(); }
});

test("a rejected attach snapshot does not poison the next explicit open", async () => {
  let attempts = 0;
  const daemon = await mockDaemon((command, socket) => {
    if (command.method !== "agent.attach" || ++attempts !== 1) return false;
    const wire = snapshotFrames("first", ["{}"]);
    sendFrames(socket, [wire.begin, ...wire.chunks, wire.response(command.request_id, { agent: {} })]);
    return true;
  });
  try {
    await assert.rejects(daemon.worker.start(), /snapshot/);
    assertReleased(daemon.worker);
    assert.equal((await daemon.worker.start()).session_id, "test-session");
    assert.equal(attempts, 2);
  } finally { await daemon.close(); }
});

test("unrelated status calls cannot pin expired reservations or admit late frames in either order", async (t) => {
  const held: { socket: Socket; id: string }[] = [];
  const large = { ...snapshotFrames("partial", ["{}"]).begin, bytes: 128 * 1024 * 1024, chunks: 2048 };
  const partial = [large, { type: "snapshot.chunk", transfer_id: "partial", index: 0, data: "x".repeat(65536) }];
  const handle = (command: MockCommand, socket: Socket) => {
    if (command.method === "daemon.status" || command.method === "command.status") {
      held.push({ socket, id: command.request_id });
      if (command.params?.last) sendFrames(socket, [...partial, { type: "event", event: "ready" }]);
    } else if (command.method === "session.snapshot") {
      if (command.params?.last) sendFrames(socket, [...partial, { type: "event", event: "ready" }]);
    } else return false;
    return true;
  };
  const a = await mockDaemon(handle), b = await mockDaemon(handle);
  const c = await mockDaemon((command, socket) => {
    if (command.method !== "session.snapshot") return false;
    const wire = snapshotFrames("partial", ["{}"]);
    sendFrames(socket, [...wire.frames, wire.response(command.request_id)]);
    return true;
  });
  try {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const ready = Promise.all([once(a.worker, "event"), once(b.worker, "event")]);
    const statusA = a.worker.callDaemon("command.status");
    const first = assert.rejects(a.worker.callDaemon("session.snapshot", { last: true }, 100), /timed out/);
    const second = assert.rejects(b.worker.callDaemon("session.snapshot", {}, 100), /timed out/);
    const statusB = b.worker.callDaemon("daemon.status", { last: true });
    await ready;
    const before = c.worker.metrics.hostSnapshotReservedBytes;
    t.mock.timers.tick(101);
    await Promise.all([first, second]);
    const after = c.worker.metrics.hostSnapshotReservedBytes;
    const flushed = Promise.all([once(a.worker, "event"), once(b.worker, "event")]);
    for (const { socket } of held) sendFrames(socket, [...partial, { type: "event", event: "late" }]);
    await flushed;
    const remaining = [a.worker.metrics, b.worker.metrics];
    const result = await c.worker.callDaemon("session.snapshot").catch(error => error.message);
    for (const { socket, id } of held) sendFrames(socket, [{ type: "response", id, ok: true, result: {} }]);
    await Promise.all([statusA, statusB]);
    assert.equal(before, 256 * 1024 * 1024);
    assert.equal(after, 0);
    for (const metrics of remaining) {
      assert.equal(metrics.pendingRequests, 1);
      assert.equal(metrics.snapshotReservedBytes, 0);
      assert.equal(metrics.snapshotBytes, 0);
    }
    assert.deepEqual(result, {});
  } finally {
    t.mock.timers.reset();
    await Promise.all([a.close(), b.close(), c.close()]);
  }
});

test("tagged transfers release on owner cancellation while a concurrent snapshot remains usable", async () => {
  const live = snapshotFrames("live", ['{"kept":true}']);
  const lost = snapshotFrames("lost", ["{}"]);
  const ids: string[] = [];
  const daemon = await mockDaemon((command, socket) => {
    if (command.method !== "session.snapshot") return false;
    ids.push(command.request_id);
    if (ids.length === 2) sendFrames(socket, [
      { ...live.begin, request_id: ids[0] }, { ...lost.begin, request_id: ids[1] },
      ...live.chunks, ...lost.chunks, live.end, { type: "event", event: "buffered" },
    ]);
    return true;
  });
  try {
    const abort = new AbortController();
    const ready = once(daemon.worker, "event");
    const kept = daemon.worker.callDaemon("session.snapshot");
    const cancelled = assert.rejects(daemon.worker.callDaemon("session.snapshot", {}, 5000, abort.signal),
      { name: "AbortError" });
    await ready;
    const before = daemon.worker.metrics.snapshotTransfers;
    abort.abort();
    await cancelled;
    const after = daemon.worker.metrics.snapshotReservedBytes;
    const flushed = once(daemon.worker, "event");
    daemon.push([{ ...lost.begin, request_id: ids[1] }, ...lost.chunks, lost.end, { type: "event", event: "late" }]);
    await flushed;
    const late = daemon.worker.metrics.snapshotReservedBytes;
    daemon.push([live.response(ids[0])]);
    assert.deepEqual(await kept, { kept: true });
    assert.equal(before, 2);
    assert.equal(after, live.begin.bytes);
    assert.equal(late, live.begin.bytes);
    assertReleased(daemon.worker);
  } finally { await daemon.close(); }
});

test("rejection overflow cannot revive a duplicate or evict a valid concurrent transfer", async () => {
  const bad = snapshotFrames("duplicate", ["{}"]);
  const good = snapshotFrames("accepted", ['{"safe":true}']);
  const ids: string[] = [];
  const daemon = await mockDaemon((command, socket) => {
    if (command.method !== "session.snapshot") return false;
    ids.push(command.request_id);
    if (ids.length === 2) sendFrames(socket, [
      good.begin, bad.begin, bad.begin,
      ...Array.from({ length: 32 }, (_, i) => ({ ...bad.begin, transfer_id: "noise-" + i, bytes: 2 ** 31 })),
      ...bad.frames, ...snapshotFrames("noise-31", ["{}"]).frames,
      ...good.chunks, good.end, { type: "event", event: "buffered" },
    ]);
    if (ids.length === 3) sendFrames(socket, [...bad.frames, bad.response(command.request_id)]);
    return true;
  });
  try {
    const ready = once(daemon.worker, "event");
    const rejected = assert.rejects(daemon.worker.callDaemon("session.snapshot"), /snapshot.*duplicate/);
    const accepted = daemon.worker.callDaemon("session.snapshot");
    await ready;
    const metrics = daemon.worker.metrics;
    daemon.push([bad.response(ids[0]), good.response(ids[1])]);
    const [result] = await Promise.all([accepted, rejected]);
    assert.deepEqual(result, { safe: true });
    assert.equal(metrics.snapshotTransfers, 1);
    assert.equal(metrics.snapshotReservedBytes, good.begin.bytes);
    assert.equal(metrics.snapshotRejectionsHeld, 32);
    assert.equal(metrics.snapshotAdmissionBlocked, true);
    assert.equal(daemon.worker.metrics.snapshotRejectionsHeld, 0);
    assert.equal(daemon.worker.metrics.snapshotAdmissionBlocked, false);
    assert.deepEqual(await daemon.worker.callDaemon("session.snapshot"), {});
    assertReleased(daemon.worker);
  } finally { await daemon.close(); }
});

test("a mismatched or stale response cannot take a tagged snapshot from its owner", async () => {
  const wire = snapshotFrames("shared", ['{"value":42}']);
  const ids: string[] = [];
  const daemon = await mockDaemon((command, socket) => {
    if (command.method !== "session.snapshot") return false;
    ids.push(command.request_id);
    if (ids.length === 2) sendFrames(socket, [
      { ...wire.begin, request_id: ids[0] }, ...wire.chunks, wire.end,
      wire.response("late"), wire.response(ids[1]), wire.response(ids[0]),
    ]);
    return true;
  });
  try {
    const owner = daemon.worker.callDaemon("session.snapshot");
    const foreign = assert.rejects(daemon.worker.callDaemon("session.snapshot"), /snapshot request id/);
    const [result] = await Promise.all([owner, foreign]);
    assert.deepEqual(result, { value: 42 });
    assertReleased(daemon.worker);
  } finally { await daemon.close(); }
});
