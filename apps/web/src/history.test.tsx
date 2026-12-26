import { interruptionChecks } from "./InterruptionCard";
import { InstructionChanges } from "./InstructionChanges";
import { renderToStaticMarkup } from "react-dom/server";

import test from "node:test";
import assert from "node:assert/strict";
import { applyHostEvent, fromSnapshot, prependHistory } from "./projection";
import { fixtureSnapshot } from "./timeline-fixture-data";
import type { HistoryBoundary } from "./history";
import type { DurableEvent } from "./types";

import { backgroundJobs } from "./BackgroundJobs";
import { draftDisabledReason } from "./draft-recovery";
import { resendSource, resendReceipt } from "./resend";

const base = fixtureSnapshot(0);
const event = (seq: number, type: string, data: Record<string, unknown>): DurableEvent =>
  ({ seq, type, data, id: String(seq), at: "2026-11-01T00:00:00Z" });
const boundary = (before: number, head: number): HistoryBoundary => ({
  generation: 0, before, head, more: before > 1, runs: [], calls: [], jobs: [], queues: [],
  totals: { turns: before - 1, calls: 0, steps: 0, durationMs: 0 },
});

test("10k history survives an overlapping reconnect during backfill, duplicate delivery and a clear fence", () => {
  const all = Array.from({ length: 10020 }, (_, i) => event(i + 1, "message", { message: { role: "user", content: "x".repeat(180) } }));
  const page = (end: number) => ({ ...base, events: all.slice(end - 200, end), history: boundary(end - 199, end) });
  let view = fromSnapshot(page(10000));
  view = prependHistory(view, page(9800));
  const pending = page(9600);
  view = fromSnapshot(page(10020), view);
  assert.equal(view.events.length, 420);
  view = prependHistory(view, pending);
  assert.equal(prependHistory(view, pending), view);
  for (let end = 9400; end > 0; end -= 200) view = prependHistory(view, page(end));
  assert.deepEqual(view.events.map(e => e.id), all.map(e => e.id));
  assert.equal(view.summary.turns, 10020);
  const clear = applyHostEvent(fromSnapshot(page(10020)), { hostSeq: 1, version: 1, type: "event",
    event: "session/clear", durable: true, event_id: "clear", seq: 10021 });
  assert.equal(prependHistory(clear, page(9820)), clear);
  assert.equal(fromSnapshot(page(10020), clear), clear);
  assert.deepEqual(clear.events.map(e => e.id), ["clear"]);
});

test("boundary facts carry scoped calls, recovery, abandoned queue items and open jobs without synthetic durable events", () => {
  const scope = { "run-id": "r", "call-id": "same", step: 3, "assistant-event-id": "a" };
  const fact = (seq: number) => ({ seq, event_id: String(seq), at: "" });
  const history = { ...boundary(8, 10), runs: [{ ...fact(1), "run-id": "r" }],
    jobs: [{ ...fact(2), "job-id": "job" }], queues: [{ ...fact(3), id: "q", state: "pending" }],
    calls: [{ ...fact(4), ...scope, result: { ...fact(5), status: "unknown", ok: false },
      delivery: { ...fact(6), version: 1, "source-result-event-id": "5" } }] };
  const events = [event(8, "queue/discarded", { id: "q", message: "discarded" }),
    event(9, "tool/call", { ...scope, step: 4 }), event(10, "tool/result", { ...scope, step: 4, ok: true })];
  const view = fromSnapshot({ ...base, history, events });
  assert.equal(view.timeline.activeRunId, "r");
  assert.equal(view.timeline.queueStates.get("q"), "discarded");
  assert.deepEqual([...view.timeline.results.values()].map(e => e.data.status ?? e.data.ok), ["unknown", true]);
  assert.equal(view.history?.calls[0].delivery?.["source-result-event-id"], "5");
  assert.equal([...view.timeline.results.values()][0].data.repaired, true);
  assert.equal(view.timeline.rows.find(row => row.kind === "job")?.id, "job:job");
  const closed = applyHostEvent(view, { hostSeq: 1, version: 1, type: "event", event: "job/completed",
    durable: true, seq: 11, event_id: "11", data: { "job-id": "job", status: "cancelled" } });
  assert.deepEqual(closed.timeline.rows.flatMap(row => row.kind === "job" ? [row.event.data.status] : []), ["cancelled"]);
  assert.deepEqual(view.events, events);
});

test("paged clear and fork identities fence draft and resend until the original pair is loaded", () => {
  const data = { id: "q", kind: "follow-up", message: "same" };
  const added = event(6, "queue/added", data), discarded = event(7, "queue/discarded", data);
  const history = { ...boundary(7, 7), generation: 2, origin: { id: "fork", seq: 5 },
    queues: [{ event_id: "6", seq: 6, at: "", id: "q", state: "pending" }] };
  const tail = fromSnapshot({ ...base, history, events: [discarded] });
  assert.equal(draftDisabledReason(tail, discarded), null);
  assert.equal(resendSource(tail, discarded), null);
  const loaded = prependHistory(tail, { ...base, history: { ...history, before: 6, queues: [] }, events: [added] });
  assert.equal(resendSource(loaded, discarded)?.identity.generation, "fork");
  const clear = applyHostEvent(loaded, { hostSeq: 1, version: 1, type: "event",
    event: "session/clear", durable: true, event_id: "clear", seq: 8 });
  assert.ok(draftDisabledReason(clear, discarded));
  assert.equal(resendSource(clear, discarded), null);
});

test("job without worker survives a page boundary as unknown and clear retires the snapshot", () => {
  const job = { "job-id": "abcdefghi", status: "running", description: "Build" };
  const history = { ...boundary(4, 4), jobs: [{ ...job, event_id: "2", at: "", seq: 2 }] };
  const page = { ...base, events: [event(4, "step/end", {})], history };
  const lost = fromSnapshot(page);
  assert.deepEqual(backgroundJobs(base.session_id, lost, true).map(j => [j.description, j.status]), [["Build", "unknown"]]);
  const live = fromSnapshot({ ...page, background_jobs: [job] });
  assert.equal(backgroundJobs(base.session_id, live, true)[0].status, "running");
  const clear = applyHostEvent(live, { hostSeq: 1, version: 1, type: "event",
    event: "session/clear", durable: true, event_id: "clear", seq: 5 });
  assert.deepEqual(backgroundJobs(base.session_id, clear, true), []);
});

test("a repaired tool message joins the original scoped result across pages", () => {
  const scope = { "run-id": "r", step: 1, session_id: base.session_id, "assistant-event-id": "a" };
  const history = { ...boundary(5, 5), calls: [{ ...scope, "call-id": "c", event_id: "3", seq: 3, at: "",
    result: { event_id: "4", seq: 4, at: "", ok: true } }] };
  const message = event(5, "message", { ...scope, message: { role: "tool", tool_call_id: "c" },
    recovery: { "source-result-event-id": "4" } });
  const view = fromSnapshot({ ...base, history, events: [message] });
  assert.equal([...view.timeline.results.values()][0].data.repaired, true);
});

test("clear retires earlier receipts and orphaned late discards even on a tail page", () => {
  const identity = { session_id: base.session_id, generation: "initial", queue_id: "q", confirmed: true as const };
  const data = { resend: { ...identity, request_id: "old" }, "run-id": "r" };
  const claim = event(1, "queue/resend-pending", data), start = event(2, "agent/run/start", data);
  const clear = event(3, "session/clear", {});
  assert.equal(resendReceipt([claim, start], identity)?.run, "r");
  assert.equal(resendReceipt([claim, start, clear], identity), null);
  assert.equal(resendReceipt([clear, { ...claim, seq: 4 }, { ...start, seq: 5 }], identity), null);
  const late = event(6, "queue/discarded", { kind: "follow-up", id: "q", message: "old" });
  for (const events of [[clear, late], [late]]) {
    const view = fromSnapshot({ ...base, events, history: { ...boundary(events[0].seq, 6),
      generation: 3, origin: { seq: 3, id: clear.id } } });
    assert.ok(draftDisabledReason(view, late));
    assert.equal(view.timeline.rows.filter(row => row.kind === "queued").length, 0);
  }
});

test("run start on the preceding page and a stale same-generation snapshot", () => {
  const scope = { "run-id": "r", step: 1, session_id: base.session_id };
  const call = { ...scope, "assistant-event-id": "2", "call-id": "a", name: "probe" };
  const end = event(6, "agent/run/end", { "run-id": "r", status: "uncertain" });
  const events = [event(2, "message", { ...scope, message: { role: "assistant",
    tool_calls: [{ id: "a", function: { name: "probe" } }] } }), event(3, "tool/call", call),
    event(4, "tool/start", call), event(5, "tool/result", { ...call, content: "ok", ok: true }), end,
    ...Array.from({ length: 195 }, (_, i) => event(i + 7, "session/name", {}))];
  const snapshot = { ...base, events, history: { ...boundary(2, 201),
    runs: [{ event_id: "1", at: "", seq: 1, "run-id": "r" }] } };
  const view = fromSnapshot(snapshot);
  assert.deepEqual(interruptionChecks(view.events, base.session_id, end).map(c => c.state), ["recorded"]);
  assert.deepEqual(interruptionChecks(view.events, base.session_id, end, view.history).map(c => c.state), ["recorded"]);
  assert.deepEqual(interruptionChecks(view.events, base.session_id, end, boundary(2, 201)), []);
  const live = applyHostEvent(view, { hostSeq: 1, version: 1, type: "event", durable: true,
    event: "session/name", event_id: "202", seq: 202, data: {} });
  assert.equal(fromSnapshot(snapshot, live).events.at(-1)?.seq, 202);
});

test("a reused call id cannot relabel a completed background job", () => {
  const job = { "job-id": "123456789", "source-call-id": "c" };
  const tool = (seq: number, description: string, background: boolean) => event(seq, "tool/call", {
    name: "bash", "call-id": "c", "run-id": "r", step: seq, arguments: { description, run_in_background: background } });
  const events = [tool(1, "first", true), event(2, "job/started", job),
    event(3, "job/completed", { ...job, status: "completed" }), tool(4, "foreground", false), tool(5, "next", true)];
  assert.equal(backgroundJobs(base.session_id, { events }, true)[0].description, "first");
});

test("old replayed MCP names cannot reveal credentials in change details", () => {
  const html = renderToStaticMarkup(<InstructionChanges data={{ step: 2, added: ["mcp__local__sk-test-SECRET"],
    removed: ["mcp__ghp_SECRET__probe", "mcp__local__safe"] }} open onToggle={() => {}} />);
  assert.match(html, /mcp__local__safe/);
  assert.doesNotMatch(html, /SECRET/);
});

test("clipped tool evidence must match the declaration, scope and generation, never just an id", () => {
  const scope = { session_id: "A", step: 2, "run-id": "r", "assistant-event-id": "3", "call-id": "a", name: "probe" };
  const declaration = event(3, "message", { ...scope, message: { role: "assistant",
    tool_calls: [{ id: "a", function: { name: "probe" } }] } });
  const invocation = event(4, "tool/call", scope);
  const receipt = event(5, "tool/result", { ...scope, "has-content": true, ok: true });
  const terminal = event(7, "agent/run/end", { "run-id": "r", status: "uncertain" });
  const history = { ...boundary(6, 7), runs: [{ event_id: "1", at: "", seq: 1, "run-id": "r" }] };
  const check = (change: Record<string, unknown>) => interruptionChecks([terminal], "A", terminal, {
    ...history, calls: [{ event_id: "4", at: "", seq: 4, ...scope, declaration, invocation, receipt, ...change }],
  }).map(c => c.state);
  assert.deepEqual(check({}), ["recorded"]);
  for (const patch of [{ session_id: "foreign" }, { step: 1 }, { "run-id": "other" }, { "assistant-event-id": "wrong" },
    { "call-id": "other" }, { name: "other" }, { "has-content": false }, { details: { uncertain: true } }])
    assert.deepEqual(check({ receipt: { ...receipt, data: { ...receipt.data, ...patch } } }), ["unknown"]);
  assert.deepEqual(check({ "duplicate-result": true }), ["unknown"]);
  assert.deepEqual(check({ receipt: { ...receipt, seq: 6 } }), ["unknown"]);
  assert.deepEqual(check({ receipt: { ...receipt, data: { ...receipt.data, ok: false } } }), ["failed"]);
  assert.deepEqual(check({ declaration: undefined }), ["unknown"]);
  assert.deepEqual(check({ session_id: "other" }), []);
});
