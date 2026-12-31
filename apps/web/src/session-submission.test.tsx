import assert from "node:assert/strict";
import test from "node:test";
import { api } from "./api";
import { canDispatch, prepareDraft, turnRequest } from "./session-submission";
import { ContextReads } from "./use-session-runtime";

const workspaceId = "1234567890abcdef";
const worker = { workspaceId, id: "A", path: "", name: null, label: null, updatedAt: null, presetId: "standard", eventCount: 0, messageCount: 0 };
const options = { workspaceId, worker, preset: "standard", model: null, thinking: null, policy: null,
  current: () => true, onWorker: () => assert.fail("unexpected worker change"), checkTrust: async () => true };

test("idle, steer and queue delivery preserve the selected text and attachment IDs", () => {
  const file = { type: "attachment" as const, workspaceId, id: "fixture-1", name: "note.txt", mime: "text/plain", size: 1 };
  assert.deepEqual(turnRequest("one", [], false, "steer"), { method: "turn.submit", params: { message: "one" } });
  assert.deepEqual(turnRequest("", [file], true, "steer"), { method: "turn.steer", params: { message: [file] } });
  assert.deepEqual(turnRequest("frozen", [file], true, "queue"), { method: "turn.follow-up",
    params: { message: [{ type: "text", text: "frozen" }, file] } });
});

test("dispatch rechecks live approvals, session, phase and running turn after preparation", () => {
  const idle = { sessionId: worker.id, state: { phase: "idle" }, interactions: [] };
  assert.ok(canDispatch(worker, worker, idle));
  assert.equal(canDispatch(worker, worker, null), false);
  assert.equal(canDispatch(worker, { ...worker, workspaceId: "other" }, idle), false);
  assert.equal(canDispatch(worker, worker, { ...idle, sessionId: "B" }), false);
  assert.equal(canDispatch(worker, worker, { ...idle, interactions: [{ id: "approval" }] }), false);
  const active = { ...idle, state: { phase: "model", "run-id": "first" } };
  assert.equal(canDispatch(worker, worker, active), false);
  assert.equal(canDispatch(worker, worker, idle, active.state), false);
  assert.equal(canDispatch(worker, worker, active, { ...active.state, "run-id": "second" }), false);
  assert.ok(canDispatch(worker, worker, active, active.state));
});

test("idle reads cannot supersede a refresh and a snapshot fences both kinds of context read", () => {
  const scope = new ContextReads();
  const refresh = scope.begin(false), idle = scope.begin(true);
  assert.ok(refresh() && idle());
  const second = scope.begin(true);
  assert.ok(refresh() && !idle() && second());
  const latest = scope.begin(false);
  assert.ok(!refresh() && !second() && latest());
  const fill = scope.begin(true);
  scope.advance();
  assert.ok(!latest() && !fill());
});

test("missing preset, cross-project worker, cancelled trust and superseded reads cannot dispatch", async t => {
  t.mock.method(globalThis, "fetch", async () => assert.fail("no network access"));
  await assert.rejects(prepareDraft({ ...options, preset: "" }));
  await assert.rejects(prepareDraft({ ...options, workspaceId: "different" }));
  assert.equal(await prepareDraft({ ...options, current: () => false }), undefined);
  assert.equal(await prepareDraft({ ...options, checkTrust: async () => false }), undefined);
  let current = true;
  const methods: string[] = [];
  t.mock.method(api, "rpc", async (id: string, method: string, _: unknown, project: string) => {
    assert.equal(project, workspaceId); assert.equal(id, worker.id);
    methods.push(method);
    current = false;
    return { current: { id: "other" }, providers: [{ id: "target" }] };
  });
  assert.equal(await prepareDraft({ ...options, current: () => current, model: { id: "target" } }), undefined);
  assert.deepEqual(methods, ["model.list"]);
});
