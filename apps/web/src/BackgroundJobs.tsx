import type { PluginRpc } from "./PluginPanel";
import { useEffect, useMemo, useState } from "react";
import { uiText as t } from "./i18n";
import { boundaryEvents } from "./history";
import type { Projection } from "./projection";

type Row = { id: string; description?: string; call?: string; status: string };
const terminal = new Set(["completed", "failed", "cancelled"]);
const label = (value: unknown) => typeof value === "string" ? value.trim().replace(/\s+/g, " ").slice(0, 160) : "";

export function backgroundJobs(session: string, { events, jobSnapshot, history }: Pick<Projection, "events" | "jobSnapshot" | "history">, connected: boolean) {
  const rows = new Map<string, Row>();
  const descriptions = new Map<string, { seq: number; text: string }[]>();
  const starts = new Map<string, number>();
  function merge(data: Record<string, unknown>, state: string) {
    const id = data["job-id"];
    if (typeof id !== "string" || !id) return;
    const previous = rows.get(id);
    const description = label(data.description);
    rows.set(id, { id, description: (description !== label(data.command) && description) || previous?.description,
      call: label(data["source-call-id"]) || previous?.call,
      status: previous && terminal.has(previous.status) ? previous.status : state });
  }
  for (const { type, data, seq } of [...boundaryEvents(history), ...events]) {
    if (type === "session/clear" || type === "session/fork") { rows.clear(); descriptions.clear(); starts.clear(); continue; }
    const owner = data["session-id"] ?? data.session_id;
    if (owner != null && owner !== session) continue;
    if (type === "tool/call" && data.name === "bash") {
      const args = data.arguments as Record<string, unknown> | undefined;
      const description = label(args?.description);
      const id = label(data["call-id"]);
      if (id && args?.run_in_background !== false) {
        const calls = descriptions.get(id) ?? [];
        calls.push({ seq, text: description !== label(args?.command) ? description : "" });
        descriptions.set(id, calls);
      }
    }
    if (type === "job/started" && typeof data["job-id"] === "string" && !starts.has(data["job-id"]))
      starts.set(data["job-id"], seq);
    if (type === "job/started") merge(data, connected && seq > (jobSnapshot?.through ?? 0) ? "running" : "unknown");
    if (type === "job/completed" && terminal.has(String(data.status))) merge(data, String(data.status));
  }
  for (const data of jobSnapshot?.jobs ?? []) {
    const status = String(data.status);
    merge(data, connected || terminal.has(status) ? status : "unknown");
  }
  return [...rows.values()].reverse().map(row => {
    const start = starts.get(row.id);
    const candidates = (descriptions.get(row.call ?? "") ?? []).filter(call => start != null && call.seq <= start);
    const linked = candidates.length === 1 && candidates[0].text;
    return { ...row, description: row.description || linked || row.id.slice(0, 8) };
  });
}

type Managed = { manager_id?: string; jobs: { "job-id": string; status: string }[] };
type Tail = { output: string; offset: number; "next-offset": number; "available-offset"?: number; "discarded-chars": number; truncated: boolean };

function JobActions({ job, manager, readOnly, rpc }: {
  job: Row; manager?: string; readOnly: boolean; rpc: PluginRpc;
}) {
  const [tail, setTail] = useState<Tail>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [requested, setRequested] = useState(false);
  const act = async (stop: boolean) => {
    if (!manager || busy) return;
    if (stop && (readOnly || !window.confirm(t("停止作业 {0} 及其子进程？", job.id)))) return;
    setBusy(true); setNotice("");
    const target = { job_id: job.id, manager_id: manager };
    try {
      if (stop) {
        await rpc("job.stop", { ...target, confirmed: true });
        setRequested(true);
      } else {
        const page = await rpc("job.output", { ...target, offset: tail?.["next-offset"] }) as Tail;
        const combined = (page["discarded-chars"] ? "" : tail?.output || "") + page.output;
        const output = combined.slice(-16384);
        const discarded = tail ? page["discarded-chars"] : page["available-offset"] ?? page["discarded-chars"];
        setTail({ ...page, output, "discarded-chars": discarded, offset: page["next-offset"] - output.length });
      }
    } catch { setNotice(t("操作未确认，请重新核对会话状态。")); }
    finally { setBusy(false); }
  };
  return <dd className="job-actions">
    <button className="button ghost" disabled={!manager || busy}
      onClick={() => tail ? setTail(undefined) : void act(false)}>{tail ? t("收起输出") : t("查看输出")}</button>
    {tail && <button className="button ghost" disabled={busy} onClick={() => void act(false)}>
      {tail.truncated ? t("读取下一段") : t("刷新输出")}</button>}
    {["running", "queued"].includes(job.status) && <button className="button ghost"
      disabled={!manager || busy || readOnly || requested} onClick={() => void act(true)}>
      {requested ? t("已请求停止") : t("停止作业")}</button>}
    {!manager && <small>{t("无当前管理器记录")}</small>}
    {notice && <p role="alert">{notice}</p>}
    {tail && <div aria-live="polite">
      {tail.offset > 0 && <small>{t("前 {0} 个字符未显示", tail.offset)}</small>}
      {tail["discarded-chars"] > 0 && <p>{t("输出有缺口，已丢弃 {0} 个字符", tail["discarded-chars"])}</p>}
      <pre>{tail.output || t("暂无输出")}</pre>
    </div>}
  </dd>;
}

export function BackgroundJobs({ session, projection, connected, rpc, readOnly }: {
  session: string; projection: Projection; connected: boolean; rpc: PluginRpc; readOnly: boolean;
}) {
  const { events, jobSnapshot, history } = projection;
  const jobs = useMemo(() => backgroundJobs(session, { events, jobSnapshot, history }, connected), [session, events, jobSnapshot, history, connected]);
  const [managed, setManaged] = useState<Managed>();
  const [failed, setFailed] = useState(false);
  const [revision, retry] = useState(0);
  const ids = jobs.map(job => job.id).join(",");
  useEffect(() => {
    let current = true;
    setManaged(undefined); setFailed(false);
    if (connected && ids) void rpc("job.list").then(value => {
      if (current) setManaged(value as Managed);
    }).catch(() => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [session, connected, ids, revision, rpc, jobSnapshot]);
  const labels: Record<string, string> = { queued: t("排队中"), running: t("运行中"), cancelling: t("正在取消"),
    completed: t("已完成"), failed: t("失败"), cancelled: t("已取消") };
  return <section aria-label={t("后台作业")}><h3>{t("后台作业")} · {jobs.length}</h3>
    {!jobs.length && <p>{t("暂无后台作业")}</p>}
    {failed && <button className="button ghost" onClick={() => retry(n => n + 1)}>{t("读取作业失败，重试")}</button>}
    {jobs.length > 0 && <dl aria-live="polite">{jobs.map(job => {
      const live = connected && managed?.jobs.find(item => item["job-id"] === job.id);
      const manager = live ? managed?.manager_id : undefined;
      const status = live && !terminal.has(job.status) ? live.status : job.status;
      return <div className="job-row" key={job.id}>
        <dt title={job.id} style={{ overflowWrap: "anywhere" }}>{job.description}</dt>
        <dd>{labels[status] ?? t("未知")}</dd>
        <JobActions key={manager} job={{ ...job, status }} manager={manager} rpc={rpc} readOnly={readOnly} />
      </div>;
    })}</dl>}
  </section>;
}
