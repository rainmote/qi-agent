import { uiText as t } from "./i18n";
import { useState } from "react";
import { useComposerPopover } from "./ComposerControls";
import { MarkdownContent } from "./MarkdownContent";
import type { SubagentStatus } from "./types";
import type { PluginRpc } from "./PluginPanel";
import { Icon } from "./icons";

type Props = { jobs: SubagentStatus["jobs"]; rpc?: PluginRpc; readOnly?: boolean; refresh?: () => void };

function FollowUp({ job, rpc, readOnly, refresh }: Omit<Props, "jobs"> & { job: Props["jobs"][number] }) {
  const [message, setMessage] = useState("");
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState("");
  const [accepted, setAccepted] = useState("");
  const send = async () => {
    if (!rpc || readOnly !== false || !message.trim() || sending || accepted) return;
    setSending(true); setNotice("");
    const message_id = crypto.randomUUID();
    try {
      await rpc("subagent.followup", { to: job.id, message, message_id, run_id: job["run-id"] });
      setAccepted(message_id); setMessage("");
    } catch { setNotice(t("追问未确认，请核对消息 ID {0}", message_id)); }
    finally { setSending(false); refresh?.(); }
  };
  return <>
    {job["message-id"] && <p role="status">{t("已接纳 · {0}", job["message-id"])}</p>}
    {accepted && <p role="status">{t("已接纳 · {0}", accepted)}</p>}
    {notice && <p role="alert">{notice}</p>}
    {rpc && job.continuable && job["run-id"] && !accepted && <>
      <textarea rows={3} maxLength={8000} aria-label={t("追问子代理")} placeholder={t("追问子代理")}
        value={message} disabled={readOnly || sending} onChange={event => setMessage(event.target.value)} />
      <button className="button primary" disabled={readOnly || sending || !message.trim()}
        onClick={() => void send()}>{t("发送追问")}</button>
    </>}
  </>;
}

export function SubagentPanel({ jobs, ...controls }: Props) {
  if (!jobs.length) return null;
  const labels: Record<string, string> = { running: t("运行中"), completed: t("已完成 · 尚未验收"),
    failed: t("失败"), cancelled: t("已取消"), uncertain: t("结果未确认") };
  return <section className="subagent-panel" aria-label={t("子任务")}>
    {jobs.map(job => <details key={job.id} className="subagent-disclosure">
      <summary><Icon name="chevron" /><span>{job.label || job.id}</span><small>{labels[job.status] || job.status}</small></summary>
      <div className="subagent-result"><p>{job.provider} · {job.id}</p>
        <FollowUp key={job["run-id"]} job={job} {...controls} />
        {job.result != null ? <MarkdownContent content={typeof job.result === "string"
          ? job.result : JSON.stringify(job.result, null, 2)} /> : <p>{t("暂无已返回的结果")}</p>}
      </div>
    </details>)}
  </section>;
}

/** One header menu retains full job results while leaving the composer in place. */
export function SubagentMenu({ jobs, ...controls }: Props) {
  const [open, setOpen] = useState(false);
  const popover = useComposerPopover(open, () => setOpen(false), false, "below");
  return <div className="session-subagents" ref={popover.root} onKeyDown={popover.onKeyDown}>
    <button ref={popover.trigger} type="button" className="session-subagents-trigger" aria-haspopup="dialog" aria-expanded={open}
      onClick={() => setOpen(value => !value)}>{jobs.length}{" " + t("个子智能体")}<Icon name="chevron" /></button>
    {open && <div ref={popover.panel} className="composer-popover session-subagents-popover" role="dialog" aria-label={t("子智能体")}><SubagentPanel jobs={jobs} {...controls} /></div>}
  </div>;
}
