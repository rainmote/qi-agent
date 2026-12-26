import { useId, useLayoutEffect, useRef, useState } from "react";
import type { Discussion } from "../../web-host/github-review";
import type { ReviewRequest } from "./GitReview";
import { uiText as t } from "./i18n";

const SNAPSHOT_MS = 15_000;
const READ_MS = 12_000;
const LOCAL_LEASE_MS = 5_000;
const RENEW_MS = 3_000;
const CONFIRM_MS = 1_500;

type Comments = Discussion["comments"];

// Unified hunks carry independent coordinates. Headers and "no newline" markers
// consume neither side. Never guess a location from text or a nearby line.
export function locations(diff: string, comments: Comments) {
  const anchors = new Map<string, number>();
  let left = 0, right = 0;
  diff.split("\n").forEach((line, index) => {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) { left = Number(hunk[1]); right = Number(hunk[2]); return; }
    if (!left && !right) return;
    if (line.startsWith("-") || line.startsWith(" ")) anchors.set("LEFT:" + left++, index);
    if (line.startsWith("+") || line.startsWith(" ")) anchors.set("RIGHT:" + right++, index);
  });
  const rows = new Map<number, Comments>();
  for (const comment of comments) {
    const index = anchors.get(comment.side + ":" + comment.line);
    if (comment.stale || index === undefined) continue;
    const row = rows.get(index) ?? [];
    row.push(comment);
    rows.set(index, row);
  }
  return rows;
}

export function AnnotatedPatch({ diff, comments }: { diff: string; comments: Comments }) {
  if (!comments.length) return <pre tabIndex={0}>{diff}</pre>;
  const rows = locations(diff, comments);
  const lines = diff.split("\n");
  const parts = [];
  let start = 0;
  for (const index of [...rows.keys()].sort((a, b) => a - b)) {
    parts.push(<pre tabIndex={0} key={index}>{lines.slice(start, index + 1).join("\n")}</pre>);
    rows.get(index)!.forEach((comment, i) => parts.push(<div className="git-inline" key={index + "-" + i}>
      <b>{comment.side} L{comment.line}</b> {comment.body}</div>));
    start = index + 1;
  }
  if (start < lines.length) parts.push(<pre tabIndex={0} key="tail">{lines.slice(start).join("\n")}</pre>);
  if ([...rows.values()].flat().length < comments.length) parts.push(<p key="gap">{t("部分评论无法定位到当前补丁")}</p>);
  return <>{parts}</>;
}

export function GitHubDiscussion({ workspace, session, read, value, change }: {
  workspace: string; session: string; read: ReviewRequest; value?: Discussion; change: (value?: Discussion) => void;
}) {
  const [repository, setRepository] = useState(""), [pr, setPr] = useState("");
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const reviewHint = useId();
  const [recheck, setRecheck] = useState(false);
  const active = useRef<AbortController | null>(null);
  function clear() {
    active.current?.abort();
    active.current = null;
    setBusy(false); setError(""); change();
  }
  useLayoutEffect(() => {
    const hide = () => { if (document.hidden) clear(); };
    document.addEventListener("visibilitychange", hide);
    window.addEventListener("pagehide", clear);
    window.addEventListener("offline", clear);
    return () => {
      active.current?.abort();
      document.removeEventListener("visibilitychange", hide);
      window.removeEventListener("pagehide", clear);
      window.removeEventListener("offline", clear);
    };
  }, [workspace, session]);
  useLayoutEffect(() => {
    if (!value) return;
    const current = active.current;
    return () => current?.abort();
  }, [value]);

  async function load() {
    clear();
    if (document.hidden) return;
    const controller = active.current = new AbortController();
    const { signal } = controller;
    const invalid = () => t("讨论授权已失效，请重新核对。");
    const fail = (reason = invalid()) => {
      if (signal.aborted) return;
      clear();
      setError(reason);
    };
    // Both clocks must agree that a response is fresh, including after sleep
    // or a wall-clock adjustment. No local check extends the manual snapshot.
    const age = () => {
      const wall = Date.now(), start = performance.now();
      return () => Math.max(Date.now() - wall, performance.now() - start);
    };
    const snapshotAge = age();
    const snapshotTimer = window.setTimeout(() => fail(), SNAPSHOT_MS);
    let expiry = window.setTimeout(() => fail(), READ_MS);
    let renew: number, timeout: number;
    signal.addEventListener("abort", () => {
      clearTimeout(snapshotTimer); clearTimeout(expiry); clearTimeout(renew); clearTimeout(timeout);
    }, { once: true });

    // A local confirmation has a short response deadline. The previous lease
    // expires independently, even while its renewal is in flight.
    let stream: EventSource | undefined, generation = "";
    let leaseAge: (() => number) | undefined;
    const stale = () => signal.aborted || active.current !== controller || document.hidden ||
      (stream && stream.readyState !== EventSource.OPEN) || snapshotAge() >= SNAPSHOT_MS ||
      (leaseAge && leaseAge() >= LOCAL_LEASE_MS);
    async function verify(discussion: Discussion, initial: boolean) {
      if (stale() || !generation || !discussion.authorization) return fail();
      const probeAge = age();
      timeout = window.setTimeout(() => fail(), CONFIRM_MS);
      try {
        const result = await read(workspace, session, { repository, authorization: discussion.authorization, watch: generation }, signal);
        if (stale() || probeAge() >= CONFIRM_MS || !("authorized" in result && result.authorized)
            || result.authorization !== discussion.authorization) return fail();
        if (initial) {
          const nonce = result.nonce;
          if (!nonce) return fail();
          // The HTTP confirmation is only a prerequisite. The single-use
          // display permission and revocation travel on the same stream.
          stream!.addEventListener("display", event => {
            try {
              const permit = JSON.parse((event as MessageEvent).data);
              if (stale() || probeAge() >= CONFIRM_MS || permit.nonce !== nonce ||
                permit.id !== generation || permit.authorization !== discussion.authorization) return fail();
              accept();
              setBusy(false);
              change(discussion);
            } catch { fail(); }
          }, { once: true });
          const ack = await fetch(`/api/workspaces/${encodeURIComponent(workspace)}/git-review-display`, {
            method: "POST", signal, headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ session, repository, watch: generation, authorization: discussion.authorization, nonce }),
          });
          if (!ack.ok) fail();
        } else accept();
      } catch { fail(); }
      function accept() {
        clearTimeout(timeout);
        clearTimeout(expiry);
        leaseAge = probeAge;
        expiry = window.setTimeout(() => fail(), LOCAL_LEASE_MS - probeAge());
        renew = window.setTimeout(() => void verify(discussion, false), RENEW_MS - probeAge());
      }
    }
    setBusy(true);
    try {
      const response = await read(workspace, session, { repository, pr, ...(recheck ? { recheck: "1" } : {}) }, signal);
      if (stale() || snapshotAge() >= READ_MS) return fail();
      clearTimeout(expiry);
      const discussion = "discussion" in response && response.discussion;
      if (!discussion || discussion.repository !== repository || String(discussion.number) !== pr)
        throw new Error(t("仓库或 PR 不匹配"));
      // Arm the independent revocation channel before asking for the final
      // confirmation. A late HTTP response cannot reopen a retired generation.
      const params = new URLSearchParams({ session, repository, authorization: discussion.authorization });
      if (recheck) {
        if (!discussion.ticket) return fail();
        params.set("ticket", discussion.ticket);
      }
      stream = new EventSource(`/api/workspaces/${encodeURIComponent(workspace)}/git-review-events?${params}`);
      signal.addEventListener("abort", () => stream?.close(), { once: true });
      stream.addEventListener("error", () => fail());
      stream.addEventListener("revoked", () => fail());
      stream.addEventListener("grant", event => {
        try {
          const grant = JSON.parse((event as MessageEvent).data);
          if (stale() || generation || grant.authorization !== discussion.authorization ||
              !grant.id || typeof grant.id !== "string") return fail();
          generation = grant.id;
          void verify(discussion, true);
        } catch { fail(); }
      });
    } catch (reason) { fail(String(reason)); }
  }
  return <section className="git-discussion" aria-label={t("GitHub 只读讨论")}>
    <strong>{t("GitHub 只读讨论")}</strong>
    <label>{t("GitHub 仓库")}<input placeholder="owner/repo" value={repository} maxLength={140}
      onChange={e => { clear(); setRepository(e.target.value.trim()); }} /></label>
    <label>{t("PR 编号")}<input inputMode="numeric" value={pr} maxLength={9}
      onChange={e => { clear(); setPr(e.target.value.trim()); }} /></label>
    <label><input type="checkbox" aria-describedby={reviewHint} checked={recheck} onChange={e => { clear(); setRecheck(e.target.checked); }} />
      {t("展示前再向 GitHub 只读核对一次权限和提交")}</label>
    <p id={reviewHint}>
      {t("保持勾选时，本面板每次手动读取都会多读一次 PR 元数据。不会在后台轮询 GitHub。")}{" "}
      {t("快照从点击读取起 15 秒后过期。即使加验，若 GitHub 静默撤权或撤权通知仍在传输，旧内容也可能短暂显示。")}
    </p>
    <button aria-describedby={reviewHint} disabled={busy || !repository || !/^[1-9]\d{0,8}$/.test(pr)} onClick={load}>{t("读取 PR 讨论")}</button>
    {(busy || value) && <button onClick={clear}>{busy ? t("取消") : t("清除讨论")}</button>}
    {busy && <p role="status">{t("正在读取…")}</p>}
    {error && <p role="alert">{error}</p>}
    {value && <>
      <p><strong>{value.title}</strong> · {value.repository} #{value.number}</p>
      <code>{value.base} → {value.head}</code>
      <p>{t("从点击读取起，快照最多显示 15 秒。再次手动读取可核对 GitHub 权限。")}</p>
      {value.unavailable ? <p role="status">{t("本地提交对象不可用，未拉取远端。")}</p>
        : !value.comments.length ? <p>{t("没有可显示的行评论")}</p>
        : <div className="git-comments">{value.comments.map((c, i) => <p key={i}><b>{c.stale ? t("已过期") : c.side + " L" + c.line}</b> · {c.path}<br />{c.body}</p>)}</div>}
    </>}
  </section>;
}
