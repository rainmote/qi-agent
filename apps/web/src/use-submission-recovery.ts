import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { api, type OperationStatus, type PendingOperation } from "./api";
import { validAttachment } from "./draft-recovery";
import { uiText as t } from "./i18n";
import { messageText } from "./message-content";
import { isContinuationRequest } from "./run-continuation";
import type { AttachmentRef } from "./ComposerAttachments";
import type { SessionSummary } from "./types";

export function failedSubmissionDraft(operation: PendingOperation, session: Pick<SessionSummary, "workspaceId" | "id"> | null) {
  if (!session || operation.workspaceId !== session.workspaceId || operation.sessionId !== session.id
    || operation.params.resend || isContinuationRequest(operation.params)
    || !["turn.submit", "turn.steer", "turn.follow-up"].includes(operation.method)) return null;
  const content = operation.params.message;
  if (typeof content !== "string" && !Array.isArray(content)) return null;
  // After receipt loss the journal owns the frozen, previously selected reference text.
  const text = messageText(content);
  const files = Array.isArray(content) ? content.filter(validAttachment).filter(file => file.workspaceId === session.workspaceId).slice(0, 8) : [];
  return { text, files };
}

function receiptNotice(operation: PendingOperation, outcome: OperationStatus, retry: boolean) {
  switch (outcome.status) {
    case "retired": return t("旧重送已归档，不会重试。可发送新消息。");
    case "completed": return operation.params.resend ? t("已核对重送接纳记录，请查看运行结果")
      : retry ? t("已核对并完成提交") : t("已确认原操作完成，无需重复提交");
    case "failed": return outcome.error?.message || t("已确认原操作失败，请检查后再操作");
    case "not_found": return t("尚未找到接纳记录，可使用原提交编号重试");
    default: return t("仍在等待执行结果，请稍后再次核对");
  }
}

export function useSubmissionRecovery(session: SessionSummary | null) {
  const [composer, setComposer] = useState("");
  const [attachments, setAttachments] = useState<AttachmentRef[]>([]);
  const restoredText = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (composer !== restoredText.current) restoredText.current = null;
  }, [composer]);
  const [pendingOperation, setPending] = useState<PendingOperation | null>(null);
  const [missingId, setMissingId] = useState<string | null>(null);
  const setPendingOperation = useCallback((operation: PendingOperation | null) => {
    setPending(operation);
    setMissingId(null);
  }, []);
  const operationMissing = !!pendingOperation && missingId === pendingOperation.commandId;

  const reconcile = async (retry: boolean, current: () => boolean) => {
    const operation = pendingOperation;
    if (!operation || (retry && !operationMissing)) return;
    setMissingId(null);
    let outcome: OperationStatus;
    let remaining: PendingOperation | null;
    try {
      outcome = await api.reconcileOperation(operation, retry, current);
    } finally {
      // The journal also accounts for a newer write and for a lost retry response.
      remaining = api.pendingOperation(operation.sessionId, operation.workspaceId);
      if (current()) setPending(remaining);
    }
    if (!current() || (remaining && remaining.commandId !== operation.commandId)) return;
    if (outcome.status === "not_found" && remaining && !operation.params.resend) setMissingId(operation.commandId);
    if (outcome.status === "failed" && !remaining) {
      const draft = failedSubmissionDraft(operation, session);
      if (draft && !composer && !attachments.length) {
        restoredText.current = draft.text;
        setComposer(draft.text);
        setAttachments(draft.files);
      }
    }
    return { notice: receiptNotice(operation, outcome, retry), result: outcome.status === "completed" ? outcome.result : undefined };
  };
  return { composer, setComposer, attachments, setAttachments, restoredText, pendingOperation, setPendingOperation, operationMissing, reconcile };
}
