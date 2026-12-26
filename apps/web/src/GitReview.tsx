import { useEffect, useState } from "react";
import type { ReviewHistory, ReviewPage } from "../../web-host/git-review";
import { uiText as t } from "./i18n";

export type ReviewRequest = (workspace: string, session: string, query: Record<string, string>,
  signal: AbortSignal) => Promise<ReviewHistory | ReviewPage>;
interface Scope { workspace: string; session: string; read: ReviewRequest }

export function reviewKey(workspace: string, base: string, head: string) {
  return `qi-agent.git-review.v1:${workspace}:${base}:${head}`;
}

function useReview({ workspace, session, read }: Scope, query: Record<string, string>) {
  const params = JSON.stringify(query);
  const [value, setValue] = useState<ReviewHistory | ReviewPage>();
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    void read(workspace, session, JSON.parse(params), controller.signal).then(response => {
      if (!controller.signal.aborted) setValue(response);
    }).catch(reason => { if (!controller.signal.aborted) setError(String(reason)); });
    return () => controller.abort();
  }, [workspace, session, read, params]);
  return { value, feedback: error ? <p role="alert" className="workspace-error">{error}</p>
    : !value ? <p role="status">{t("正在读取…")}</p> : null };
}

function Patch({ scope, query }: { scope: Scope; query: Record<string, string> }) {
  const { value, feedback } = useReview(scope, query);
  const detail = value && "detail" in value && value.detail;
  if (!detail) return feedback;
  return <>
    {detail.binary && <p>{t("二进制文件")}</p>}
    {detail.truncated && <p role="status">{t("超过大小限制，差异已截断")}</p>}
    {detail.diff ? <pre tabIndex={0}>{detail.diff}</pre> : !detail.binary && !detail.truncated && <p>{t("文本内容相同")}</p>}
  </>;
}

function Files({ scope, query, reviewed, toggle, navigate }: {
  scope: Scope; query: Record<string, string>; reviewed: Set<number>; toggle: (index: number) => void;
  navigate: (page: number) => void;
}) {
  const { value, feedback } = useReview(scope, query);
  const [selected, setSelected] = useState<number>();
  if (!value || !("files" in value)) return feedback;
  return <>
    <p role="status">{t("已审阅 {0} / {1}", reviewed.size, value.total)}</p>
    {value.omitted > 0 && <p className="workspace-muted">{t("已略过 {0} 项受限路径或特殊文件", value.omitted)}</p>}
    {value.pages > 1 && <div className="git-pages">
      <button disabled={!value.page} onClick={() => navigate(value.page - 1)}>{t("上一页")}</button>
      <span>{value.page + 1} / {value.pages}</span>
      <button disabled={value.page + 1 >= value.pages} onClick={() => navigate(value.page + 1)}>{t("下一页")}</button>
    </div>}
    {value.files.map(({ path, status, from, index }) => <div className="workspace-diff" key={index}>
      <button className="git-file" aria-expanded={selected === index}
        onClick={() => setSelected(selected === index ? undefined : index)}>
        <code>{status}</code> {from && <>{from} → </>}{path}
      </button>
      {selected === index && <Patch scope={scope} query={{ ...query, file: String(index) }} />}
      <label><input type="checkbox" checked={reviewed.has(index)} aria-label={t("已审阅 {0}", path)}
        onChange={() => toggle(index)} />{t("已审阅")}</label>
    </div>)}
  </>;
}

function Comparison({ scope, base, head }: { scope: Scope; base: string; head: string }) {
  const key = reviewKey(scope.workspace, base, head);
  const [page, setPage] = useState(0);
  const [volatile, setVolatile] = useState(false);
  const [reviewed, setReviewed] = useState(() => {
    try {
      const stored = JSON.parse(localStorage.getItem(key) || "[]");
      if (Array.isArray(stored)) return new Set<number>(stored.filter(n => Number.isSafeInteger(n) && n >= 0));
    } catch { /* Storage is optional. */ }
    return new Set<number>();
  });
  function toggle(index: number) {
    const next = new Set(reviewed);
    if (next.has(index)) next.delete(index); else next.add(index);
    setReviewed(next);
    try { localStorage.setItem(key, JSON.stringify([...next])); }
    catch { setVolatile(true); }
  }
  return <>
    {volatile && <p role="alert">{t("无法保存审阅进度")}</p>}
    <Files key={page} scope={scope} query={{ base, head, page: String(page) }}
      reviewed={reviewed} toggle={toggle} navigate={setPage} />
  </>;
}

function SelectPair({ scope, commits }: { scope: Scope; commits: ReviewHistory["commits"] }) {
  const [base, setBase] = useState(commits[1]?.id ?? ""), [head, setHead] = useState(commits[0]?.id ?? "");
  function picker(label: string, value: string, set: (id: string) => void) {
    return <label>{label}
      <select aria-label={label} value={commits.some(c => c.id === value) ? value : ""} onChange={e => set(e.target.value)}>
        {commits.map(c => <option key={c.id} value={c.id}>{c.id.slice(0, 10)} · {c.subject}</option>)}
        <option value="">{t("输入完整提交 ID")}</option>
      </select>
      <input aria-label={label + " ID"} value={value} maxLength={64} spellCheck={false}
        placeholder={t("输入完整提交 ID")} onChange={e => set(e.target.value.trim().toLowerCase())} />
    </label>;
  }
  const valid = [base, head].every(id => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(id)) && base.length === head.length;
  return <>
    {picker(t("基准提交"), base, setBase)}
    {picker(t("目标提交"), head, setHead)}
    {valid && base !== head ? <Comparison key={reviewKey(scope.workspace, base, head)} scope={scope} base={base} head={head} />
      : <p>{t("请选择两个不同的提交")}</p>}
  </>;
}

export function GitReview(scope: Scope) {
  const { value, feedback } = useReview(scope, {});
  return <section className="git-review" aria-label={t("提交对比")}>
    {feedback}
    {value && "commits" in value && <SelectPair scope={scope} commits={value.commits} />}
  </section>;
}
