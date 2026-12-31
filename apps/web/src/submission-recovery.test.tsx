import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { api, uncertainOperation } from "./api";
import { failedSubmissionDraft, pendingAfterReceipt, switchEditor } from "./use-submission-recovery";

const workspace = "1234567890abcdef";
const payload = { message: [{ type: "text", text: "draft" }, {
  type: "attachment", workspaceId: workspace, id: "fixture-upload-1", name: "draft.txt", mime: "text/plain", size: 4,
}] };

test("only recover the original user's message and same-project files in the source session", () => {
  const file = payload.message[1];
  const session = { workspaceId: workspace, id: "same" };
  const operation = { workspaceId: workspace, sessionId: "same", commandId: "first", method: "turn.submit",
    params: { message: [...payload.message, { ...file, workspaceId: "aaaaaaaaaaaaaaaa" }, { ...file, id: "!" }] } };
  for (const method of ["turn.submit", "turn.follow-up", "turn.steer"]) {
    assert.deepEqual(failedSubmissionDraft({ ...operation, method }, session), { text: "draft", files: [file] });
  }
  const frozen = '@file:"note.md"\n[User-selected source]\nfrozen text';
  assert.deepEqual(failedSubmissionDraft({ ...operation, params: { message: [{ type: "text", text: frozen }, file] } }, session),
    { text: frozen, files: [file] });
  assert.equal(failedSubmissionDraft(operation, { ...session, id: "other" }), null);
  assert.equal(failedSubmissionDraft(operation, { ...session, workspaceId: "aaaaaaaaaaaaaaaa" }), null);
  assert.equal(failedSubmissionDraft({ ...operation, method: "legacy" }, session), null);
  assert.equal(failedSubmissionDraft({ ...operation, params: { ...payload, resend: {} } }, session), null);
  assert.equal(failedSubmissionDraft({ ...operation, params: { ...payload, options: { "continuation-of": "run" } } }, session), null);
});

test("move a new draft once and keep ordinary drafts scoped across same-ID conversations", () => {
  const blank = { text: "", files: [] };
  const start = switchEditor({ key: "", draft: blank, saved: new Map() }, workspace);
  const draft = { text: "  @file:note  ", files: [{ type: "attachment" as const, workspaceId: workspace,
    id: "fixture-upload-1", name: "draft.txt", mime: "text/plain", size: 4 }] };
  const a = switchEditor({ ...start, draft }, workspace, "same", true);
  assert.equal(a.draft, draft);
  const b = switchEditor(a, "other", "same");
  assert.deepEqual(b.draft, blank);
  const other = { text: "other", files: [] };
  const c = switchEditor({ ...b, draft: other }, workspace, "another");
  assert.deepEqual(c.draft, blank);
  const back = switchEditor(c, workspace, "same");
  assert.equal(back.draft, draft);
  assert.equal(switchEditor(back, "other", "same").draft, other);
  assert.deepEqual(switchEditor(back, workspace).draft, blank);
});

test("an uncertain first receipt exposes only its own journal in the still active session", () => {
  const source = { workspaceId: workspace, id: "A" };
  const sent = { workspaceId: workspace, sessionId: "A", commandId: "first", method: "turn.submit", params: payload };
  const stored = structuredClone(sent);
  const newer = { ...stored, commandId: "next" };
  assert.equal(pendingAfterReceipt(null, sent, stored, source), stored);
  for (const other of [null, { ...source, id: "B" }, { ...source, workspaceId: "bbbbbbbbbbbbbbbb" }]) {
    assert.equal(pendingAfterReceipt(null, sent, stored, other), null);
  }
  assert.equal(pendingAfterReceipt(null, sent, null, source), null);
  assert.equal(pendingAfterReceipt(null, sent, newer, source), null);
  assert.equal(pendingAfterReceipt(newer, sent, stored, source), newer);
  assert.equal(pendingAfterReceipt(newer, sent, null, source), newer);
  assert.equal(pendingAfterReceipt(stored, sent, null, source), null);
});

function journal(t: TestContext) {
  const storage = new Map<string, string>();
  const previous = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "sessionStorage", previous);
    else Reflect.deleteProperty(globalThis, "sessionStorage");
  });
}

for (const result of [undefined, null, {}, { request_id: "id" }, { accepted: false }, { accepted: "true" },
  { accepted: true, request_id: " " }, { accepted: true, request_id: 4 }]) {
  test(`a success envelope without turn admission retains the exact command (${JSON.stringify(result)})`, async t => {
    journal(t);
    const writes: string[] = [];
    let status: unknown = { status: "completed", result };
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      if (url.includes("/operations/")) return Response.json({ ok: true, result: status });
      writes.push(String(init.body));
      return Response.json({ ok: true, result });
    });
    await assert.rejects(api.rpc("same", "turn.submit", payload, workspace), uncertainOperation);
    const original = JSON.parse(writes[0]);
    assert.deepEqual(original.params, payload);
    assert.deepEqual(api.pendingOperation("same", workspace), original);
    await assert.rejects(api.operationStatus("same", workspace), uncertainOperation);
    await assert.rejects(api.rpc("same", "turn.submit", payload, workspace), uncertainOperation);
    assert.equal(writes.length, 1);
    status = { status: "not_found" };
    await assert.rejects(api.retryOperation("same", workspace), uncertainOperation);
    assert.deepEqual(writes, [writes[0], writes[0]]);
    assert.deepEqual(api.pendingOperation("same", workspace), original);
    status = { status: "completed", result: { accepted: true, request_id: "worker-request" } };
    assert.deepEqual(await api.operationStatus("same", workspace), status);
    assert.equal(api.pendingOperation("same", workspace), null);
  });
}

for (const late of ["post", "lookup"]) {
  test(`a late ${late} rejection cannot recover an already settled first turn`, async t => {
    journal(t);
    let release!: (value: Response) => void;
    const held = new Promise<Response>(resolve => { release = resolve; });
    let writes = 0;
    t.mock.method(globalThis, "fetch", async (url: string) => {
      if (url.includes("/operations/")) {
        if (late === "lookup") return held;
        return Response.json({ ok: true, result: { status: "completed", result: { accepted: true } } });
      }
      writes++;
      if (late === "post") return held;
      return Response.json({ ok: true, result: { accepted: true, request_id: "worker-1" } });
    });
    const sent = api.rpc("same", "turn.submit", payload, workspace);
    const operation = api.pendingOperation("same", workspace)!;
    if (late === "post") {
      assert.equal((await api.operationStatus("same", workspace)).status, "completed");
      release(Response.json({ ok: false, error: { message: "old response" } }, { status: 400 }));
      await assert.rejects(sent, uncertainOperation);
    } else {
      const check = api.reconcileOperation(operation, false);
      await sent;
      release(Response.json({ ok: true, result: { status: "failed" } }));
      await assert.rejects(check, uncertainOperation);
    }
    assert.equal(writes, 1);
    assert.equal(api.pendingOperation("same", workspace), null);
  });
}

test("queued turns need queue identity or explicit acceptance, ordinary submits require acceptance", async t => {
  journal(t);
  let result: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true, result }));
  for (const method of ["turn.steer", "turn.follow-up"]) {
    result = { id: "queued", message: payload.message };
    await api.rpc("same", method, payload, workspace);
    result = { accepted: true };
    await api.rpc("same", method, payload, workspace);
    result = {};
    await assert.rejects(api.rpc(method, method, payload, workspace), uncertainOperation);
    assert.deepEqual(api.pendingOperation(method, workspace)?.params, payload);
  }
  result = { id: "queued" };
  await assert.rejects(api.rpc("same", "turn.submit", payload, workspace), uncertainOperation);
});

for (const outcome of ["failed", "pending", "uncertain", "disconnect", "status-offline", "already-failed", "navigated", "gateway", "malformed"]) {
  test(`manual retry preserves the captured submission and settles only conclusive failures (${outcome})`, async t => {
    journal(t);
    const bodies: string[] = [];
    let checks = 0;
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      if (url.includes("/operations/")) {
        if (++checks > 1 && outcome === "status-offline") return Response.json({ ok: false, error: { message: "offline" } }, { status: 503 });
        return Response.json({ ok: true, result: { status: checks > 1 && outcome === "already-failed" ? "failed" : "not_found" } });
      }
      bodies.push(String(init.body));
      if (bodies.length === 1 || outcome === "disconnect") throw new TypeError("lost response");
      if (outcome === "gateway") return Response.json({ ok: false, error: { message: "upstream timeout" } }, { status: 504 });
      if (outcome === "malformed") return Response.json({ message: "missing envelope" });
      return Response.json({ ok: false, error: { message: outcome, data: { status: outcome } } }, { status: 400 });
    });
    await assert.rejects(api.rpc("same", "turn.submit", payload, workspace), uncertainOperation);
    const first = api.pendingOperation("same", workspace)!;
    assert.deepEqual(JSON.parse(bodies[0]), first);
    assert.deepEqual(first.params, payload);
    assert.equal((await api.operationStatus("same", workspace)).status, "not_found");
    assert.equal(bodies.length, 1);
    const conclusive = outcome === "failed" || outcome === "already-failed";
    if (outcome === "navigated") await assert.rejects(api.reconcileOperation(first, true, () => checks < 2), uncertainOperation);
    else await assert.rejects(api.retryOperation("same", workspace));
    assert.equal(checks, 2);
    const recheckedOnly = ["already-failed", "status-offline", "navigated"].includes(outcome);
    assert.deepEqual(bodies, recheckedOnly ? [bodies[0]] : [bodies[0], bodies[0]]);
    assert.deepEqual(api.pendingOperation("same", workspace), conclusive ? null : first);
    assert.equal(api.pendingOperation("same", "aaaaaaaaaaaaaaaa"), null);
  });
}
