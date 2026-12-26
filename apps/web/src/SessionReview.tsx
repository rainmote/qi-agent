import { useEffect, useState } from "react";
import type { ReviewItem, ReviewPage } from "../../shared/session-review";
import { api } from "./api";
import type { HistoryPage } from "./history";
import { uiText as t } from "./i18n";
import type { SessionSnapshot } from "./types";

const labels = { approval: "在线 · 待审批", running: "正在执行", offline: "离线 · 未见终态",
  uncertain: "中断 · 待核对", failed: "运行失败", unknown: "旧记录 · 状态未知", user: "用户", assistant: "助手" };

export async function locateReview(item: ReviewItem, snapshot: SessionSnapshot, current: () => boolean) {
  const stale = () => new Error(t("记录已变化，请刷新后重试。"));
  const { sessionId, generation, origin, seq, eventId, runId } = item;
  if (snapshot.session_id !== sessionId || snapshot.history?.generation !== generation
    || snapshot.history?.origin?.id !== origin || (snapshot.history.checkout ?? null) !== (item.checkout ?? null)) throw stale();
  if (item.state === "approval" && snapshot.interactions.length && (!runId || snapshot.state["run-id"] === runId))
    return { row: "", snapshot };
  const pages = [snapshot.events];
  let history = snapshot.history;
  while (current() && history.more && history.before > seq) {
    const page: HistoryPage = await api.reviewHistory(item.workspaceId, sessionId, history.before, generation);
    if (page.session_id !== sessionId || page.history.generation !== generation || page.history.origin?.id !== origin || (page.history.checkout ?? null) !== (item.checkout ?? null)
      || !page.events.length || page.events.length > 200 || page.history.before + page.events.length !== history.before
      || page.events.some((event, i) => event.seq !== page.history.before + i)) throw stale();
    pages.push(page.events);
    history = page.history;
  }
  const events = pages.reverse().flat();
  const target = events.find(event => event.seq === seq && event.id === eventId);
  if (!current() || !target) throw stale();
  let row = eventId;
  if (item.state === "unknown") return { row: "", snapshot: { ...snapshot, events, history } };
  if (item.state === "approval" && !runId) throw stale();
  if (runId) {
    const terminal = events.slice().reverse().find(event => ["agent/run/end","agent.run/end"].includes(event.type)
      && (event.data["run-id"] ?? event.data.run_id) === runId);
    if (terminal) row = "outcome:" + runId;
    else if (item.state === "running") row = "";
    else throw stale();
  }
  return { row, snapshot: { ...snapshot, events, history: { ...history, head: snapshot.history.head } } };
}

export function SessionReview({ workspaceId, onOpen, busy }: {
  workspaceId: string; onOpen: (item: ReviewItem) => void; busy: boolean;
}) {
  const [mode,setMode] = useState<"pending" | "search" | null>(null);
  const [draft,setDraft] = useState("");
  const [request,setRequest] = useState<{ query?: string; offset: number }>({ offset: 0 });
  const [page,setPage] = useState<ReviewPage>();
  const [error,setError] = useState(false);
  function select(next: typeof mode) {
    setMode(next === mode ? null : next);
    setRequest({ offset: 0 });
  }
  useEffect(() => {
    setPage(undefined); setError(false);
    if (!mode || (mode === "search" && !request.query)) return;
    const controller = new AbortController();
    let timer: number;
    function failed() {
      if (!controller.signal.aborted) { setPage(undefined); setError(true); }
    }
    // Only explicit submits and page changes may scan bodies. An inexpensive
    // catalog check retires excerpts after remote changes or loss of access.
    async function validate(result: ReviewPage) {
      try {
        const sessions = await api.listSessions(workspaceId);
        if (controller.signal.aborted) return;
        const counts = new Map(sessions.map(session => [session.id, session.eventCount]));
        if (result.items.some(item => counts.get(item.sessionId) !== item.eventCount)) return failed();
        timer = window.setTimeout(() => void validate(result), 5000);
      } catch { failed(); }
    }
    async function load() {
      try {
        const result = await api.review(workspaceId, request, controller.signal);
        if (controller.signal.aborted) return;
        setPage(result); setError(false);
        if (request.query && result.items.length) timer = window.setTimeout(() => void validate(result), 5000);
      } catch { failed(); }
      if (!controller.signal.aborted && !request.query) timer = window.setTimeout(load, 5000);
    }
    void load();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [mode,request,workspaceId]);
  return <section className="session-review">
    <div>
      <button aria-pressed={mode === "pending"} onClick={() => select("pending")}>{t("待处理")}</button>
      <button aria-pressed={mode === "search"} onClick={() => select("search")}>{t("正文搜索")}</button>
    </div>
    {mode === "search" && <form onSubmit={event => { event.preventDefault(); if (draft.trim()) setRequest({ query: draft.trim(), offset: 0 }); }}>
      <input aria-label={t("搜索公开正文")} placeholder={t("用户或助手正文")} maxLength={128} value={draft}
        onChange={event => { setDraft(event.target.value); setRequest({offset:0}); }} />
      <button disabled={!draft.trim()}>{t("查找")}</button>
    </form>}
    {mode && (mode === "pending" || request.query) && <>
      {error ? <p role="alert">{t("记录已变化或无法读取，请刷新列表并检查权限。")}</p>
        : !page ? <p role="status">{t("正在读取…")}</p> : <>
          {page.disconnected && <p role="status">{t("无法连接 daemon，在线状态未知。")}</p>}
          {page.incomplete && <p role="status">{t("部分会话历史无法核实，已从结果中排除。")}</p>}
          {!page.incomplete && !page.items.length && <p role="status">{request.query ? t("没有匹配的正文") : t("暂无待处理事项")}</p>}
          {page.items.map(item => <button className="review-result" key={JSON.stringify([item.sessionId,item.seq])}
            disabled={busy || item.workspaceId !== workspaceId} onClick={() => onOpen(item)}>
            <strong>{item.name}</strong><span>{t(labels[item.state])} · #{item.seq}</span>
            {item.excerpt && <span>{item.excerpt}</span>}
          </button>)}
        </>}
      <div>
        {request.offset > 0 && <button onClick={() => setRequest({...request, offset:request.offset - 20})}>{t("上一页")}</button>}
        <button onClick={() => setRequest({...request})}>{t("刷新列表")}</button>
        {page?.next != null && <button onClick={() => setRequest({...request, offset:page.next!})}>{t("下一页")}</button>}
      </div>
    </>}
  </section>;
}
