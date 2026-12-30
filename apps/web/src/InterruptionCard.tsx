import { useEffect, useMemo, useState } from "react";
import { api } from "./api";
import { useWorkspaceId } from "./WorkspaceLinks";
import type { HistoryPage } from "./history";
import type { DurableEvent } from "./types";
import type { Projection } from "./projection";
import { uiText as t } from "./i18n";
import { toolFailed, toolUnknown } from "./tool-status";

export type ReceiptState = "recorded" | "failed" | "unknown" | "not-started";
export interface Check {
  step: number;
  id: string;
  name: string;
  state: ReceiptState;
  records: DurableEvent[];
}

function receiptState(event: DurableEvent, summarized: boolean): ReceiptState {
  const data = event.data;
  const details = data.details as Record<string, unknown> | undefined;
  const recovery = data.recovery as Record<string, unknown> | undefined;
  if (toolUnknown(event) || data.cancelled || data.status === "canceled") return "unknown";
  if (recovery?.["execution-state"] === "not-started" && details?.["execution-state"] === "not-started")
    return "not-started";
  if (recovery || details?.recovered || (summarized ? data["has-content"] !== true : data.content == null) || (data.ok == null && data.status == null)) return "unknown";
  return toolFailed(event) ? "failed" : "recorded";
}

/** Only durable facts within this run's envelope can establish an outcome.
 * Assistant declarations survive crashes even before tool/call was written. */
export function interruptionChecks(events: DurableEvent[], session: string, terminal: DurableEvent, history?: Projection["history"]): Check[] {
  const run = terminal.data["run-id"];
  const calls = new Map<string, Check>();
  const key = (step: number, assistant: string, id: string) => JSON.stringify([step, assistant, id]);
  if (terminal.data.session_id != null && terminal.data.session_id !== session) return [];
  // A page may begin inside a run. Require an explicitly scoped assistant
  // before accepting its receipts, and never infer across a clear or fork.
  const start = history?.runs.find(item => item["run-id"] === run
    && item.seq > history.generation && item.seq < history.before);
  let active = !!start;
  let partial = !history && events[0]?.seq > 1;
  let boundary = events.length - 1;
  while (boundary >= 0 && !["session/clear", "session/fork"].includes(events[boundary].type)) boundary--;
  if (boundary >= 0) active = false;
  const prior: DurableEvent[] = [];
  if (active && history && start) {
    for (const call of history.calls) {
      if (call["run-id"] !== run || call.session_id !== session) continue;
      // Older paged servers have a locator but no declaration proof.
      // Keep an unknown row and let the user inspect the original event.
      if (!call.declaration && !call.invocation && call.seq > start.seq && call.seq < history.before
        && typeof call["assistant-event-id"] === "string" && typeof call["call-id"] === "string"
        && typeof call.step === "number" && Number.isSafeInteger(call.step) && call.step > 0) {
        const id = call["call-id"];
        calls.set(key(call.step, call["assistant-event-id"], id), { step: call.step, id,
          name: String(call.name || "tool"), state: "unknown", records: [{ id: call.event_id, seq: call.seq,
            at: call.at, type: call.proposed ? "message" : "tool/call", data: {} }] });
      }
      for (const record of [call.declaration, call.invocation, call.start, call.receipt, call.delivery?.record]) {
        if (!record || record.seq <= start.seq || record.seq >= history.before || record.data.session_id !== session
          || record.data["run-id"] !== run || record.data.step !== call.step) continue;
        if (record === call.declaration ? record.id !== call["assistant-event-id"]
          : record.data["assistant-event-id"] !== call["assistant-event-id"] || record.data["call-id"] !== call["call-id"]) continue;
        if (record === call.receipt && call["duplicate-result"]) continue;
        prior.push(record);
      }
    }
    prior.sort((a, b) => a.seq - b.seq);
  }
  for (const event of [...prior, ...events.slice(boundary + 1)]) {
    const d = event.data;
    if (d.session_id != null && d.session_id !== session) continue;
    if (partial && boundary < 0 && event.type === "message" && d.session_id === session
      && (d.message as { role?: string })?.role === "assistant" && typeof run === "string" && d["run-id"] === run)
      active = true;
    if (event.type === "agent/run/start") {
      partial = false;
      active = d["run-id"] === run;
      if (active) calls.clear();
    }
    if (!active || d["run-id"] !== run) continue;
    if (event.type === "agent/run/end" || event.type === "agent.run/end") break;
    const step = d.step;
    if (typeof step !== "number" || !Number.isSafeInteger(step) || step < 1) continue;
    const message = d.message as { role?: string; tool_calls?: unknown; tool_call_id?: string } | undefined;
    if (event.type === "message" && message?.role === "assistant" && Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls) {
        if (!call?.id || typeof call.id !== "string") continue;
        calls.set(key(step, event.id, call.id), { step, id: call.id, name: String(call.function?.name || "tool"),
          state: "unknown", records: [event] });
      }
      continue;
    }
    const id = d["call-id"] ?? message?.tool_call_id, assistant = d["assistant-event-id"];
    if (typeof id !== "string" || typeof assistant !== "string") continue;
    const identity = key(step, assistant, id);
    const check = calls.get(identity);
    if (!check) {
      if (event.type === "tool/call") calls.set(identity, { step, id, name: String(d.name || "tool"),
        state: "unknown", records: [event] });
      continue;
    }
    if (event.type === "message" && message?.role === "tool" && message.tool_call_id === id) check.records.push(event);
    if (!["tool/call", "tool/start", "tool/result"].includes(event.type)) continue;
    if (event.type === "tool/result") {
      const source = check.records[0];
      const contradictoryStart = (d.recovery as Record<string, unknown> | undefined)?.["execution-state"] === "not-started"
        && check.records.some(r => r.type === "tool/start");
      check.state = !contradictoryStart && source.type === "message" && source.data.session_id === session && d.session_id === session
        && d.name === check.name && event.seq > source.seq && !check.records.some(r => r.type === "tool/result")
        ? receiptState(event, event.seq < (history?.before ?? 0)) : "unknown";
    }
    check.records.push(event);
  }
  return [...calls.values()];
}

// Fetch only the referenced earlier records. Never render a compact boundary
// fact as the original event, or follow a cursor into another generation.
export async function loadEvidence(records: DurableEvent[], session: string, generation: number, before: number, workspaceId: string) {
  const originals: DurableEvent[] = [];
  for (const record of records) {
    if (record.seq >= before) { originals.push(record); continue; }
    const page = await api.rpc<HistoryPage>(session, "session.events", { before: record.seq + 1, generation, limit: 1 }, workspaceId);
    const original = page.events[0];
    if (page.session_id !== session || page.history.generation !== generation || page.events.length !== 1
      || original.id !== record.id || original.seq !== record.seq || original.type !== record.type)
      throw new Error(t("原记录已变化，请刷新会话。"));
    originals.push(original);
  }
  return originals;
}

function Evidence({ records, session, history }: { records: DurableEvent[]; session: string; history?: Projection["history"] }) {
  const workspaceId = useWorkspaceId();
  const [open, setOpen] = useState(false);
  const [originals, setOriginals] = useState<DurableEvent[] | null>(null);
  const [failed, setFailed] = useState(false);
  const before = history?.before ?? 0, generation = history?.generation ?? 0;
  const partial = records.some(record => record.seq < before);
  useEffect(() => {
    if (!open || !partial) return;
    if (!workspaceId) { setFailed(true); return; }
    let current = true;
    setOriginals(null);
    setFailed(false);
    void loadEvidence(records, session, generation, before, workspaceId).then(
      rows => { if (current) setOriginals(rows); },
      () => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [open, partial, records, session, generation, before, workspaceId]);
  const rows = partial ? originals : records;
  return <details onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>{t("查看原记录")}</summary>
    {open && (rows ? <pre>{JSON.stringify(rows, null, 2)}</pre>
      : <p>{failed ? t("原记录暂不可用，请刷新或加载更早记录。") : t("正在读取原记录…")}</p>)}
  </details>;
}

export function InterruptionCard({ projection, terminal }: { projection: Projection; terminal: DurableEvent }) {
  const checks = useMemo(() => interruptionChecks(projection.events, projection.sessionId, terminal, projection.history),
    [projection.events, projection.sessionId, terminal, projection.history]);
  const labels = { recorded: t("结果已落盘"), failed: t("失败结果已落盘"), unknown: t("结果未知，待核对"),
    "not-started": t("未派发") };
  return <section className="interruption-card">
    <strong>{t("中断核对")} · {String(terminal.data["run-id"])}</strong>
    <p>{t("操作可能已经生效。请核对外部状态，系统不会自动重试。")}</p>
    {!checks.length && <p>{t("缺少工具证据，结果未知。")}</p>}
    {checks.map(check => <div key={JSON.stringify([projection.sessionId, projection.history?.generation, check.records[0].id, check.id])}>
      {t("步骤 {0}", check.step)} · {check.name} · {check.id} · <b>{labels[check.state]}</b>
      <Evidence records={check.records} session={projection.sessionId} history={projection.history} />
    </div>)}
  </section>;
}
