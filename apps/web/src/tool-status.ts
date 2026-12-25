import type { DurableEvent } from "./types";
import { uiText as t } from "./i18n";

/** Retain the structured failure cue without disclosing stdout/stderr in a collapsed row. */
export function toolFailureSummary(result: DurableEvent): string {
  const details = result.data.details as Record<string, unknown> | undefined;
  const exit = details?.["exit-code"];
  return typeof exit === "number" && Number.isInteger(exit) && exit !== 0
    ? t("命令失败 · exit {0} · 展开查看详情", exit) : t("调用失败，展开查看详情");
}

/** A synthetic interruption receipt is evidence of uncertainty, not a failed invocation. */
export function toolUnknown(result: DurableEvent | undefined): boolean {
  const data = result?.data;
  const details = data?.details as Record<string, unknown> | undefined;
  return Boolean(details?.uncertain || data?.uncertain || data?.status === "unknown"
    || data?.status === "uncertain" || details?.["execution-state"] === "unknown");
}

/** Transport success is independent of command success. Never infer failure from output prose. */
export function toolFailed(result: DurableEvent | undefined): boolean {
  if (!result || toolUnknown(result)) return false;
  const data = result.data;
  const details = data.details as Record<string, unknown> | undefined;
  const exit = details?.["exit-code"];
  return data.ok === false || data["is-error"] === true || data.status === "error"
    || (data.name === "bash" && typeof exit === "number" && exit !== 0);
}
