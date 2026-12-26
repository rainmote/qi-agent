import assert from "node:assert/strict";
import test from "node:test";
import { createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { recoverDraft, draftDisabledReason } from "./draft-recovery";
import { Timeline } from "./Timeline";
import { fromSnapshot } from "./projection";
import { fixtureSnapshot } from "./timeline-fixture-data";
import type { DurableEvent } from "./types";

function event(seq: number, type: string, data: Record<string, unknown>): DurableEvent {
  return { id: "e" + seq, seq, type, data, at: "2026-11-13T08:00:00Z" };
}
const start = event(1, "agent/run/start", { "run-id": "r" });
const end = event(10, "agent/run/end", { "run-id": "r", status: "uncertain", reason: "restored" });
const scope = { session_id: "A", "run-id": "r", step: 1 };
const assistant = event(3, "message", { ...scope, message: { role: "assistant", tool_calls: [
  { id: "a", function: { name: "probe", arguments: "{}" } },
] } });
const receipt = { ...scope, "assistant-event-id": "e3", "call-id": "a", name: "probe", content: "saved", ok: true };
function render(events: DurableEvent[]) {
  const projection = fromSnapshot({ ...fixtureSnapshot(0), session_id: "A", events, state: { phase: "idle" } });
  return renderToStaticMarkup(<Timeline projection={projection} scrollRef={createRef()} onRestore={() => {}} onContinue={() => {}} />);
}

test("only the discarded identity offers draft recovery after reload", () => {
  const events = [start, ...["a", "b", "c"].map((id, i) => event(i + 2, "queue/added", { id, message: "same" })),
    event(5, "message", { message: { role: "user", content: "same" } }),
    event(6, "queue/consumed", { id: "a" }), event(7, "queue/discarded", { id: "b", message: "same" }), end];
  const html = render(events);
  assert.equal(html.match(/恢复到草稿/g)?.length, 1);
  assert.match(html, /发送状态未确认/);
  assert.doesNotMatch(render([...events, event(11, "session/clear", {}),
    event(12, "queue/discarded", { id: "b", message: "late" })]), /恢复到草稿|中断核对/);
});

test("restored outcome distinguishes a receipt from a synthetic unknown", () => {
  const html = render([start, assistant, event(4, "tool/result", receipt), end]);
  assert.match(html, /中断核对/);
  assert.match(html, /结果已落盘/);
  assert.doesNotMatch(html, /继续生成/);
  const unknown = render([start, assistant, event(4, "tool/result", { ...receipt, details: { uncertain: true } }), end]);
  assert.match(unknown, /结果未知，待核对/);
  assert.doesNotMatch(unknown, /结果已落盘/);
});

test("receipt binding rejects foreign, conflicting, incomplete and late evidence", () => {
  for (const change of [{ session_id: "B" }, { step: 2 }, { "run-id": "other" }, { "call-id": "other" },
    { "assistant-event-id": "wrong" }, { name: "other" }, { content: undefined }, { status: "uncertain" }]) {
    const html = render([start, assistant, event(4, "tool/result", { ...receipt, ...change }), end]);
    assert.match(html, /结果未知，待核对/);
    assert.doesNotMatch(html, /结果已落盘/);
  }
  assert.match(render([start, end]), /缺少工具证据，结果未知/);
  assert.match(render([start, assistant, end, event(11, "tool/result", receipt)]), /结果未知，待核对/);
  assert.match(render([start, assistant, event(4, "tool/result", receipt), event(5, "tool/result", receipt), end]),
    /结果未知，待核对/);
  assert.match(render([start, assistant, event(4, "tool/result", { ...receipt, ok: false,
    details: { "execution-state": "not-started" }, recovery: { "execution-state": "not-started" } }), end]), /未派发/);
});

test("forked history and explicit foreign discards cannot restore", () => {
  const discard = event(2, "queue/discarded", { id: "b", message: "parent" });
  assert.doesNotMatch(render([discard, event(3, "session/fork", { session_id: "A" })]), /恢复到草稿/);
  assert.doesNotMatch(render([event(2, "queue/discarded", { ...discard.data, session_id: "B" })]), /恢复到草稿/);
});

test("reused call IDs preserve each step's receipt and unknown is not a failure", () => {
  const html = render([start, assistant, event(4, "tool/call", receipt), event(5, "tool/result", receipt),
    event(6, "step/start", { step: 2 }), event(7, "message", { ...assistant.data, step: 2 }),
    event(8, "tool/call", { ...receipt, step: 2, "assistant-event-id": "e7" }),
    event(9, "tool/result", { ...receipt, step: 2, "assistant-event-id": "e7", ok: false,
      status: "unknown", details: { uncertain: true } }), end]);
  assert.match(html, /结果未知，待核对/);
  assert.match(html, /结果已落盘/);
  assert.doesNotMatch(html, /调用失败|1 失败|2 失败/);
});

test("attachment recovery is all-or-nothing and never probes foreign or malformed references", async () => {
  const workspace = "0123456789abcdef";
  const file = { type: "attachment", id: "file-12345", workspaceId: workspace, name: "ok.txt", mime: "text/plain", size: 2 };
  const probes: string[] = [];
  await assert.rejects(recoverDraft([file, { ...file, name: "foreign", workspaceId: "aaaaaaaaaaaaaaaa" },
    { ...file, name: "invalid", id: "../../private" }, { ...file, name: "deleted", id: "file-67890" }],
    workspace, async item => { probes.push(item.name); return item.name === "ok.txt"; }), /foreign, invalid, deleted/);
  assert.deepEqual(probes, ["ok.txt", "deleted"]);
  assert.deepEqual(await recoverDraft([file], workspace, async () => true), { text: "", files: [file] });
});

test("stale draft callbacks recheck the latest durable identity", () => {
  const discarded = event(2, "queue/discarded", { id: "b", message: "draft" });
  const project = (...events: DurableEvent[]) => fromSnapshot({ ...fixtureSnapshot(0), events });
  assert.equal(draftDisabledReason(project(discarded), discarded), null);
  assert.equal(draftDisabledReason(project(discarded, event(3, "queue/consumed", { id: "b" })), discarded), "consumed");
  assert.equal(draftDisabledReason(project(discarded, event(3, "session/clear", {})), discarded), "cleared");
  assert.equal(draftDisabledReason(project(discarded, event(3, "queue/discarded", discarded.data)), discarded), "superseded");
});
