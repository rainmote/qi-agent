import { uiText as t } from "./i18n";

export function LoadingSkeleton({ catalog = false }: { catalog?: boolean }) {
  return <div role="status" aria-busy="true" aria-label={t("正在读取…")} className={catalog ? "catalog-skeleton" : "startup-skeleton"}>
    <span /><span />{!catalog && <span />}
  </div>;
}

export function LoadFailure({ step, retry, message }: {
  step: "metadata" | "presets" | "catalog" | "open";
  retry: () => void;
  message?: string;
}) {
  const label = { metadata: t("工作区"), presets: t("Agent 模式"), catalog: t("会话列表"), open: t("会话") }[step];
  return <div className="startup-error" role="alert" data-retry={step}>
    <span>{label} · <span>{message || t("读取失败，请重试。")}</span></span>
    <button type="button" onClick={retry}>{t("重试")}</button>
  </div>;
}
