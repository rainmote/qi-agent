import type { AttachmentRef } from "../../web-host/workspace-files";
import type { DurableEvent } from "./types";
import type { QueuedState } from "./timeline-model";
import type { Projection } from "./projection";
import { messageText } from "./message-content";
import { uiText as t } from "./i18n";

export function validAttachment(value: unknown): value is AttachmentRef {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return item.type === "attachment" && typeof item.id === "string" && /^[A-Za-z0-9_-]{8,128}$/.test(item.id)
    && typeof item.workspaceId === "string" && /^[a-f0-9]{16}$/.test(item.workspaceId)
    && typeof item.name === "string" && item.name.length > 0 && item.name.length <= 255
    && typeof item.mime === "string" && item.mime.length <= 120
    && typeof item.size === "number" && Number.isSafeInteger(item.size) && item.size >= 1 && item.size <= 8 * 1024 * 1024;
}

export type DraftDisabledReason = Exclude<QueuedState, "discarded"> | "missing" | "consumed" | "cleared"
  | "foreign-session" | "superseded" | "retired" | "not-discarded";

/** A missing consumed marker never proves that an input was dropped. */
export function draftDisabledReason(projection: Projection, event: DurableEvent): DraftDisabledReason | null {
  if (event.seq <= (projection.history?.origin?.seq ?? -1)) return "retired";
  const id = String(event.data.id);
  const state = projection.timeline.queueStates.get(id);
  if (state !== "discarded") return state ?? "missing";
  if (event.type !== "queue/discarded") return "not-discarded";
  if (event.data.session_id != null && event.data.session_id !== projection.sessionId) return "foreign-session";
  const origin = projection.history?.origin?.seq ?? 0;
  if (origin && !projection.history?.queues.some(item => item.id === id && item.seq > origin && item.state === "pending")
    && !projection.events.some(item => item.type === "queue/added" && item.data.id === id
      && item.seq > origin && item.seq < event.seq)) return "retired";
  // Forked history is visible but belongs to the parent. Also reject stale callbacks.
  for (let i = projection.events.length - 1; i >= 0; i--) {
    const current = projection.events[i];
    if (current.type === "session/fork" || current.type === "session/clear") break;
    if (current.type === "queue/discarded" && current.data.id === id) return current === event ? null : "superseded";
  }
  return "retired";
}

async function available(file: AttachmentRef, signal: AbortSignal): Promise<boolean> {
  try {
    // The download endpoint checks workspace lease, ownership, length and digest.
    const response = await fetch(`/api/workspaces/${file.workspaceId}/attachments/${file.id}?download=1`,
      { cache: "no-store", redirect: "error", signal });
    await response.body?.cancel();
    return response.ok && response.headers.get("Content-Disposition") ===
      `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`;
  } catch { return false; }
}

export async function recoverDraft(content: unknown, workspaceId: string, check = available) {
  const files: AttachmentRef[] = [];
  const missing: string[] = [];
  if (Array.isArray(content)) {
    const signal = AbortSignal.timeout(10000);
    for (const block of content) {
      if (block?.type === "text" && typeof block.text === "string") continue;
      if (block?.type !== "attachment") throw new Error(t("消息内容无法完整恢复。"));
      if (!validAttachment(block) || block.workspaceId !== workspaceId || !await check(block, signal)) {
        missing.push(String(block.name || block.id || "?"));
      } else files.push(block);
    }
  } else if (typeof content !== "string") throw new Error(t("消息内容无法完整恢复。"));
  if (missing.length) throw new Error(t("无法恢复，附件缺失或不可用：{0}", missing.join(", ")));
  const text = messageText(content);
  if ((!text.trim() && !files.length) || files.length > 8 || new Set(files.map(f => f.id)).size !== files.length)
    throw new Error(t("消息内容无法完整恢复。"));
  return { text, files };
}
