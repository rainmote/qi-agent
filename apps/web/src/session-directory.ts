import type { Bootstrap } from "./api";
import type { SessionSummary } from "./types";

export type SessionIdentity = Pick<SessionSummary, "workspaceId" | "id">;
export function sameSession(a?: SessionIdentity | null, b?: SessionIdentity | null) {
  return !!a && !!b && a.workspaceId === b.workspaceId && a.id === b.id;
}

export interface Catalog {
  workspaceId: string;
  sessions: SessionSummary[];
  state: "waiting" | "loading" | "ready" | "error";
}
export interface Directory extends Bootstrap { catalogs: Catalog[] }

export function sessionDirectory(data: Bootstrap, previous?: Directory | null): Directory {
  // Older hosts return complete catalogs. The progressive response has no
  // sessions at all, including for projects that have never had a conversation.
  const supplied = new Map(data.catalogs.map(catalog => [catalog.workspaceId, catalog.sessions]));
  const complete = data.catalogs.some(catalog => catalog.sessions.length > 0);
  const retained = new Map(previous?.catalogs.map(catalog => [catalog.workspaceId, catalog.sessions]));
  return { ...data, catalogs: data.workspaces.map(({ id }) => {
    const rows = complete && supplied.get(id);
    return { workspaceId: id, sessions: rows ? rows.filter(row => row.workspaceId === id) : retained.get(id) || [],
      state: rows ? "ready" : "waiting" };
  }) };
}

export function updateCatalog(directory: Directory, id: string, update: (catalog: Catalog) => Catalog): Directory {
  const catalog = directory.catalogs.find(entry => entry.workspaceId === id);
  if (!catalog) return directory;
  return { ...directory, catalogs: directory.catalogs.map(entry => entry === catalog ? update(entry) : entry) };
}

export function registerSession(directory: Directory, session: SessionSummary) {
  return updateCatalog(directory, session.workspaceId, catalog => ({ ...catalog,
    state: catalog.state === "loading" ? "waiting" : catalog.state,
    sessions: catalog.sessions.some(entry => sameSession(entry, session))
      ? catalog.sessions.map(entry => sameSession(entry, session) ? session : entry)
      : [session, ...catalog.sessions],
  }));
}

export function readNavigation(data: Directory, hash: string) {
  const route = new URLSearchParams(hash.replace(/^#/, ""));
  const requested = route.get("workspace");
  const allowed = (id: string | null) => data.workspaces.find(workspace => workspace.id === id)?.id;
  const workspaceId = allowed(requested) || allowed(data.activeWorkspaceId) || data.workspaces[0]?.id || null;
  const catalog = data.catalogs.find(entry => entry.workspaceId === workspaceId);
  const wanted = route.get("session");
  const explicitDraft = route.has("workspace") && !wanted;
  const foreign = requested !== null && requested !== workspaceId;
  const session = foreign || explicitDraft ? undefined : catalog?.sessions.find(entry =>
    entry.workspaceId === workspaceId && (!wanted || entry.id === wanted));
  const pending = !foreign && !explicitDraft && !session && !!catalog && catalog.state !== "ready";
  return { workspaceId, session, pending, failed: pending && catalog.state === "error",
    missing: foreign || (!!wanted && !pending && !session) };
}

// Leave capacity for the selected project's open, events and interactive RPCs.
// A change of route bypasses the background queue even when it is saturated.
export function nextCatalogRequests(data: Directory, priority: string | null) {
  const waiting = data.catalogs.filter(catalog => catalog.state === "waiting");
  if (priority && waiting.some(catalog => catalog.workspaceId === priority)) return [priority];
  const active = data.catalogs.filter(catalog => catalog.state === "loading").length;
  return waiting.slice(0, Math.max(0, 3 - active)).map(catalog => catalog.workspaceId);
}

export function visibleGroups(data: Directory, search: string, sort: "recent" | "name") {
  const needle = search.trim().toLocaleLowerCase();
  const catalogs = new Map(data.catalogs.map(catalog => [catalog.workspaceId, catalog]));
  return data.workspaces.map(workspace => {
    const catalog = catalogs.get(workspace.id)!;
    const sessions = catalog.sessions.filter(entry => !needle || `${entry.name || ""} ${entry.label || ""}`.toLocaleLowerCase().includes(needle));
    sessions.sort(sort === "name" ? (a, b) => String(a.name).localeCompare(String(b.name), "zh-CN")
      : (a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    return { workspace, sessions, state: catalog.state };
  }).filter(group => !needle || group.sessions.length || group.state !== "ready");
}
