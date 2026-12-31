import { PrunedResults } from "./PrunedResults";
import { resendSource } from "./resend";
import { validAttachment, draftDisabledReason } from "./draft-recovery";
import { InterruptionCard } from "./InterruptionCard";
import { InstructionChanges } from "./InstructionChanges";
import { uiText as t } from "./i18n";
import { useWebPreferences } from "./web-preferences";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject, type ReactNode } from "react";
import { Icon } from "./icons";
import { MarkdownContent } from "./MarkdownContent";
import { ToolResultImages } from "./ToolResultImages";
import { PluginSlots, type PluginSlot } from "./PluginSlots";
import type { Projection } from "./projection";
import { toolResultKey, type ToolBatch, type QueuedState } from "./timeline-model";
import { joinedLayout, timelineLayout, type RowMeasurement, type ScrollAnchor } from "./virtual-timeline";
import type { DurableEvent } from "./types";
import { outcomeText, runOutcome } from "./run-outcome";
import { messageText } from "./message-content";
import { continuableRun } from "./run-continuation";
import { displayTranscript, liveReasoningRow, type CollapseTiming, type TranscriptView, type TranscriptRow, type StepControl, type FoldedReplies } from "./transcript-display";

import { toolUnknown, toolFailed, toolFailureSummary } from "./tool-status";
import { processCategory, processSummary, toolSummary } from "./process-summary";

function text(value: unknown): string {
  if (typeof value === "string") return value;
  if (value == null) return "";
  return JSON.stringify(value, null, 2);
}

export function operationTarget(call: DurableEvent, maxLength = 96): string {
  return toolSummary(String(call.data.name || "tool"), call.data.arguments, maxLength);
}

export type { ToolBatch } from "./timeline-model";

export function buildToolBatches(events: DurableEvent[]): {
  batches: Map<string, ToolBatch>;
  groupedCallIds: Set<string>;
} {
  const batches = new Map<string, ToolBatch>();
  const groupedCallIds = new Set<string>();
  let calls: DurableEvent[] = [];
  const flush = () => {
    if (!calls.length) return;
    const [first, ...rest] = calls;
    batches.set(first.id, { id: first.id, calls });
    rest.forEach((call) => groupedCallIds.add(call.id));
    calls = [];
  };
  for (const event of events) {
    if (event.type === "step/start") flush();
    if (event.type === "tool/call") calls.push(event);
    if (event.type === "step/end") flush();
  }
  flush();
  return { batches, groupedCallIds };
}

export function pluginResultData(result: DurableEvent): unknown {
  if (result.data.value !== undefined) return result.data.value;
  const content = result.data.content;
  if (typeof content !== "string" || content.length > 524288) return null;
  try { return JSON.parse(content) as unknown; } catch { return null; }
}

export function toolBatchStatus(batch: ToolBatch, results: ReadonlyMap<string, DurableEvent>, active: boolean) {
  const received = batch.calls.filter(call => results.has(toolResultKey(call)));
  const completed = received.filter(call => !toolUnknown(results.get(toolResultKey(call)))).length;
  const failed = batch.calls.filter(call => toolFailed(results.get(toolResultKey(call)))).length;
  const missing = batch.calls.length - completed;
  return { completed, failed, missing, running: active && received.length < batch.calls.length };
}

const toolCategories: Record<string, string> = {
  read: "读取", read_file: "读取", write: "写入", write_file: "写入", edit: "编辑", edit_file: "编辑",
  grep: "搜索", find: "搜索", lsp_query: "代码查询", bash: "命令", bb_repl: "代码执行",
  delegate_task: "子任务", fork_agent: "子任务", web_search: "网页搜索", web_fetch: "网页读取",
  computer_js: "电脑操作", computer_js_reset: "电脑操作", terminal: "命令",
};

export function toolBatchLabel(batch: ToolBatch): string {
  if (batch.calls.length === 1) return String(batch.calls[0].data.name || "tool");
  const counts = new Map<string, number>();
  for (const call of batch.calls) {
    const name = String(call.data.name || "tool"), label = toolCategories[name] ? t(toolCategories[name]) : name;
    counts.set(label, (counts.get(label) || 0) + 1);
  }
  const categories = [...counts].slice(0, 3).map(([name, count]) => `${name} ×${count}`);
  return `${categories.join(" · ")}${counts.size > 3 ? t(" · 等 {0} 项", batch.calls.length) : ""}`;
}

function ProcessGroup({ row, results, activeCalls, mode, frame, onToggle, children }: {
  row: StepControl; results: ReadonlyMap<string, DurableEvent>; activeCalls: ReadonlySet<string>;
  mode: TranscriptView; frame?: StreamFrame; onToggle: () => void; children: ReactNode;
}) {
  const reasoning = useFrameText(frame, "reasoning");
  const { failed, missing } = toolBatchStatus(row.batch, results, false);
  const runningCalls = row.batch.calls.filter(call => activeCalls.has(call.id) && !results.has(toolResultKey(call)));
  const current = runningCalls.reduce<DurableEvent | undefined>((latest, call) =>
    !latest || Date.parse(call.at) >= Date.parse(latest.at) ? call : latest, undefined);
  const category = current ? processCategory(String(current.data.name || "")) : {label:"正在思考", icon:"think" as const};
  const summary = processSummary(row.batch.calls, row.content.some(item => item.kind === "context"));
  const detail = current ? operationTarget(current, 160) : reasoning.trim().split(/\n\s*\n/).at(-1)?.replace(/\s+/g, " ") || "";
  const nextTitle = row.closed ? summary.label : `${t(category.label)}${mode === "standard" && detail ? ` · ${detail}` : ""}`;
  const [title, setTitle] = useState(nextTitle);
  const shownAt = useRef(0);
  useEffect(() => {
    const apply = () => { setTitle(nextTitle); shownAt.current = performance.now(); };
    if (row.closed) { apply(); return; }
    const timer = setTimeout(apply, Math.max(0, 150 - (performance.now() - shownAt.current)));
    return () => clearTimeout(timer);
  }, [nextTitle, row.closed]);
  const body = useRef<HTMLDivElement>(null);
  const [fades, setFades] = useState("");
  const updateFades = useCallback(() => {
    const el = body.current;
    setFades(el ? `${el.scrollTop > 1 ? "fade-top" : ""} ${el.scrollHeight - el.clientHeight - el.scrollTop > 1 ? "fade-bottom" : ""}` : "");
  }, []);
  useLayoutEffect(() => {
    if (row.open && body.current) body.current.scrollTop = row.closed ? 0 : body.current.scrollHeight;
    updateFades();
  }, [row.open]);
  useEffect(() => {
    const el = body.current;
    if (!el) return;
    const observer = new ResizeObserver(updateFades); observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    updateFades(); return () => observer.disconnect();
  }, [row.open, updateFades]);
  const warnings = [failed ? t("{0} 失败", failed) : "",
    missing > runningCalls.length ? t("{0} 项结果未确认", missing - runningCalls.length) : ""].filter(Boolean).join(" · ");
  const failure = row.batch.calls.map(call => results.get(toolResultKey(call))).find(result => toolFailed(result));
  return <section className={`compact-step-group process-group ${failed ? "is-error" : !row.closed ? "is-running" : ""}`}>
    <button type="button" className="compact-step-toggle" aria-expanded={row.open} aria-controls={`${row.id}:body`} onClick={onToggle}>
      <span className="process-leading"><Icon name={row.closed ? summary.icon : category.icon} /><Icon name="chevronDown" /></span>
      <span className="process-label" title={nextTitle}>{row.closed ? nextTitle : title}</span>
      {warnings && <span className="process-warning">{warnings}</span>}
    </button>
    {!row.open && failure && <p className="tool-failure">{toolFailureSummary(failure)}</p>}
    {row.open && <div id={`${row.id}:body`} className={`process-body ${fades}`} ref={body} onScroll={updateFades}>
      <div className="process-content">{children}</div>
    </div>}
  </section>;
}

function ToolDetails({ call, result, pluginSlots }: {
  call: DurableEvent; result?: DurableEvent; pluginSlots: PluginSlot[];
}) {
  return <div className="tool-details">
    <div><span>{t("参数")}</span><pre>{call.data.boundary ? t("加载更早的记录") : text(call.data.arguments) || "{}"}</pre></div>
    {result && <div><span>{t("结果")}</span>
      <pre>{result.data.boundary ? t("加载更早的记录") : text(result.data.content || result.data.error)}</pre>
      {result.data.repaired === true && <p>{t("已恢复工具消息")}</p>}
      <ToolResultImages images={result.data.images} />
      {!result.data.boundary && !toolUnknown(result) && !toolFailed(result) && <PluginSlots slots={pluginSlots} slot="tool-result"
        toolName={String(call.data.name || "tool")} data={pluginResultData(result)} />}</div>}
  </div>;
}

function ToolRows({ batch, results, active, expanded, onToolToggle, pluginSlots }: {
  batch: ToolBatch; results: ReadonlyMap<string, DurableEvent>; active: boolean;
  expanded: ReadonlySet<string>; onToolToggle: (id: string, open: boolean) => void; pluginSlots: PluginSlot[];
}) {
  const { failed, missing, running } = toolBatchStatus(batch, results, active);
  const programs = new Map<string, DurableEvent[]>();
  for (const call of batch.calls) {
    if (call.data.name === "run_code") programs.set(toolResultKey(call), []);
  }
  const roots = batch.calls.filter(call => {
    const parent = call.data["parent-call-id"];
    const children = typeof parent === "string" ? programs.get(toolResultKey(call, parent)) : undefined;
    if (!children || call.data.name === "run_code") return true;
    children.push(call);
    return false;
  });
  const renderCall = (call: DurableEvent) => {
    const result = results.get(toolResultKey(call));
    const detailId = `call:${call.id}`, detailOpen = expanded.has(detailId);
    return <section key={call.id} data-tool-call={String(call.data.name || "tool")}>
      <button type="button" className="tool-batch-row" aria-expanded={detailOpen}
        onClick={() => onToolToggle(detailId, !detailOpen)}>
      <span className="tool-batch-name"><Icon name={processCategory(String(call.data.name || "")).icon} />{t(processCategory(String(call.data.name || "")).label)}</span>
      <span className="tool-target" title={operationTarget(call, 10_000)}>{operationTarget(call)}</span>
      <span className={`tool-item-status ${toolFailed(result) ? "failed" : result && !toolUnknown(result) ? "completed" : ""}`}>
        {toolUnknown(result) ? t("未确认") : result?.data.status === "not-started" ? t("未执行")
          : result ? (toolFailed(result) ? t("失败") : t("完成")) : active ? t("等待") : t("未确认")}
      </span>
      {result?.data["duration-ms"] != null
        ? <span className="tool-duration">{String(result.data["duration-ms"])} ms</span>
        : <span className="tool-duration" />}
      <Icon name="chevron" className={detailOpen ? "rotate" : ""} />
      </button>
      {result && toolFailed(result) && !detailOpen && <p className="tool-failure">{toolFailureSummary(result)}</p>}
      {detailOpen && <ToolDetails call={call} result={result} pluginSlots={pluginSlots} />}
    </section>;
  };
  return <article data-ungrouped="true" data-tool={batch.calls.length === 1 ? String(batch.calls[0].data.name) : undefined}
    className={`tool-card tool-batch ${failed ? "is-error" : running ? "is-running" : missing ? "is-unconfirmed" : "is-success"}`}>
    <div className="tool-batch-items">
      {roots.map(call => {
        const children = programs.get(toolResultKey(call));
        if (!children?.length) return renderCall(call);
        return <div key={call.id}>{renderCall(call)}
          <div className="ptc-subcalls" role="group" aria-label={t("程序内工具调用")}>{children.map(renderCall)}</div>
        </div>;
      })}
    </div>
  </article>;
}

export function UserMessageAttachments({ content }: { content: unknown }) {
  if (!Array.isArray(content)) return null;
  const candidates = content.filter((item) => item && typeof item === "object" && item.type === "attachment");
  if (!candidates.length) return null;
  return <div className="message-attachments" aria-label={t("消息附件")} style={{ display: "grid", gap: 10, maxWidth: "100%" }}>
    {candidates.slice(0, 8).map((item, index) => {
      if (!validAttachment(item)) return <p key={index}>{t("附件引用不可用。")}</p>;
      const path = `/api/workspaces/${encodeURIComponent(item.workspaceId)}/attachments/${encodeURIComponent(item.id)}`;
      return <figure key={`${item.id}-${index}`} style={{ margin: 0, minWidth: 0 }}>
        {/^(image\/(png|jpeg|gif|webp))$/.test(item.mime) && <img src={`${path}?download=0`} alt={item.name}
          loading="lazy" style={{ display: "block", maxWidth: "100%", maxHeight: 240, objectFit: "contain", borderRadius: 8 }} />}
        <figcaption style={{ display: "flex", gap: 8, flexWrap: "wrap", overflowWrap: "anywhere" }}>
          <a href={`${path}?download=1`} download={item.name}>{item.name}</a><small>{Math.ceil(item.size / 1024)} KiB</small>
        </figcaption>
      </figure>;
    })}
    {candidates.length > 8 && <p>{candidates.length - 8}{" " + t("个附件未显示。")}</p>}
  </div>;
}

function ResendAction({ source, disabled, submit, review }: {
  source: ReturnType<typeof resendSource>; disabled?: boolean; submit: () => void; review?: () => void;
}) {
  if (!source) return null;
  if (source.receipt?.run) return <div className="queue-status" role="status">{t("重送已接纳 · 运行 {0}", source.receipt.run)}</div>;
  if (source.receipt) return <button type="button" className="button ghost" onClick={review}>{t("重送待核对，刷新记录")}</button>;
  return <button type="button" className="button ghost" disabled={disabled} onClick={submit}>{t("原样重送")}</button>;
}

function QueuedMessage({ event, state, onRestore, disabled, children }: { children?: ReactNode; event: DurableEvent; state: QueuedState; onRestore?: (event: DurableEvent) => void; disabled?: boolean }) {
  const content = messageText(event.data.message);
  const reasons: Record<string, string> = {
    aborted: "运行已取消", error: "运行失败", "tool-terminated": "工具已结束本轮运行",
  };
  const reason = reasons[String(event.data.reason)];
  const status = state === "uncertain" ? t("发送状态未确认")
    : state === "discarded" ? `${t("未发送")}${reason ? ` · ${t(reason)}` : ""}`
    : event.data.kind === "steer" ? t("等待插话") : t("等待发送");
  return <article className="message message-user message-queued">
    <div className="message-body">
      <div className="queue-status" role="status">{status}</div>
      {content && <div className="message-content">{content}</div>}
      <UserMessageAttachments content={event.data.message} />
      {onRestore && <button type="button" className="button ghost" disabled={disabled}
        onClick={() => onRestore(event)}>{t("恢复到草稿")}</button>}
      {children}
      {content && <div className="message-actions"><button type="button" aria-label={t("复制")}
        onClick={() => void navigator.clipboard.writeText(content)}><Icon name="copy" /></button></div>}
    </div>
  </article>;
}

function Message({ event, frame, reasoningOpen, onReasoningToggle, hideReasoning = false, compact = false, showActions = true }: {
  event: DurableEvent; frame?: StreamFrame; reasoningOpen: boolean; onReasoningToggle: (open: boolean) => void;
  hideReasoning?: boolean; compact?: boolean; showActions?: boolean;
}) {
  const liveReasoning = useFrameText(frame, "reasoning");
  const message = event.data.message as Record<string, unknown> | undefined;
  if (!message || message.role === "tool") return null;
  const role = String(message.role || "assistant");
  const content = messageText(message.content);
  const hasAttachments = Array.isArray(message.content) && message.content.some((item) => item?.type === "attachment");
  const reasoning = liveReasoning || text(message.reasoning_content || message.reasoning);
  const calls = Array.isArray(message.tool_calls) ? message.tool_calls.length : 0;
  if (!content && !calls && !hasAttachments && !reasoning) return null;
  return <article className={`message message-${role}${!content && reasoning ? " message-process" : ""}`}>
    <div className="message-body">
      {role === "assistant" && reasoning && !hideReasoning && <details className="reasoning-row" open={reasoningOpen}
        onToggle={event => { if (event.target === event.currentTarget) onReasoningToggle(event.currentTarget.open); }}>
        <summary><Icon name="think" /><span>{t("思考")}</span>
          {!compact && !reasoningOpen && <span className="reasoning-first-line">{reasoning.split(/\r?\n/, 1)[0].replaceAll("**", "")}</span>}
          <Icon name="chevron" /></summary>
        <div><MarkdownContent content={reasoning} /></div></details>}
      {content && (role === "assistant"
        ? <MarkdownContent content={content} />
        : <div className="message-content">{content}</div>)}
      {role === "user" && <UserMessageAttachments content={message.content} />}
      {!compact && !content && calls > 0 && <div className="message-muted">{t("准备调用") + " "}{calls}{" " + t("个工具")}</div>}
      {content && (role !== "assistant" || showActions) && <div className="message-actions"><button type="button" aria-label={t("复制")}
        onClick={() => void navigator.clipboard.writeText(content)}><Icon name="copy" /></button>
        <time>{t("{0}月{1}日 {2}", new Date(event.at).getMonth() + 1, new Date(event.at).getDate(), new Date(event.at).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }))}</time></div>}
    </div>
  </article>;
}

type DisplayRow = TranscriptRow | { id: string; kind: "stream" | "run-error" };

function estimateRow(row: DisplayRow, width: number): number {
  if (row.kind === "context" || row.kind === "continuation" || row.kind === "job") return 64;
  if (row.kind === "tools") return 52;
  if (row.kind === "decision" || row.kind === "error" || row.kind === "run-error" || row.kind === "outcome") return 64;
  if (!("event" in row)) return 100;
  const content = row.kind === "queued" ? messageText(row.event.data.message)
    : text((row.event.data.message as Record<string, unknown>).content);
  const lines = content.split("\n").reduce((total, line) =>
    total + Math.max(1, Math.ceil(line.length / Math.max(20, width / 10))), 0);
  return Math.min(2_000, (row.kind === "queued" ? 90 : 62) + lines * 23);
}

function topLevel(rows: TranscriptRow[]) {
  const nested = new Set(rows.flatMap(row => row.kind === "step-control" && row.open ? row.content.map(item => item.id) : []));
  return rows.filter(row => !nested.has(row.id));
}

function rowLayout(rows: DisplayRow[], measurements: ReadonlyMap<string, RowMeasurement>, width: number) {
  return timelineLayout(rows.map(row => ({ id: row.id, estimate: estimateRow(row, width) })), measurements, width);
}

type TimelineProps = {
  onHistory?: () => Promise<void>;
  onBranch?: (event: DurableEvent) => void; branchDisabled?: boolean;
  location?: { row: string };
  projection: Projection; scrollRef: RefObject<HTMLDivElement | null>; pluginSlots?: PluginSlot[];
  view?: TranscriptView; collapseTiming?: CollapseTiming; foldedReplies?: FoldedReplies;
  onRestore?: (event: DurableEvent) => void; restoreDisabled?: boolean;
  onResend?: (event: DurableEvent) => void; resendDisabled?: boolean; onReview?: () => void;
  onContinue?: (runId: string) => void; continueDisabled?: boolean; onModelSettings?: () => void;
};

// App creates new closures on every notification. Forward actions to the latest
// committed props without making the virtual list depend on their identities.
function useAction<A extends unknown[], R>(action?: (...args: A) => R) {
  const latest = useRef(action);
  useLayoutEffect(() => { latest.current = action; }, [action]);
  const invoke = useCallback((...args: A) => latest.current!(...args), []);
  return action && invoke;
}

function partialText({ state }: Projection) {
  return {
    assistant: String(state["partial-assistant"] || state.partialAssistant || ""),
    reasoning: String(state["partial-reasoning"] || state.partialReasoning || ""),
  };
}

// A worker persists one assistant message per step before it publishes the next
// phase. Retire that step's preview even if the terminal event is still in flight.
function hasCommittedReply(events: DurableEvent[], run: string) {
  for (let index = events.length - 1; index >= 0; index--) {
    const { type, data } = events[index];
    if (type === "step/start" || type === "agent/run/start" || type === "session/clear") break;
    if (type === "message" && data["run-id"] === run && data.step != null
      && (data.message as { role?: string })?.role === "assistant") return true;
  }
  return false;
}

function sameStream(previous: Projection, next: Projection) {
  const run = next.state["run-id"] ?? next.timeline.activeRunId;
  if (!run || run !== (previous.state["run-id"] ?? previous.timeline.activeRunId)
    || next.state.phase !== "model" || previous.state.phase !== "model"
    || next.sessionId !== previous.sessionId || next.timeline !== previous.timeline || next.events !== previous.events
    || next.interactions !== previous.interactions || next.lastRunError !== previous.lastRunError
    || next.state["last-error"] !== previous.state["last-error"] || next.state.attempt !== previous.state.attempt
    || (next.stateRevision !== null && previous.stateRevision !== null && next.stateRevision <= previous.stateRevision)) return false;
  const { assistant, reasoning } = partialText(next);
  const prior = partialText(previous);
  return Boolean(assistant || reasoning) && Boolean(assistant) === Boolean(prior.assistant)
    && Boolean(reasoning) === Boolean(prior.reasoning);
}

// The projection has already checked revisions. Keep one complete snapshot
// per frame, with subscribers only on mounted live text and its group title.
function streamFrame(projection: Projection) {
  let current = partialText(projection);
  let latest = current;
  let request: number | undefined;
  const listeners = new Set<() => void>();
  return {
    projection,
    assistant: () => current.assistant,
    reasoning: () => current.reasoning,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    publish(next: Projection) {
      latest = partialText(next);
      if (request !== undefined) return;
      if (!listeners.size) { current = latest; return; }
      request = requestAnimationFrame(() => {
        request = undefined;
        current = latest;
        listeners.forEach(notify => notify());
      });
    },
    cancel() {
      if (request !== undefined) cancelAnimationFrame(request);
      request = undefined;
    },
  };
}
type StreamFrame = ReturnType<typeof streamFrame>;
const noSubscription = () => () => {};
const noText = () => "";
function useFrameText(frame: StreamFrame | undefined, field: "assistant" | "reasoning") {
  const read = frame?.[field] ?? noText;
  return useSyncExternalStore(frame?.subscribe ?? noSubscription, read, read);
}

function LiveAnswer({ frame }: { frame: StreamFrame }) {
  const text = useFrameText(frame, "assistant");
  return <article className="message message-assistant is-streaming">
    <div className="message-body"><MarkdownContent content={text} /></div>
  </article>;
}

export function Timeline(props: TimelineProps) {
  const [frame, setFrame] = useState(() => streamFrame(props.projection));
  // Any change to durable facts, run, phase, interactions or row structure
  // replaces the store during render. A pending frame cannot cross that boundary.
  if (frame.projection !== props.projection && !sameStream(frame.projection, props.projection)) {
    setFrame(streamFrame(props.projection));
  }
  useLayoutEffect(() => () => frame.cancel(), [frame]);
  useLayoutEffect(() => {
    if (frame.projection !== props.projection) frame.publish(props.projection);
  }, [frame, props.projection]);
  return <TimelineList {...props} frame={frame} projection={frame.projection} onHistory={useAction(props.onHistory)}
    onBranch={useAction(props.onBranch)} onContinue={useAction(props.onContinue)} onReview={useAction(props.onReview)}
    onModelSettings={useAction(props.onModelSettings)} onRestore={useAction(props.onRestore)} onResend={useAction(props.onResend)} />;
}

const noActiveCalls = new Set<string>();

const TimelineList = memo(function TimelineList({
  frame, location, onBranch, branchDisabled, onHistory, projection, scrollRef, pluginSlots = [],
  view = "standard", collapseTiming = "completion", foldedReplies = "all", onRestore, restoreDisabled,
  onResend, resendDisabled, onReview, onContinue, onModelSettings, continueDisabled = false,
}: TimelineProps & { frame: StreamFrame }) {
  const inner = useRef<HTMLDivElement>(null);
  const rowContainer = useRef<HTMLDivElement>(null);
  const nodes = useRef(new Map<string, HTMLDivElement>());
  const [measurements, setMeasurements] = useState<ReadonlyMap<string, RowMeasurement>>(new Map());
  const [tailMeasurements, setTailMeasurements] = useState<ReadonlyMap<string, RowMeasurement>>(new Map());
  const [viewport, setViewport] = useState({ top: Number.MAX_SAFE_INTEGER, height: 800, width: 760 });
  const [following, setFollowing] = useState(true);
  const follow = useRef(true);
  const anchor = useRef<ScrollAnchor | null>(null);
  const ignoredScrollTop = useRef<number | null>(null);
  const [choices, setExpanded] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [focusedRow, setFocusedRow] = useState<string | null>(null);
  const [focusedUngroupedRow, setFocusedUngroupedRow] = useState<string | null>(null);
  const { locale } = useWebPreferences();
  const continueRunId = onContinue ? continuableRun(projection) : null;
  const expanded = useMemo(() => new Set([...choices].filter(([,open]) => open).map(([id]) => id)), [choices]);
  const setExpandedRow = useCallback((id: string, open: boolean) => setExpanded((current) => {
    if (current.get(id) === open) return current;
    const next = new Map(current);
    next.set(id, open);
    return next;
  }), []);
  const transcript = useMemo(() => displayTranscript(projection.timeline, view, choices, focusedRow, collapseTiming, foldedReplies, focusedUngroupedRow),
    [projection.timeline, view, choices, focusedRow, collapseTiming, foldedReplies, focusedUngroupedRow, locale]);
  const run = projection.state["run-id"] ?? projection.timeline.activeRunId;
  const streaming = projection.state.phase === "model"
    && !(run && (projection.clearedRunIds.has(run) || transcript.settledRuns.has(run) || hasCommittedReply(projection.events, run)));
  const { assistant, reasoning } = partialText(projection);
  const history = useMemo<DisplayRow[]>(() => topLevel(transcript.rows.slice(0, transcript.tailStart)), [transcript]);
  const hasAnswer = streaming && Boolean(assistant), hasReasoning = streaming && Boolean(reasoning);
  const hasError = Boolean(projection.lastRunError);
  const tail = useMemo(() => {
    const process = hasAnswer || hasReasoning ? transcript.liveTail(hasReasoning, hasAnswer)
      : transcript.rows.slice(transcript.tailStart);
    const rows: DisplayRow[] = topLevel(process);
    if (hasAnswer) rows.push({ id: "__live-stream__", kind: "stream" });
    if (hasError) rows.push({ id: "__run-error__", kind: "run-error" });
    return rows;
  }, [transcript, hasAnswer, hasReasoning, hasError]);
  const located = useRef<typeof location>(undefined);
  useLayoutEffect(() => {
    if (!location?.row || located.current === location) return;
    for (const row of transcript.rows) {
      if (row.kind === "turn-control" && !row.open && row.members.includes(location.row))
        setExpandedRow(row.id, true);
    }
  }, [location, transcript.rows, setExpandedRow]);
  const active = projection.state.phase !== "idle" || projection.interactions.length > 0;
  const activeCalls = active ? transcript.activeCalls : noActiveCalls;
  const rememberFocusedProcess = () => {
    const retained = transcript.rows.filter(row => (row.kind === "turn-control" || row.kind === "step-control") && row.open
      && focusedRow !== null && row.members.includes(focusedRow));
    if (!retained.length) return;
    setExpanded(current => {
      if (retained.every(row => current.has(row.id))) return current;
      const next = new Map(current);
      retained.forEach(row => { if (!next.has(row.id)) next.set(row.id, true); });
      return next;
    });
  };
  const historyLayout = useMemo(() => rowLayout(history, measurements, viewport.width), [history, measurements, viewport.width]);
  const tailLayout = useMemo(() => rowLayout(tail, tailMeasurements, viewport.width), [tail, tailMeasurements, viewport.width]);
  const layout = useMemo(() => joinedLayout(historyLayout, tailLayout), [historyLayout, tailLayout]);
  const layoutRef = useRef(layout);
  useLayoutEffect(() => { layoutRef.current = layout; }, [layout]);
  const origin = useRef(38);
  const range = layout.range(Math.min(viewport.top - origin.current,
    Math.max(0, layout.total - viewport.height)), viewport.height);

  const updateViewport = useCallback(() => {
    const element = scrollRef.current;
    if (!element || !rowContainer.current) return;
    origin.current = rowContainer.current.getBoundingClientRect().top -
      element.getBoundingClientRect().top + element.scrollTop;
    const next = { top: element.scrollTop, height: element.clientHeight, width: rowContainer.current.clientWidth };
    setViewport((current) => current.top === next.top && current.height === next.height && current.width === next.width
      ? current : next);
  }, [scrollRef]);

  const tailIds = useMemo(() => new Set(tail.map(row => row.id)), [tail]);
  const measure = useCallback(() => {
    const width = rowContainer.current?.clientWidth || 0;
    if (!width) return;
    const values = Array.from(nodes.current, ([id, element]) => [id, element.getBoundingClientRect().height] as const);
    const update = (current: ReadonlyMap<string, RowMeasurement>, isTail: boolean) => {
      let next: Map<string, RowMeasurement> | undefined;
      for (const [id, height] of values) {
        if (tailIds.has(id) !== isTail) continue;
        const previous = current.get(id);
        if (height > 0 && (!previous || Math.abs(previous.height - height) >= 0.5 || previous.width !== width)) {
          next ||= new Map(current);
          next.set(id, { height, width });
        }
      }
      // Never accumulate a session's worth of old process headers in the
      // small map that is copied when the current answer grows.
      if (isTail) for (const id of current.keys()) {
        if (!tailIds.has(id)) (next ??= new Map(current)).delete(id);
      }
      return next || current;
    };
    setMeasurements(current => update(current, false));
    setTailMeasurements(current => update(current, true));
  }, [tailIds]);

  // Only the mounted window is observed. Tool disclosure, Markdown images and streaming
  // all change height after rendering; keeping the anchor by event ID avoids jumps.
  useLayoutEffect(() => {
    measure();
    const observer = new ResizeObserver(measure);
    for (const element of nodes.current.values()) observer.observe(element);
    return () => observer.disconnect();
  }, [range.start, range.end, history, tail, measure]);

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    updateViewport();
    if (location?.row && located.current !== location && layout.has(location.row)) {
      located.current = location;
      follow.current = false;
      setFollowing(false);
      anchor.current = { id: location.row, offset: -12 };
    }
    const restored = layout.restore(anchor.current);
    const top = follow.current ? element.scrollHeight - element.clientHeight
      : restored === null ? element.scrollTop : restored + origin.current;
    if (Math.abs(element.scrollTop - Math.max(0, top)) >= 0.5) {
      element.scrollTop = Math.max(0, top);
      ignoredScrollTop.current = element.scrollTop;
    }
    if (follow.current || restored === null) anchor.current = layout.capture(element.scrollTop - origin.current);
    updateViewport();
  }, [location, layout, projection.lastRunError, viewport.height, scrollRef, updateViewport]);

  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const onScroll = () => {
      if (ignoredScrollTop.current !== null && Math.abs(element.scrollTop - ignoredScrollTop.current) < 1) {
        ignoredScrollTop.current = null;
        updateViewport();
        return;
      }
      ignoredScrollTop.current = null;
      follow.current = element.scrollHeight - element.clientHeight - element.scrollTop <= 64;
      setFollowing(follow.current);
      anchor.current = layoutRef.current.capture(element.scrollTop - origin.current);
      updateViewport();
    };
    const onResize = () => updateViewport();
    const observer = new ResizeObserver(onResize);
    observer.observe(element);
    if (inner.current) observer.observe(inner.current);
    element.addEventListener("scroll", onScroll, { passive: true });
    updateViewport();
    return () => { observer.disconnect(); element.removeEventListener("scroll", onScroll); };
  }, [scrollRef, updateViewport]);

  const jumpToLatest = () => {
    const element = scrollRef.current;
    if (!element) return;
    follow.current = true;
    setFollowing(true);
    element.scrollTop = element.scrollHeight;
    ignoredScrollTop.current = element.scrollTop;
    updateViewport();
  };

  const holdCompactPosition = () => {
    const element = scrollRef.current;
    if (!element) return;
    // A disclosure can grow the timeline between pointer-down and click.
    // Keep the user's anchor instead of moving the target to follow the tail.
    follow.current = false;
    setFollowing(element.scrollHeight - element.clientHeight - element.scrollTop <= 64);
    ignoredScrollTop.current = null;
    anchor.current = layoutRef.current.capture(element.scrollTop - origin.current);
  };
  const renderRow = (row: DisplayRow): ReactNode => <>
        {row.kind === "turn-control" && <button type="button" aria-label={view === "compact" ? `${row.label} · ${row.caption}` : row.label} className="turn-process-toggle" aria-expanded={row.open}
          onClick={() => {
            if (!row.open) setExpandedRow(row.id, true);
            else setExpanded(current => {
              const next = new Map(current);
              row.members.forEach(id => next.delete(id));
              next.set(row.id, false);
              return next;
            });
          }}><span>{row.caption}</span><Icon name="chevron" /></button>}
        {row.kind === "step-control" && <ProcessGroup row={projection.state.phase === "idle" ? {...row, closed: true} : row} results={projection.timeline.results}
          activeCalls={activeCalls} mode={view} frame={!row.closed && hasReasoning && view === "standard" ? frame : undefined}
          onToggle={() => setExpandedRow(row.id, !row.open)}>
          {row.content.map(child => <div className="process-row" key={child.id} data-row-id={child.id}>{renderRow(child)}</div>)}
        </ProcessGroup>}
        {row.kind === "message" && <Message event={row.event} reasoningOpen={expanded.has(row.id)}
          frame={row === liveReasoningRow ? frame : undefined}
          hideReasoning={transcript.hiddenReasoning.has(row.id)} compact={view === "compact"} showActions={transcript.finalAssistantIds.has(row.id)}
          onReasoningToggle={open => setExpandedRow(row.id, open)} />}
        {row.kind === "queued" && <QueuedMessage event={row.event} state={row.state} disabled={restoreDisabled}
          onRestore={onRestore && !draftDisabledReason(projection, row.event) ? onRestore : undefined}>
          {onResend && <ResendAction source={resendSource(projection, row.event)} disabled={resendDisabled}
            submit={() => onResend(row.event)} review={onReview} />}
        </QueuedMessage>}
        {row.kind === "job" && <div className="context-snapshot">
          {t("后台作业")} · {String(row.event.data["job-id"])} · {row.event.type === "job/started"
            ? t("已启动，等待结果") : String(row.event.data.status || t("未确认"))}
        </div>}
        {row.kind === "context" && row.event.type === "context/prune" &&
          <PrunedResults event={row.event} projection={projection} onHistory={onHistory} />}
        {row.kind === "context" && row.event.type === "context/changes" &&
          <InstructionChanges data={row.event.data} open={choices.get(row.id) ?? false} onToggle={open => setExpandedRow(row.id, open)} />}
        {row.kind === "context" && row.event.type === "context/snapshot" && <details className="context-snapshot" open={choices.get(row.id) ?? false}
          onToggle={event => setExpandedRow(row.id, event.currentTarget.open)}>
          <summary>{t("本轮指令")}</summary>
          <p>{t("此轮开始时提供给模型的指令；后续变化以新的记录为准。")}</p>
          {row.event.data["changes-version"] !== 1 && <p>{t("此历史记录缺少逐步来源和工具变更。")}</p>}
          {(choices.get(row.id) ?? false) && <pre>{String(row.event.data.content).slice(0, 100_000)}</pre>}
          {String(row.event.data.content).length > 100_000 && <p>{t("指令较长，此处显示前 100000 个字符。")}</p>}
        </details>}
        {row.kind === "continuation" && <div className="continuation-receipt" role="status">{t("已请求继续生成")}</div>}
        {row.kind === "tools" && <ToolRows batch={row.batch} results={projection.timeline.results}
          active={projection.timeline.activeToolRow !== null && projection.timeline.rows[projection.timeline.activeToolRow]?.id === row.id
            && (projection.state.phase !== "idle" || projection.interactions.length > 0)}
          expanded={expanded} onToolToggle={setExpandedRow} pluginSlots={pluginSlots}
          />}
        {row.kind === "decision" && <div className={`decision-row ${row.event.data.decision === "allow" ? "allowed" : "denied"}`}>
          <Icon name="shield" /><span>{String(row.event.data.tool || t("工具"))} {row.event.data.decision === "allow" ? t("已获批准") : t("被拒绝")}</span>
        </div>}
        {row.kind === "error" && <div className="inline-error">{String(row.event.data.message || t("运行失败"))}</div>}
        {row.kind === "outcome" && <div className={`run-outcome ${row.event.data.status}`}>
          {outcomeText(runOutcome(row.event.data)!)}
          {onBranch && row.event.data.status === "completed" && row.event.seq > 0 && row.event.id &&
            <details className="turn-branch">
              <summary>{t("轮次操作")}</summary>
              <button type="button" className="button ghost" disabled={branchDisabled}
                onClick={() => onBranch(row.event)}><Icon name="branch" />{t("从这里分支")}</button>
            </details>}
          {row.event.data.status === "uncertain" && <InterruptionCard projection={projection} terminal={row.event} />}
          {continueRunId && continueRunId === runOutcome(row.event.data)?.["run-id"] &&
            <button type="button" className="button ghost" aria-label={t("继续生成")} disabled={continueDisabled} title={t("继续原请求，保留当前草稿。")}
              onClick={() => onContinue?.(continueRunId)}>{t("继续生成")}</button>}
        </div>}
        {row.kind === "outcome" && row.event.data.reason === "provider-error" && onModelSettings &&
          continueRunId && continueRunId === runOutcome(row.event.data)?.["run-id"] &&
          <div className="run-recovery">
            <p>{t("检查模型配置和网络连接后，可继续生成，无需重发消息。")}</p>
            <button type="button" className="button ghost" aria-haspopup="dialog" onClick={onModelSettings}>{t("检查模型设置")}</button>
          </div>}
        {row.kind === "run-error" && <div className="inline-error">{projection.lastRunError}</div>}
        {row.kind === "stream" && <LiveAnswer frame={frame} />}
  </>;
  const mounted = history.slice(range.start, range.end);
  if (range.end > history.length) mounted.push(...tail.slice(Math.max(0, range.start - history.length), range.end - history.length));
  return <div className="timeline-inner virtualized-timeline" ref={inner} data-total-rows={layout.count} data-transcript-view={view}
    onPointerDownCapture={event => {
      if ((event.target as HTMLElement).closest("button, summary")) holdCompactPosition();
    }}
    onFocusCapture={event => {
      holdCompactPosition();
      rememberFocusedProcess();
      const target = event.target as HTMLElement;
      const row = target.closest<HTMLElement>("[data-row-id]")?.dataset.rowId || null;
      setFocusedRow(row);
      // Preserve the layout already holding focus; focusing a historical group
      // header must never replace that header with individual tool controls.
      setFocusedUngroupedRow(target.closest('.tool-batch[data-ungrouped="true"]') && !target.closest('.process-group') ? row : null);
    }}
    onBlurCapture={event => {
      if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
        rememberFocusedProcess(); setFocusedRow(null); setFocusedUngroupedRow(null);
      }
    }}
    data-window-start={range.start} data-window-end={range.end} data-scroll-top={Math.round(viewport.top)}>
    {projection.history?.more && onHistory && <button type="button" className="history-before"
      onClick={async event => {
        const button = event.currentTarget;
        button.disabled = true;
        follow.current = false;
        try { await onHistory(); } finally { button.disabled = false; }
      }}>{t("加载更早的记录")}</button>}
    {!layout.count && projection.state.phase === "idle" &&
      <div className="empty-conversation">{t("描述任务，开始这段会话。")}</div>}
    <div ref={rowContainer} className="timeline-rows">
      <div className="timeline-spacer" aria-hidden="true" style={{ height: layout.offset(range.start) }} />
      {mounted.map((row) => <div className="timeline-row" key={row.id}
        data-located={location?.row === row.id || undefined} data-row-id={row.id} ref={(element) => {
          if (element) nodes.current.set(row.id, element); else nodes.current.delete(row.id);
        }}>
        {renderRow(row)}
      </div>)}
      <div className="timeline-spacer" aria-hidden="true" style={{ height: layout.total - layout.offset(range.end) }} />
    </div>
    {!following && <div className="timeline-jump"><button type="button" onClick={jumpToLatest}>{t("回到最新")}</button></div>}
  </div>;
});
