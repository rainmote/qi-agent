import { useState } from "react";
import { uiText as t } from "./i18n";
import type { Projection } from "./projection";
import type { DurableEvent } from "./types";

type Range = { "result-id": string; start: number; end: number };
function validRange(value: unknown): value is Range {
  const r = value as Range;
  return !!r && typeof r["result-id"] === "string" && Number.isSafeInteger(r.start)
    && Number.isSafeInteger(r.end) && r.start >= 0 && r.end > r.start;
}

export function PrunedResults({ event, projection, onHistory }: {
  event: DurableEvent; projection: Projection; onHistory?: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const ranges = event.data.version === 1 && Array.isArray(event.data.ranges)
    ? event.data.ranges.filter(validRange) : [];
  const results = open ? new Map(projection.events.filter(e => e.type === "tool/result" && e.seq < event.seq)
    .map(e => [e.id, e.data.content])) : new Map<string, unknown>();
  return <details className="context-snapshot" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>{t("模型上下文已精简 · 查看工具原文")}</summary>
    {open && (!ranges.length ? <p>{t("缺少可核对的工具记录")}</p> : ranges.map(range => {
      const id = range["result-id"], content = results.get(id);
      return <details key={id}>
        <summary>{t("结果 {0} · 省略区间 [{1}, {2})", id, range.start, range.end)}</summary>
        {typeof content === "string" && content.length >= range.end ? <pre>{content}</pre>
          : projection.history?.more && onHistory ? <button type="button" className="button ghost"
            onClick={() => void onHistory()}>{t("加载更早的工具记录")}</button>
          : <p>{t("缺少可核对的工具记录")}</p>}
      </details>;
    }))}
  </details>;
}
