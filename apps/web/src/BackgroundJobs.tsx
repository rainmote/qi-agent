import { useMemo } from "react";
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

export function BackgroundJobs({ session, projection, connected }: {
  session: string; projection: Projection; connected: boolean;
}) {
  const { events, jobSnapshot, history } = projection;
  const jobs = useMemo(() => backgroundJobs(session, { events, jobSnapshot, history }, connected), [session, events, jobSnapshot, history, connected]);
  const labels: Record<string, string> = { queued: t("排队中"), running: t("运行中"), cancelling: t("正在取消"),
    completed: t("已完成"), failed: t("失败"), cancelled: t("已取消") };
  return <section aria-label={t("后台作业")}><h3>{t("后台作业")} · {jobs.length}</h3>
    {jobs.length > 0 && <dl aria-live="polite">{jobs.map(job => <div key={job.id}>
      <dt title={job.id} style={{ overflowWrap: "anywhere" }}>{job.description}</dt>
      <dd style={{ flexShrink: 0 }}>{labels[job.status] ?? t("未知")}</dd>
    </div>)}</dl>}
  </section>;
}
