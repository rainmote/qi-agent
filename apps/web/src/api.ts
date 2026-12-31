import { matchesResend, resendReceipt, type ResendIdentity } from "./resend";
import type { ReviewResult } from "../../web-host/git-review";
import { mutation } from "../../shared/methods";
import { uiText as t } from "./i18n";
import type { AttachmentRef, ChangeSet, FileListing, FilePreview } from "../../web-host/workspace-files";
import type { DurableEvent, AgentPresetSummary, HostEvent, ProviderInput, ProviderModelSettings, ProviderPreset, ProviderSettings, ProviderReloadResult, ProviderReloadSelector,
  SessionSnapshot, SessionSummary, Workspace } from "./types";

interface ApiEnvelope<T> {
  ok: boolean;
  result: T;
  error?: { message: string; data?: { status?: string; command_id?: string; type?: string } };
}

async function request<T>(path: string, init?: RequestInit, turn = false): Promise<T> {
  const response = await fetch(path, {
    credentials: "same-origin",
    ...init,
    headers: init?.body ? { "Content-Type": "application/json", ...init.headers } : init?.headers,
  });
  const value = await response.json() as ApiEnvelope<T>;
  if (!response.ok || value?.ok !== true) {
    // A gateway timeout or malformed envelope cannot disprove admission.
    const definitive = (!turn || response.status < 500) && ![408, 502, 504].includes(response.status)
      && value?.ok === false && typeof value.error?.message === "string";
    throw Object.assign(new Error(value?.error?.message || `Request failed (${response.status})`), { data: value?.error?.data, definitive });
  }
  return value.result;
}

export interface Bootstrap {
  workspaces: Workspace[];
  catalogs: Array<{ workspaceId: string; sessions: SessionSummary[] }>;
  activeWorkspaceId: string | null;
}

const workspaceQuery = (id?: string) => id ? `?workspace=${encodeURIComponent(id)}` : "";

export interface PendingOperation {
  workspaceId?: string;
  sessionId: string;
  commandId: string;
  method: string;
  params: Record<string, unknown>;
}
export interface OperationStatus {
  status: "not_found" | "pending" | "completed" | "failed" | "retired";
  result?: unknown;
  error?: { message?: string };
}
const sessionKey = (id: string, workspaceId?: string) => workspaceId ? `${workspaceId}:${id}` : id;
const storageKey = (id: string, workspaceId?: string) => `qi-agent.pending-operation:${sessionKey(id, workspaceId)}`;
// Keep the original identity through page/host reloads. Persist before sending;
// if storage is unavailable we reject before any effect can be dispatched.
function storedOperation(id: string, workspaceId?: string): PendingOperation | null {
  return JSON.parse(sessionStorage.getItem(storageKey(id, workspaceId)) || "null") as PendingOperation | null;
}
export function pendingOperation(id: string, workspaceId?: string): PendingOperation | null {
  const operation = storedOperation(id, workspaceId);
  if (operation && (operation.sessionId !== id || operation.workspaceId !== workspaceId)) throw unknownOutcome(operation);
  if (operation || !workspaceId) return operation;
  // A pre-upgrade journal may belong to another project. Only a positive
  // receipt in the selected workspace may settle it. Never expose its payload.
  const old = storedOperation(id);
  if (!old || old.sessionId !== id || (old.workspaceId && old.workspaceId !== workspaceId)) return null;
  return { sessionId: id, workspaceId, commandId: old.commandId, method: "legacy", params: {} };
}
export function isMessageTurn(method: string) {
  return method === "turn.submit" || method === "turn.steer" || method === "turn.follow-up";
}
export function uncertainOperation(error: unknown): boolean {
  const status = (error as { data?: { status?: string } } | null)?.data?.status;
  return status === "uncertain" || status === "pending";
}
function unknownOutcome(operation: PendingOperation): Error {
  return Object.assign(new Error(t("操作结果尚未确认，请先核对结果，避免重复执行。")), {
    data: { status: "uncertain", command_id: operation.commandId },
  });
}
function clearOperation(operation: PendingOperation) {
  // A late response/query owns only its captured identity. A newer operation
  // may already be journaled after the old receipt was reconciled elsewhere.
  const workspace = operation.method === "legacy" ? undefined : operation.workspaceId;
  const stored = storedOperation(operation.sessionId, workspace);
  if (stored?.sessionId === operation.sessionId && stored.commandId === operation.commandId) {
    sessionStorage.removeItem(storageKey(operation.sessionId, workspace));
    return true;
  }
  return false;
}
const validId = (id: unknown) => typeof id === "string" && id.trim().length > 0;

// Both a direct response and a completed lookup need evidence of admission.
// Older hosts report only accepted, while queued turns return the queue item.
function checkReceipt(operation: PendingOperation, result: unknown) {
  const receipt = result as { accepted?: unknown; request_id?: unknown; message_id?: unknown; id?: unknown } | null;
  switch (operation.method) {
    case "turn.submit":
      if (receipt?.accepted !== true || (receipt.request_id !== undefined && !validId(receipt.request_id)))
        throw unknownOutcome(operation);
      break;
    case "turn.steer":
    case "turn.follow-up":
      if (receipt?.accepted !== true && !(receipt?.accepted === undefined && validId(receipt?.id)))
        throw unknownOutcome(operation);
      break;
    case "subagent.followup":
      if (receipt?.accepted !== true || !receipt.message_id || receipt.message_id !== operation.params.message_id)
        throw unknownOutcome(operation);
  }
}

async function submitOperation<T>(operation: PendingOperation, onJournaled?: (operation: PendingOperation) => void): Promise<T> {
  sessionStorage.setItem(storageKey(operation.sessionId, operation.workspaceId), JSON.stringify(operation));
  onJournaled?.(operation);
  try {
    const result = await request<T>(`/api/sessions/${encodeURIComponent(operation.sessionId)}/rpc${workspaceQuery(operation.workspaceId)}`, {
      method: "POST", body: JSON.stringify(operation),
    }, isMessageTurn(operation.method));
    checkReceipt(operation, result);
    if (operation.params.resend) {
      const receipt = result as { accepted?: boolean; "run-id"?: string; resend?: unknown };
      if (receipt?.accepted !== true || !receipt["run-id"]
        || !matchesResend(receipt.resend, operation.params.resend as ResendIdentity)) throw unknownOutcome(operation);
    }
    clearOperation(operation);
    return result;
  } catch (error) {
    // A status lookup may have settled this command while its HTTP reply
    // was delayed. Only the owner can offer a rejected message for recovery.
    if ((error as { definitive?: boolean }).definitive && !uncertainOperation(error) && clearOperation(operation)) throw error;
    throw unknownOutcome(operation);
  }
}
interface RetiredResend {
  commandId: string;
  identity: ResendIdentity;
  fence: string;
  run: string | null;
}
const auditKey = (id: string, workspaceId?: string) => `qi-agent.retired-resends:${sessionKey(id, workspaceId)}`;
function retiredResends(session: string, workspaceId?: string): RetiredResend[] {
  const entries = JSON.parse(sessionStorage.getItem(auditKey(session, workspaceId)) || "[]") as RetiredResend[];
  return entries.filter(entry => entry.identity.session_id === session);
}

interface AuditSnapshot extends SessionSnapshot {
  resend_audit?: { generation: string; records: DurableEvent[]; retired_by?: Pick<DurableEvent, "id" | "type" | "seq"> };
}

async function reconcileResend(operation: PendingOperation, onlyRetire = false): Promise<OperationStatus> {
  const { sessionId: id, workspaceId } = operation;
  const identity = operation.params.resend as ResendIdentity;
  const snapshot = await request<AuditSnapshot>(`/api/sessions/${encodeURIComponent(id)}/rpc${workspaceQuery(workspaceId)}`, {
    method: "POST", body: JSON.stringify({ method: "session.snapshot", params: { limit: 1, resend_lookup: identity } }),
  });
  if (snapshot.session_id !== id || identity.session_id !== id || !identity.confirmed) return { status: "pending" };
  if (pendingOperation(id, workspaceId)?.commandId !== operation.commandId)
    return { status: retiredResends(id, workspaceId).some(item => item.commandId === operation.commandId) ? "retired" : "pending" };
  const audit = snapshot.resend_audit;
  if (audit && audit.generation !== identity.generation) return { status: "pending" };
  // With an older unpaged response require the original branch and its next
  // durable fence in order. A different session or a truncated page is no proof.
  const events = snapshot.events;
  const isFence = (event: DurableEvent) => ["session/clear", "session/fork"].includes(event.type);
  const index = identity.generation === "initial" ? -1 : events.findIndex(e => isFence(e) && e.id === identity.generation);
  if (!audit && (snapshot.history || (index < 0 && identity.generation !== "initial"))) return { status: "pending" };
  const tail = audit?.records ?? events.slice(index + 1);
  const fence = audit ? audit.retired_by : tail.find(isFence);
  const records = fence ? tail.filter(e => e.seq < fence.seq) : tail;
  const run = resendReceipt(records, identity, identity.generation)?.run ?? null;
  if (fence && fence.id && fence.id !== identity.generation && Number.isSafeInteger(fence.seq) && fence.seq > 0
    && ["session/clear", "session/fork"].includes(fence.type)) {
    // Persist audit identity first. Never copy the old message/attachments or
    // offer a retry. A historical admission is not a current-generation success.
    const entries = retiredResends(id, workspaceId).filter(item => item.commandId !== operation.commandId);
    entries.push({ commandId: operation.commandId, identity, fence: fence.id, run });
    sessionStorage.setItem(auditKey(id, workspaceId), JSON.stringify(entries));
    clearOperation(operation);
    return { status: "retired" };
  }
  if (onlyRetire || !run || fence) return { status: "pending" };
  clearOperation(operation);
  return { status: "completed" };
}

async function operationStatus(id: string, workspaceId?: string): Promise<OperationStatus> {
  const operation = pendingOperation(id, workspaceId);
  if (!operation) throw new Error(t("没有需要核对的操作"));
  if (operation.params.resend) return reconcileResend(operation);
  const result = await request<OperationStatus>(
    `/api/sessions/${encodeURIComponent(id)}/operations/${encodeURIComponent(operation.commandId)}${workspaceQuery(workspaceId)}`);
  if (!result || !["completed", "failed", "pending", "not_found"].includes(result.status)) throw unknownOutcome(operation);
  if (operation.method === "legacy" && result.status === "not_found") return { status: "pending" };
  if (result.status === "completed") checkReceipt(operation, result.result);
  if (result.status === "completed" || result.status === "failed") {
    const owned = clearOperation(operation);
    if (!owned && isMessageTurn(operation.method)) throw unknownOutcome(operation);
  }
  return result;
}

// A failed status read says nothing about the original command. Only a terminal
// receipt or a definitive rejection from the actual retry can release its draft.
async function reconcileOperation(operation: PendingOperation, retry: boolean, current = () => true): Promise<OperationStatus> {
  const { sessionId, workspaceId, commandId } = operation;
  const stored = pendingOperation(sessionId, workspaceId);
  if (!stored || stored.commandId !== commandId || !current()) throw unknownOutcome(operation);
  if (retry && (stored.params.resend || stored.method === "legacy")) throw unknownOutcome(stored);
  const status = await operationStatus(sessionId, workspaceId);
  if (!retry || status.status !== "not_found") return status;
  if (!current() || pendingOperation(sessionId, workspaceId)?.commandId !== commandId) throw unknownOutcome(stored);
  try {
    return { status: "completed", result: await submitOperation(stored) };
  } catch (error) {
    if (!(error instanceof Error) || !(error as { definitive?: boolean }).definitive) throw error;
    return { status: "failed", error: { message: error.message } };
  }
}

export const api = {
  workspaceFiles: {
    gitReview: (id: string, session: string, query: Record<string, string>, signal: AbortSignal) =>
      request<ReviewResult>(`/api/workspaces/${encodeURIComponent(id)}/git-review?${new URLSearchParams({ ...query, session })}`, { signal }),
    list: (id: string, path: string, signal: AbortSignal) => request<FileListing>(`/api/workspaces/${encodeURIComponent(id)}/files?path=${encodeURIComponent(path)}`, { signal }),
    search: (id: string, query: string, signal: AbortSignal) => request<FileListing>(`/api/workspaces/${encodeURIComponent(id)}/search?q=${encodeURIComponent(query)}`, { signal }),
    preview: (id: string, path: string, signal: AbortSignal) => request<FilePreview>(`/api/workspaces/${encodeURIComponent(id)}/preview?path=${encodeURIComponent(path)}`, { signal }),
    contentUrl: (id: string, path: string, download = false) => `/api/workspaces/${encodeURIComponent(id)}/content?path=${encodeURIComponent(path)}${download ? "&download=1" : ""}`,
    changes: (id: string, sessionId: string, signal: AbortSignal) => request<ChangeSet | null>(`/api/workspaces/${encodeURIComponent(id)}/changes?session=${encodeURIComponent(sessionId)}`, { signal }),
  },
  uploadAttachment: (id: string, input: { name: string; mime: string; base64: string }, signal: AbortSignal) => request<AttachmentRef>(`/api/workspaces/${encodeURIComponent(id)}/attachments`, { method: "POST", body: JSON.stringify(input), signal }),
  referenceSuggestions: (id: string, query: string, signal: AbortSignal) => request<{ files: FileListing["entries"]; sessions: SessionSummary[] }>(`/api/workspaces/${encodeURIComponent(id)}/references?q=${encodeURIComponent(query)}`, { signal }),
  resolveReferences: (id: string, message: string) => request<string>(`/api/workspaces/${encodeURIComponent(id)}/resolve-references`, { method: "POST", body: JSON.stringify({ message }) }),
  bootstrap: () => request<Bootstrap>("/api/bootstrap?progressive=1"),
  listPresets: () => request<AgentPresetSummary[]>("/api/presets"),
  refreshChatGptModels: () => request<ProviderSettings & { reload: ProviderReloadResult }>("/api/providers/chatgpt/refresh", {
    method: "POST", body: JSON.stringify({}),
  }),
  listProviders: (signal?: AbortSignal) => request<{ providers: ProviderSettings[]; presets: ProviderPreset[] }>("/api/providers", { signal }),
  saveProvider: (provider: ProviderInput) =>
    request<ProviderSettings & { reload: ProviderReloadResult }>("/api/providers", {
      method: "POST",
      body: JSON.stringify(provider),
    }),
  removeProvider: (id: string) => request<{ removed: boolean; reload: ProviderReloadResult }>(
    `/api/providers/${encodeURIComponent(id)}`, { method: "DELETE" }),
  reloadProviders: (sessionIds: ProviderReloadSelector[]) => request<ProviderReloadResult>("/api/providers/reload", {
    method: "POST", body: JSON.stringify({ sessionIds }),
  }),
  discoverProviderModels: (input: { providerId?: string; baseUrl?: string; apiKey?: string }) =>
    request<ProviderModelSettings[]>("/api/providers/discover", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  reviewHistory: (workspaceId: string, id: string, before: number, generation: number) =>
    request<import("./history").HistoryPage>(`/api/sessions/${encodeURIComponent(id)}/rpc?workspace=${encodeURIComponent(workspaceId)}`, {
      method: "POST", body: JSON.stringify({ method: "session.events", params: { before, generation, limit: 200 } }),
    }),
  review: (workspaceId: string, options: { query?: string; offset: number }, signal: AbortSignal) =>
    request<import("../../shared/session-review").ReviewPage>("/api/session-review", {
      method: "POST", signal, body: JSON.stringify({ workspaceId, ...options }),
    }),
  listSessions: (workspaceId: string) =>
    request<SessionSummary[]>(`/api/sessions?workspace=${encodeURIComponent(workspaceId)}`),
  createSession: (workspaceId: string, name?: string, presetId?: string) =>
    request<{ session: SessionSummary; snapshot: SessionSnapshot; eventCursor?: string }>("/api/sessions", {
      method: "POST",
      body: JSON.stringify({ workspaceId, name, presetId }),
    }),
  openSession: (id: string, workspaceId?: string) =>
    request<{ session: SessionSummary; snapshot: SessionSnapshot; eventCursor?: string }>(
      `/api/sessions/${encodeURIComponent(id)}/open${workspaceQuery(workspaceId)}`, { method: "POST", headers: { "x-qi-history": "1" }, body: "{}" }),
  forkSession: (id: string, name?: string, at?: { session_id: string; generation: number; seq: number; id: string }, workspaceId?: string) =>
    request<{ session: SessionSummary; snapshot: SessionSnapshot; eventCursor?: string }>(
      `/api/sessions/${encodeURIComponent(id)}/fork${workspaceQuery(workspaceId)}`, {
        method: "POST", headers: { "x-qi-history": "1" },
        body: JSON.stringify({ name, at }),
      }),
  archiveSession: (id: string, workspaceId?: string) => request<{ archived: boolean }>(
    `/api/sessions/${encodeURIComponent(id)}/archive${workspaceQuery(workspaceId)}`, { method: "POST", body: "{}" }),
  listDirectories: (path?: string) => request<{
    path: string;
    parent: string | null;
    directories: Array<{ name: string; path: string }>;
  }>(`/api/directories${path ? `?path=${encodeURIComponent(path)}` : ""}`),
  pendingOperation,
  retiredResends,
  retireIfCleared: (operation: PendingOperation) => reconcileResend(operation, true),
  operationStatus,
  reconcileOperation,
  retryOperation: async (id: string, workspaceId?: string) => {
    const operation = pendingOperation(id, workspaceId);
    if (!operation) throw new Error(t("没有需要核对的操作"));
    const status = await reconcileOperation(operation, true);
    if (status.status === "completed") return status.result;
    if (status.status === "failed") throw new Error(status.error?.message || t("原操作失败"));
    throw unknownOutcome(operation);
  },
  rpc: <T>(id: string, method: string, params: Record<string, unknown> = {}, workspaceId?: string,
    onJournaled?: (operation: PendingOperation) => void): Promise<T> => {
    if (!mutation(method)) return request<T>(`/api/sessions/${encodeURIComponent(id)}/rpc${workspaceQuery(workspaceId)}`, {
      method: "POST", body: JSON.stringify({ method, params }),
    });
    const pending = pendingOperation(id, workspaceId);
    // Interrupt remains available while the original outcome is uncertain.
    if (pending && !["turn.abort", "repl.interrupt", "interaction.resolve", "planning.cancel", "planning.exit", "terminal.stop", "terminal.cancel", "workspace.office-cancel"].includes(method)) return Promise.reject(unknownOutcome(pending));
    const operation = { sessionId: id, ...(workspaceId ? { workspaceId } : {}), method, params, commandId: `web-${crypto.randomUUID()}` };
    if (pending) return request<T>(`/api/sessions/${encodeURIComponent(id)}/rpc${workspaceQuery(workspaceId)}`, {
      method: "POST", body: JSON.stringify(operation),
    });
    return submitOperation<T>(operation, onJournaled);
  },
  addWorkspace: (path: string) => request<Workspace>("/api/workspaces", {
    method: "POST",
    body: JSON.stringify({ path }),
  }),
  removeWorkspace: (id: string) => request<{ removed: boolean }>(
    `/api/workspaces/${encodeURIComponent(id)}`, { method: "DELETE" }),
  events: (id: string, onEvent: (event: HostEvent) => void,
    onStatus: (connected: boolean) => void,
    onSnapshot?: (snapshot: SessionSnapshot) => void,
    onRecoveryWarning?: (message: string) => void, eventCursor?: string, workspaceId?: string) => {
    const query = new URLSearchParams({ history: "1" });
    if (eventCursor) query.set("after", eventCursor);
    if (workspaceId) query.set("workspace", workspaceId);
    const source = new EventSource(`/api/sessions/${encodeURIComponent(id)}/events?${query}`);
    source.addEventListener("ready", () => onStatus(true));
    source.addEventListener("snapshot", (raw) => {
      const value = JSON.parse((raw as MessageEvent).data) as {
        snapshot: SessionSnapshot;
        events: HostEvent[];
        warning?: string;
      };
      onSnapshot?.(value.snapshot);
      for (const event of value.events) onEvent(event);
      if (value.warning) onRecoveryWarning?.(value.warning);
    });
    source.addEventListener("worker", (raw) => {
      onEvent(JSON.parse((raw as MessageEvent).data) as HostEvent);
    });
    source.addEventListener("error", () => onStatus(false));
    return () => source.close();
  },
};
