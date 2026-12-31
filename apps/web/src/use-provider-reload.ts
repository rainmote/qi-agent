import { useMemo, useRef, useState } from "react";
import { api } from "./api";
import { uiText as t } from "./i18n";
import { mergeReload, reloadSelectors } from "./provider-reload";
import { RequestScope } from "./request-scope";
import type { Directory } from "./session-directory";
import type { ProviderReloadResult } from "./types";

// The report belongs to the saved settings, independent of which session or
// settings tab is mounted. A later save supersedes any pending retry receipt.
export function useProviderReload(directory: Directory | null,
  onChanged: (current: () => boolean, receipt?: ProviderReloadResult) => Promise<void>) {
  const [report, setReport] = useState<ProviderReloadResult | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const scope = useRef(new RequestScope());
  const targets = useMemo(() => report ? reloadSelectors(report, directory?.catalogs ?? []) : [], [report, directory]);
  const refresh = async (current: () => boolean, receipt?: ProviderReloadResult) => {
    try { await onChanged(current, receipt); }
    catch { if (current()) setError(t("配置已保存，但当前页面信息未刷新，请重新打开会话。")); }
  };
  const saved = async (receipt?: ProviderReloadResult) => {
    const current = scope.current.advance();
    setReport(receipt ?? null); setRetrying(false); setError(null);
    await refresh(current, receipt);
  };
  const retry = async () => {
    if (!report || retrying || !targets.length) return;
    const current = scope.current.advance();
    setRetrying(true); setError(null);
    let merged = report;
    try {
      for (let i = 0; current() && i < targets.length; i += 256) {
        const batch = targets.slice(i, i + 256);
        const receipt = await api.reloadProviders(batch);
        if (!current()) return;
        merged = mergeReload(merged, receipt, batch);
        setReport(merged);
        await refresh(current, receipt);
      }
    } catch (value) {
      if (current()) setError(value instanceof Error ? value.message : t("无法重新加载配置"));
    } finally { if (current()) setRetrying(false); }
  };
  return { report, retrying, error, saved, retry, canRetry: targets.length > 0, workspaces: directory?.workspaces };
}

export type ProviderReloadState = ReturnType<typeof useProviderReload>;
