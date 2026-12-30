import { api } from "./api";
import type { AttachmentRef } from "./ComposerAttachments";
import { uiText as t } from "./i18n";
import { availableChoice } from "./model-choice";
import { sameSession, type SessionIdentity } from "./session-directory";
import type { AgentState, ModelEntry, PolicyStatus, SessionSnapshot, SessionSummary } from "./types";

// Check the same target and delivery intent after the last asynchronous step.
// A new draft expects an idle worker, even when its first snapshot says otherwise.
export function canDispatch(target: SessionIdentity, active: SessionIdentity | null,
  live: { sessionId: string; state: AgentState; interactions: unknown[] } | null, expected?: AgentState) {
  if (!sameSession(target, active) || live?.sessionId !== target.id || live.interactions.length) return false;
  const phase = expected?.phase ?? "idle";
  return live.state.phase === phase && (phase === "idle" || live.state["run-id"] === expected?.["run-id"]);
}

export function turnRequest(text: string, files: AttachmentRef[], running: boolean, delivery: "auto" | "queue" | "steer") {
  const message = files.length ? [...(text ? [{ type: "text", text }] : []), ...files] : text;
  const method = !running ? "turn.submit" : delivery === "steer" ? "turn.steer" : "turn.follow-up";
  return { method, params: { message } };
}

interface DraftTarget {
  workspaceId: string;
  preset: string;
  worker: SessionSummary | null;
  model: ModelEntry | null;
  thinking: string | null;
  policy: PolicyStatus["mode"] | null;
  onWorker: (session: SessionSummary | null, snapshot?: SessionSnapshot) => void;
  checkTrust: (session: SessionSummary, current: () => boolean) => Promise<boolean>;
  current: () => boolean;
}

// Only drafts select a preset, model or permission mode on first dispatch. Keep
// the worker on a later failure so an explicit retry can inspect its real state.
export async function prepareDraft({ workspaceId, preset, worker, model, thinking, policy, onWorker, checkTrust, current }: DraftTarget) {
  if (!preset) throw new Error(t("没有可用的 Agent 模式"));
  if (worker && worker.workspaceId !== workspaceId) throw new Error(t("会话已不可用"));
  if (!current()) return;
  if (worker && worker.presetId !== preset) {
    await api.archiveSession(worker.id, workspaceId);
    if (!current()) return;
    worker = null;
    onWorker(null);
  }
  if (!worker) {
    const created = await api.createSession(workspaceId, undefined, preset);
    if (!current()) return;
    if (created.session.workspaceId !== workspaceId || created.snapshot.session_id !== created.session.id) throw new Error(t("会话已不可用"));
    worker = created.session;
    onWorker(worker, created.snapshot);
  }
  if (!await checkTrust(worker, current) || !current()) return;
  const { id } = worker;
  const catalog = await api.rpc<SessionSnapshot["models"]>(id, "model.list", {}, workspaceId);
  if (!current()) return;
  const selected = availableChoice(catalog?.providers || [], model);
  if (selected && selected.id !== catalog?.current?.id) {
    await api.rpc(id, "model.select", { provider: selected.id }, workspaceId);
    if (!current()) return;
  }
  if (thinking && selected?.["thinking-levels"]?.includes(thinking) && thinking !== selected["thinking-level"]) {
    await api.rpc(id, "model.thinking.select", { level: thinking }, workspaceId);
    if (!current()) return;
  }
  if (policy) await api.rpc(id, "policy.select", { mode: policy }, workspaceId);
  if (!current()) return;
  const snapshot = await api.rpc<SessionSnapshot>(id, "session.snapshot", { limit: 200 }, workspaceId);
  if (!current()) return;
  if (snapshot.session_id !== id) throw new Error(t("会话已不可用"));
  return { session: worker, snapshot };
}
