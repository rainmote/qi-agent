import { uiText as t } from "./i18n";

const categories = new Map(Object.entries({
  base: "基础指令", custom: "自定义指令", append: "追加指令", project: "项目上下文",
  skills: "技能", tools: "工具列表", ptc: "程序工具接口", environment: "运行环境", detail: "回复详略",
}));

function names(value: unknown): string[] {
  return Array.isArray(value) ? value.filter(name => typeof name === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(name)
    && !/(?:^|[^a-z0-9])(sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)/i.test(name)).slice(0, 16) : [];
}

export function InstructionChanges({ data, open, onToggle }: {
  data: Record<string, unknown>; open: boolean; onToggle: (value: boolean) => void;
}) {
  const versions = (typeof data.versions === "object" && data.versions || {}) as Record<string, unknown>;
  const changed = names(data.changed).filter(name => categories.has(name)).map(name => t(categories.get(name)!));
  const added = names(data.added), removed = names(data.removed);
  const step = Number.isSafeInteger(data.step) ? Number(data.step) : "?";
  return <details className="context-snapshot instruction-changes" open={open}
    onToggle={event => onToggle(event.currentTarget.open)}>
    <summary>{t("第 {0} 步 · 指令与工具", step)}</summary>
    {open && <>
      <p>{step === 1 ? t("初始来源") : t("来源变更")} · {changed.join("、") || t("无")}</p>
      {added.length > 0 && <p>{t("新增工具")} · {added.join(", ")}</p>}
      {removed.length > 0 && <p>{t("移除工具")} · {removed.join(", ")}</p>}
      {data.truncated === true && <p>{t("部分工具名已省略。")}</p>}
      {[...categories].map(([key, label]) => {
        const digest = versions[key];
        return typeof digest === "string" && /^[a-f0-9]{24}$/.test(digest)
          ? <p key={key}>{t(label)} · <code>{digest}</code></p> : null;
      })}
    </>}
  </details>;
}
