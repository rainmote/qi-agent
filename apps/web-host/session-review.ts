import { constants } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import type { ReviewItem, ReviewPage } from "../shared/session-review.js";
import type { SessionSummary, Workspace } from "./types.js";

export interface LiveAgent {
  workspace_path: string;
  session_path: string;
  session_id: string;
  residency: string;
  active_run_id?: string | null;
  pending_count?: number;
}

class InvalidTranscript extends Error {}

function publicText(content: unknown): string {
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.filter(part => part?.type === "text" && typeof part.text === "string")
    .map(part => part.text).join("\n") : "";
}

async function* records(file: FileHandle, valid: () => void) {
  for await (const line of file.readLines({ start: 0, autoClose: false })) {
    valid();
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    const { type, data } = event ?? {};
    if (typeof type === "string" && data && typeof data === "object" && !Array.isArray(data)) yield event;
  }
}

// A later checkout can abandon any earlier page. Resolve links on the same
// open descriptor before collecting excerpts, without retaining message bodies.
async function ancestry(file: FileHandle, valid: () => void) {
  const ids = new Map<string, number>(), parents = [0];
  let floor = 0, checkout: string | undefined;
  for await (const { id, type, data, parent_id } of records(file, valid)) {
    const seq = parents.length;
    if (type === "session/clear") { floor = seq; checkout = undefined; }
    if (type === "session/compaction" && data.checkout_event_id != null) {
      if (!id || !parent_id || data.checkout_event_id !== parent_id) throw new InvalidTranscript("Invalid checkout");
      checkout = id;
    }
    parents.push(parent_id == null ? seq - 1 : ids.get(parent_id) ?? -1);
    if (id) ids.set(id, ids.has(id) ? -1 : seq);
  }
  const visible = new Set<number>();
  let cursor = parents.length - 1;
  while (cursor > floor) {
    visible.add(cursor);
    cursor = parents[cursor];
  }
  if (cursor !== floor) throw new InvalidTranscript("Invalid transcript ancestry");
  return { visible, checkout };
}

// Match the store's normalized one-based sequence, including legacy events.
// Keep only locators and the requested page of excerpts. Never persist a text index.
async function scan(session: SessionSummary, live: LiveAgent | undefined, query: string | undefined,
  skip: number, valid: () => void) {
  const path = session.path;
  if (await realpath(path) !== path) throw new Error("Session path changed");
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile()) throw new InvalidTranscript("Invalid transcript");
    let seq = 0, generation = 0, origin: string | undefined, owner = "", archived = false;
    const matches: ReviewItem[] = [];
    const runs = new Map<string, ReviewItem>();
    const settled = new Set<string>();
    let legacy: ReviewItem | undefined;
    const interactions = new Map<string, ReviewItem>();
    let omitted = 0;
    const { visible, checkout } = await ancestry(file, valid);
    const admitted = new Set<string>();
    let activeRun: string | undefined;
    for await (const { id, type, data } of records(file, valid)) {
      seq++;
      if (type === "session/archive") archived = true;
      if (type === "session/start") {
        if (owner || typeof data.session_id !== "string" || !data.session_id) throw new InvalidTranscript();
        owner = data.session_id;
      }
      if (type === "session/clear" || type === "session/fork") {
        if (type === "session/clear") { generation = seq; matches.length = omitted = 0; }
        else {
          if (!owner || typeof data.session_id !== "string" || !data.session_id ||
              (data.parent_session_id != null && data.parent_session_id !== owner)) throw new InvalidTranscript("Invalid fork owner");
          owner = data.session_id;
        }
        admitted.clear(); activeRun = undefined;
        origin = id;
        runs.clear(); settled.clear(); interactions.clear(); legacy = undefined;
        continue;
      }
      if (!owner || (data.session_id != null && data.session_id !== owner)) continue;
      const runId = data["run-id"] ?? data.run_id;
      if (data.run_id != null && data.run_id !== runId) continue;
      // Checkout may stop at the assistant message just before a durable
      // terminal. Reconcile that receipt only for a start on the visible path.
      // A hidden start cannot introduce a run or reuse an admitted identity.
      const terminal = ["agent/run/end", "agent.run/end", "agent/aborted"].includes(type);
      if (!visible.has(seq)) {
        if (type === "agent/run/start") admitted.delete(runId);
        if (query || !terminal || !admitted.has(runId)) continue;
      }
      if (type === "agent/run/start" && typeof runId === "string" && runId) {
        admitted.add(runId);
        activeRun = runId;
      }
      if (terminal && activeRun === runId) activeRun = undefined;
      if (type === "message" && runId != null && runId !== activeRun) continue;
      if (query && type !== "message") continue;
      const locator = { sessionId: session.id, workspaceId: session.workspaceId, name: session.name || session.id,
        eventCount: session.eventCount, generation, eventId: typeof id === "string" ? id : "", seq };
      if (query) {
        const message = data.message;
        if (!locator.eventId || message?.["context-summary"] || !["user","assistant"].includes(message?.role)) continue;
        const text = publicText(message.content);
        const index = text.toLowerCase().indexOf(query);
        if (index < 0) continue;
        const start = Math.max(0,index - 36);
        const match = { ...locator, state: message.role, excerpt: text.slice(start, index + query.length + 48) };
        // Ring buffer avoids shifting thousands of rows on deep pages.
        if (matches.length < skip + 21) matches.push(match);
        else { matches[omitted % matches.length] = match; omitted++; }
        continue;
      }
      if (type === "interaction/request" && typeof data.id === "string")
        interactions.set(data.id, { ...locator, state: "approval" });
      if (type === "interaction/resolved") interactions.delete(data.id);
      if (typeof runId !== "string" || !runId) {
        if (["agent/run/start","agent/run/end","tool/call","agent/aborted"].includes(type))
          legacy = type === "agent/aborted" || ["completed","cancelled","canceled"].includes(data.status)
            ? undefined : { ...locator, state: "unknown" };
        continue;
      }
      if (type === "agent/run/start" && !settled.has(runId)) {
        // A proxy can remain resident while its child is restarting. Without
        // a matching fresh summary the durable run has lost live contact.
        const state = live?.active_run_id === runId ? (live.pending_count ? "approval" : "running") : "offline";
        runs.set(runId, { ...locator, runId, state });
      }
      // A terminal alone cannot establish ownership after a clear or fork.
      if ((generation || origin || checkout) && !admitted.has(runId)) continue;
      if (type === "agent/aborted") { runs.delete(runId); settled.add(runId); }
      if (type === "agent/run/end" || type === "agent.run/end") {
        const arbitration = data.status === "uncertain" && (data["host-arbitrated"] || data.host_arbitrated);
        if (settled.has(runId) && !arbitration) continue;
        settled.add(runId);
        if (["completed","cancelled","canceled"].includes(data.status)) runs.delete(runId);
        else runs.set(runId, { ...locator, runId, state: data.status === "uncertain" || data.status === "failed" ? data.status : "unknown" });
      }
    }
    const after = await lstat(path, { bigint: true });
    if (after.dev !== before.dev || after.ino !== before.ino || after.ctimeNs !== before.ctimeNs
      || await realpath(path) !== path) throw new Error("Session changed during review");
    if (archived || owner !== session.id) return { count: 0, items: [] };
    // Direct commands may wait for approval outside a model run. A historical
    // request alone never proves that a live decision can still be submitted.
    if (live?.pending_count && !live.active_run_id && interactions.size)
      legacy = [...interactions.values()].at(-1);
    const pivot = omitted ? omitted % matches.length : 0;
    const rows = query ? [...matches.slice(pivot), ...matches.slice(0, pivot)] : [...runs.values(), ...(legacy ? [legacy] : [])];
    return { count: rows.length + omitted, items: rows.reverse().slice(skip,skip + 21).map(row => ({ ...row, origin, checkout })) };
  } finally { await file.close(); }
}

export async function reviewSessions(workspace: Workspace, sessions: SessionSummary[], agents: LiveAgent[] | null,
  query: string | undefined, offset: number, valid: () => void): Promise<ReviewPage> {
  const items: ReviewItem[] = [];
  let skip = offset, incomplete = false;
  for (const session of sessions) {
    valid();
    const live = agents?.find(agent => agent.workspace_path === workspace.path && agent.session_path === session.path
      && agent.session_id === session.id && agent.residency === "resident");
    let page;
    try { page = await scan(session, live, query, skip, valid); }
    catch (error) {
      // Discard this entire file, including any excerpts before the bad edge.
      // Never swallow a workspace lease failure or return the offending path.
      valid();
      if (!(error instanceof InvalidTranscript)) throw error;
      incomplete = true;
      continue;
    }
    skip = Math.max(0, skip - page.count);
    items.push(...page.items);
    if (items.length > 20) break;
  }
  valid();
  return { items: items.slice(0,20), next: items.length > 20 ? offset + 20 : null, disconnected: agents === null,
    ...(incomplete ? { incomplete: true } : {}) };
}
