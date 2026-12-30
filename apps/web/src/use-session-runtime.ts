import { useCallback, useRef, useState, type RefObject } from "react";
import { api } from "./api";
import { RequestScope } from "./request-scope";
import { sameSession, type SessionIdentity } from "./session-directory";
import type { ContextStatus, PolicyStatus, RuntimeStatus, SubagentStatus } from "./types";

// Workers predating policy.status still use agent.edn's shipped :allow default.
const fallbackPolicy: PolicyStatus = { mode: "allow", modes: [
  { id: "deny", label: "Read Only" }, { id: "ask", label: "Workspace Write" }, { id: "allow", label: "Full Access" },
] };

// Idle reads may fill a gap, but only a message refresh or snapshot can
// supersede an authoritative read. Two fills still prefer the newer request.
export class ContextReads extends RequestScope {
  private readonly fills = new RequestScope();
  begin(fillMissing: boolean) {
    if (!fillMissing) return this.advance();
    const unchanged = this.capture(), latest = this.fills.advance();
    return () => unchanged() && latest();
  }
}

export function useSessionRuntime(active: RefObject<SessionIdentity | null>, viewScope: RequestScope) {
  const [runtime, setRuntime] = useState<RuntimeStatus | null>(null);
  const [policy, setPolicy] = useState<PolicyStatus | null>(null);
  const [pendingPolicy, setPendingPolicy] = useState<PolicyStatus["mode"] | null>(null);
  const [contextStatus, setContext] = useState<ContextStatus | null>(null);
  const [subagents, setSubagents] = useState<SubagentStatus | null>(null);
  const policyScope = useRef(new RequestScope()).current;
  const runtimeScope = useRef(new RequestScope()).current;
  const contextScope = useRef(new ContextReads()).current;
  const childScope = useRef(new RequestScope()).current;

  // Do not let a continuation from another view invalidate a newer read. Even
  // when IDs match again, the view that originated the read must still exist.
  const begin = useCallback((session: SessionIdentity, start: () => () => boolean) => {
    if (!sameSession(active.current, session)) return;
    const view = viewScope.capture(), latest = start();
    return () => view() && latest() && sameSession(active.current, session);
  }, [active, viewScope]);

  const clearChildren = useCallback(() => {
    childScope.advance(); setSubagents(null);
  }, [childScope]);
  const applyContext = useCallback((status: ContextStatus | null) => {
    contextScope.advance(); setContext(status);
  }, [contextScope]);
  const loadContext = useCallback(async (session: SessionIdentity, fillMissing = false) => {
    const current = begin(session, () => contextScope.begin(fillMissing));
    if (!current) return;
    const value = await api.rpc<ContextStatus | null>(session.id, "context.status", {}, session.workspaceId);
    if (current()) setContext(previous => fillMissing && previous ? previous : value);
  }, [begin, contextScope]);
  const loadChildren = useCallback(async (session: SessionIdentity) => {
    const current = begin(session, () => childScope.advance());
    if (!current) return;
    const children = await api.rpc<SubagentStatus>(session.id, "subagent.status", {}, session.workspaceId);
    if (current()) setSubagents(children);
  }, [begin, childScope]);
  const loadRuntime = useCallback(async (session: SessionIdentity) => {
    const current = begin(session, () => runtimeScope.advance());
    if (!current) return;
    const policyCurrent = policyScope.capture();
    const { id, workspaceId } = session;
    // Publish each resource as it arrives. A slow child list cannot stall policy or context.
    await Promise.all([
      api.rpc<RuntimeStatus>(id, "runtime.status", {}, workspaceId).then(value => { if (current()) setRuntime(value); }),
      api.rpc<PolicyStatus>(id, "policy.status", {}, workspaceId).catch(() => fallbackPolicy)
        .then(value => { if (current() && policyCurrent()) setPolicy(value); }),
      loadChildren(session), loadContext(session, true).catch(() => undefined),
    ]);
  }, [begin, runtimeScope, policyScope, loadChildren, loadContext]);

  return { runtime, setRuntime, policy, setPolicy, pendingPolicy, setPendingPolicy, policyScope,
    contextStatus, contextScope, applyContext, subagents, clearChildren, loadRuntime, loadContext, loadChildren };
}
