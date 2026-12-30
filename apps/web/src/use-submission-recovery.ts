import { useCallback, useLayoutEffect, useRef, useState, type RefObject, type SetStateAction } from "react";
import { api, isMessageTurn, uncertainOperation, type OperationStatus, type PendingOperation } from "./api";
import type { SessionIdentity } from "./session-directory";
import type { turnRequest } from "./session-submission";
import { validAttachment } from "./draft-recovery";
import { uiText as t } from "./i18n";
import { messageText } from "./message-content";
import { isContinuationRequest } from "./run-continuation";
import type { AttachmentRef } from "./ComposerAttachments";
import type { SessionSummary } from "./types";

export function failedSubmissionDraft(operation: PendingOperation, session: Pick<SessionSummary, "workspaceId" | "id"> | null) {
  if (!session || operation.workspaceId !== session.workspaceId || operation.sessionId !== session.id
    || operation.params.resend || isContinuationRequest(operation.params)
    || !isMessageTurn(operation.method)) return null;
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

type Draft = { text: string; files: AttachmentRef[] };
type Editor = { key: string; draft: Draft; saved: Map<string, Draft> };
type Failure = { operation: PendingOperation; draft: Draft };
const empty: Draft = { text: "", files: [] };

// Park only nonempty drafts in this tab. On first opening a prepared worker,
// move the uncreated draft with it instead of leaving a second sendable copy.
export function switchEditor(previous: Editor, workspaceId: string | null, sessionId?: string, fromDraft = false): Editor {
  const key = JSON.stringify([workspaceId, sessionId]);
  if (previous.key === key) return previous;
  const saved = new Map(previous.saved);
  const promote = fromDraft && previous.key === JSON.stringify([workspaceId, null]);
  if (!promote && (previous.draft.text || previous.draft.files.length)) saved.set(previous.key, previous.draft);
  const draft = promote ? previous.draft : saved.get(key) ?? empty;
  saved.delete(key);
  return { key, draft, saved };
}

function sameOperation(a: PendingOperation | null, b: PendingOperation) {
  return a?.commandId === b.commandId && a.workspaceId === b.workspaceId && a.sessionId === b.sessionId;
}

export function pendingAfterReceipt(visible: PendingOperation | null, operation: PendingOperation,
  remaining: PendingOperation | null, active: SessionIdentity | null) {
  // Reopening the source during a POST may already have exposed its journal.
  if (visible) return sameOperation(visible, operation) ? remaining : visible;
  // A failed open invalidates the send's navigation token but leaves the source active.
  if (active?.id !== operation.sessionId || active.workspaceId !== operation.workspaceId) return null;
  return sameOperation(remaining, operation) ? remaining : null;
}

export function useSubmissionRecovery(session: SessionSummary | null, active: RefObject<SessionIdentity | null>) {
  const [editor, setEditor] = useState<Editor>(() => ({ key: "", draft: empty, saved: new Map() }));
  const { text: composer, files: attachments } = editor.draft;
  const selectEditor = useCallback((workspaceId: string | null, sessionId?: string, fromDraft = false) => {
    setEditor(previous => switchEditor(previous, workspaceId, sessionId, fromDraft));
  }, []);
  const setComposer = useCallback((value: SetStateAction<string>) => setEditor(previous => ({ ...previous,
    draft: { ...previous.draft, text: typeof value === "function" ? value(previous.draft.text) : value },
  })), []);
  const setAttachments = useCallback((files: AttachmentRef[]) => setEditor(previous => ({ ...previous,
    draft: { ...previous.draft, files },
  })), []);
  const [pendingOperation, setPending] = useState<PendingOperation | null>(null);
  const [missingId, setMissingId] = useState<string | null>(null);
  const setPendingOperation = useCallback((operation: PendingOperation | null) => {
    setPending(operation);
    setMissingId(null);
  }, []);
  const operationMissing = !!pendingOperation && missingId === pendingOperation.commandId;

  // A rejection may arrive after navigation, or while an unrelated draft is in
  // the editor. Keep it in this tab until its own session can offer recovery.
  const [failures, setFailures] = useState<Failure[]>([]);
  const rememberFailure = (operation: PendingOperation, draft: Draft) => {
    setFailures(items => items.some(item => sameOperation(item.operation, operation)) ? items : [...items, { operation, draft }]);
  };
  const failure = failures.find(({ operation }) => operation.workspaceId === session?.workspaceId && operation.sessionId === session?.id);
  const presented = useRef<Failure | null>(null);
  const restoreFailure = useCallback(() => {
    if (!failure || pendingOperation) return;
    if ((composer || attachments.length) && !window.confirm(t("用未发送的消息和附件替换当前草稿？"))) return;
    setEditor(previous => ({ ...previous, draft: failure.draft }));
    setFailures(items => items.filter(item => item !== failure));
  }, [failure, composer, attachments, pendingOperation]);
  useLayoutEffect(() => {
    if (!failure || pendingOperation || presented.current === failure) return;
    presented.current = failure;
    if (!composer && !attachments.length) restoreFailure();
  }, [failure, pendingOperation, composer, attachments, restoreFailure]);

  const syncJournal = (operation: PendingOperation) => {
    const remaining = api.pendingOperation(operation.sessionId, operation.workspaceId);
    const selected = active.current;
    setPending(previous => pendingAfterReceipt(previous, operation, remaining, selected));
    return remaining;
  };

  const submitTurn = async (target: SessionIdentity, { method, params }: ReturnType<typeof turnRequest>) => {
    let sent: PendingOperation | undefined;
    try {
      await api.rpc(target.id, method, params, target.workspaceId, operation => {
        sent = operation;
        setEditor(previous => ({ ...previous, draft: empty }));
      });
    } catch (error) {
      // A direct refusal returns the editable source, including unexpanded
      // references. After receipt loss only the frozen journal is authoritative.
      if (sent && !uncertainOperation(error)) rememberFailure(sent, editor.draft);
      throw error;
    } finally {
      if (sent) syncJournal(sent);
    }
  };

  const reconcile = async (retry: boolean, current: () => boolean) => {
    const operation = pendingOperation;
    if (!operation || (retry && !operationMissing)) return;
    setMissingId(null);
    let outcome: OperationStatus;
    let remaining: PendingOperation | null;
    try {
      outcome = await api.reconcileOperation(operation, retry, current);
    } finally {
      remaining = syncJournal(operation);
    }
    if (remaining && remaining.commandId !== operation.commandId) return;
    if (outcome.status === "failed" && !remaining) {
      const draft = failedSubmissionDraft(operation, session);
      if (draft) rememberFailure(operation, draft);
    }
    if (!current()) return;
    if (outcome.status === "not_found" && remaining && !operation.params.resend) setMissingId(operation.commandId);
    return { notice: receiptNotice(operation, outcome, retry), result: outcome.status === "completed" ? outcome.result : undefined };
  };
  return { composer, setComposer, attachments, setAttachments, selectEditor, submitTurn, pendingOperation, setPendingOperation,
    operationMissing, reconcile, restoreFailure: failure && !pendingOperation ? restoreFailure : null };
}
