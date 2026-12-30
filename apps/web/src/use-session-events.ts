import { useCallback, useEffect, useEffectEvent, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import { api } from "./api";
import { applyHostEvent, type Projection } from "./projection";
import type { RequestScope } from "./request-scope";
import { sameSession, type SessionIdentity } from "./session-directory";
import type { HostEvent, SessionSnapshot, SessionSummary } from "./types";
import type { useSessionRuntime } from "./use-session-runtime";

// An approval can arrive in the gap between an SSE callback and React's next
// render. Apply each update once and let dispatch inspect that same projection.
export function useSessionProjection() {
  const [projection, publish] = useState<Projection | null>(null);
  const live = useRef<Projection | null>(null);
  const setProjection = useCallback<Dispatch<SetStateAction<Projection | null>>>(change => {
    live.current = typeof change === "function" ? change(live.current) : change;
    publish(live.current);
  }, []);
  return { projection, setProjection, live };
}

type Subscription = {
  session: SessionSummary | null;
  active: RefObject<SessionIdentity | null>;
  view: RequestScope;
  revision: number;
  cursor?: string;
  runtime: ReturnType<typeof useSessionRuntime>;
  setProjection: Dispatch<SetStateAction<Projection | null>>;
  acceptSnapshot: (snapshot: SessionSnapshot) => void;
  onRename: (session: SessionSummary) => void;
  onClear: () => void;
  flashNotice: (message: string, timeout: number) => void;
};

export function useSessionEvents({ session, active, view, revision, cursor, runtime, setProjection,
  acceptSnapshot, onRename, onClear, flashNotice }: Subscription) {
  const [connected, setConnected] = useState(false);
  // The latest callbacks may change as the editor or session title changes.
  // Only a confirmed open owns a new stream and its opening cursor.
  const receive = useEffectEvent((event: HostEvent) => {
    if (!session) return;
    setProjection(current => current && applyHostEvent(current, event));
    if (event.durable && event.event === "session/name" && typeof event.data?.name === "string") {
      onRename({ ...session, name: event.data.name });
    }
    if (event.durable && event.event === "session/clear") {
      runtime.clearChildren();
      onClear();
    }
    if (event.event?.startsWith("subagent/")) void runtime.loadChildren(session).catch(() => undefined);
    if (event.event === "agent/state" && event.data?.phase === "idle") void runtime.loadRuntime(session).catch(() => undefined);
    if (event.durable && ["message", "context/snapshot", "session/compaction", "session/clear"].includes(event.event || "")) {
      void runtime.loadContext(session).catch(() => undefined);
    }
  });
  const snapshot = useEffectEvent((value: SessionSnapshot) => acceptSnapshot(value));
  const warn = useEffectEvent((message: string) => flashNotice(message, 12_000));
  const id = session?.id, workspaceId = session?.workspaceId;
  useEffect(() => {
    setConnected(false);
    if (!id || !workspaceId) return;
    const identity = { id, workspaceId };
    const ownsView = view.capture();
    let disposed = false;
    const current = () => !disposed && ownsView() && sameSession(active.current, identity);
    const close = api.events(id,
      event => { if (current()) receive(event); },
      status => { if (current()) setConnected(status); },
      value => { if (current() && value.session_id === id) snapshot(value); },
      message => { if (current()) warn(message); }, cursor, workspaceId);
    return () => { disposed = true; close(); };
  }, [active, id, workspaceId, view, revision, cursor]);
  return !!session && connected;
}
