import type { Catalog, SessionIdentity } from "./session-directory";
import type { ProviderReloadResult, ProviderReloadSelector } from "./types";

type Identity = { workspaceId?: string; sessionId: string };
export const reloadKey = ({ workspaceId, sessionId }: Identity) => JSON.stringify([workspaceId, sessionId]);
const valid = (id: string) => typeof id === "string" && id.length <= 256 && id.trim().length > 0;

export function reloadSelectors(report: ProviderReloadResult, catalogs?: Catalog[]) {
  const targets = new Map<string, ProviderReloadSelector>();
  const counts = new Map<string, number>();
  for (const id of report.applied) counts.set(id, 1);
  for (const row of report.appliedTargets ?? []) counts.set(row.sessionId, 1);
  for (const { sessionId } of report.failures) counts.set(sessionId, (counts.get(sessionId) || 0) + 1);
  const matches = new Map<string, number>();
  if (catalogs?.every(c => c.state === "ready") && report.failures.some(f => f.workspaceId === undefined)) {
    for (const catalog of catalogs) for (const { id } of catalog.sessions) {
      if (counts.has(id)) matches.set(id, (matches.get(id) || 0) + 1);
    }
  }
  for (const failure of report.failures) {
    const { sessionId, workspaceId, code } = failure;
    if (code === "ambiguous_session" || !valid(sessionId)) continue;
    if (workspaceId !== undefined) {
      if (valid(workspaceId)) targets.set(reloadKey(failure), { workspaceId, sessionId });
      continue;
    }
    // Never fill a legacy failure from the selected project. A pending or
    // failed catalog can still hide a namesake, even if only one row is visible.
    if (counts.get(sessionId) !== 1 || (catalogs && matches.get(sessionId) !== 1)) continue;
    targets.set(reloadKey(failure), sessionId);
  }
  return [...targets.values()];
}

export function wasReloaded(report: ProviderReloadResult, session: SessionIdentity) {
  return report.appliedTargets?.some(t => t.workspaceId === session.workspaceId && t.sessionId === session.id)
    ?? (report.applied.includes(session.id) && !report.failures.some(f => f.sessionId === session.id));
}

export function mergeReload(previous: ProviderReloadResult, receipt: ProviderReloadResult,
  requested: ProviderReloadSelector[]): ProviderReloadResult {
  // Only an explicitly ID-only request may acquire a scope from the Host.
  // A scoped failure always needs a receipt for that exact pair.
  const legacy = new Set(requested.filter(item => typeof item === "string"));
  const keys = new Set(requested.map(item => reloadKey(typeof item === "string" ? { sessionId: item } : item)));
  const original = (row: Identity) => reloadKey(legacy.has(row.sessionId) ? { sessionId: row.sessionId } : row);
  const failures = new Map(receipt.failures.map(f => [original(f), f]));
  const successes = new Set<string>();
  const applied = [...previous.applied];
  const scoped = new Map(previous.appliedTargets?.map(t => [reloadKey(t), t]));
  for (const item of receipt.appliedTargets ?? receipt.applied) {
    const row = typeof item === "string" ? { sessionId: item } : item;
    const key = original(row);
    if (!keys.has(key) || failures.has(key) || successes.has(key)) continue;
    successes.add(key);
    if (typeof item !== "string") {
      if (scoped.has(reloadKey(item))) continue;
      scoped.set(reloadKey(item), item);
    }
    applied.push(row.sessionId);
  }
  const pending = new Set<string>();
  return { scope: previous.scope, applied,
    appliedTargets: previous.appliedTargets || receipt.appliedTargets ? [...scoped.values()] : undefined,
    failures: previous.failures.flatMap(f => {
      const key = reloadKey(f);
      if (!keys.has(key)) return [f];
      if (successes.has(key) || pending.has(key)) return [];
      pending.add(key);
      return [failures.get(key) ?? f];
    }),
    warnings: [...(previous.warnings || []).filter(w => !successes.has(reloadKey(w))),
      ...(receipt.warnings || []).filter(w => successes.has(original(w)))],
  };
}
