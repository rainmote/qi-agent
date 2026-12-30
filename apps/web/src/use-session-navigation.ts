import { useCallback, useEffect, useLayoutEffect, useState } from "react";
import { api } from "./api";
import { uiText as t } from "./i18n";
import type { RequestScope } from "./request-scope";
import { readNavigation, sameSession, type Directory } from "./session-directory";
import type { SessionSnapshot, SessionSummary } from "./types";

export type NavigationMode = "push" | "replace" | "restore";

export function writeNavigation(workspaceId: string | null, sessionId: string | null, mode: NavigationMode) {
  if (!workspaceId || mode === "restore") return;
  const url = new URL(window.location.href);
  const route = new URLSearchParams({ workspace: workspaceId });
  if (sessionId) route.set("session", sessionId);
  url.hash = route.toString();
  if (url.href !== window.location.href) window.history[mode === "push" ? "pushState" : "replaceState"](null, "", url);
}

type Navigation = {
  directory: Directory | null;
  scope: RequestScope;
  applyOpen: (session: SessionSummary, snapshot: SessionSnapshot, cursor?: string, mode?: NavigationMode, fromDraft?: boolean) => void;
  applyDraft: (workspaceId: string | null, mode: NavigationMode) => void;
  setBusy: (value: boolean) => void;
  flashNotice: (message: string, timeout?: number) => void;
};
type Intent = { hash: string; mode: "replace" | "restore" };
type Opening = { session: SessionSummary; mode: NavigationMode; error?: string };

export function useSessionNavigation({ directory, scope, applyOpen, applyDraft, setBusy, flashNotice }: Navigation) {
  const [intent, setIntent] = useState<Intent | null>(() => ({ hash: window.location.hash, mode: "replace" }));
  const [opening, setOpening] = useState<Opening | null>(null);
  useLayoutEffect(() => {
    const restore = () => {
      scope.advance();
      setOpening(null);
      setBusy(false);
      setIntent({ hash: window.location.hash, mode: "restore" });
    };
    window.addEventListener("popstate", restore);
    if (intent && intent.hash !== window.location.hash) restore();
    return () => window.removeEventListener("popstate", restore);
  }, [scope, setBusy]);

  const resetSessionView = useCallback((id: string | null, mode: NavigationMode = "push") => {
    scope.advance();
    setIntent(null); setOpening(null);
    applyDraft(id, mode);
  }, [scope, applyDraft]);

  const acceptOpen = useCallback((...args: Parameters<Navigation["applyOpen"]>) => {
    applyOpen(...args);
    setIntent(null); setOpening(null);
  }, [applyOpen]);

  const openSession = useCallback(async (session: SessionSummary, mode: NavigationMode = "push") => {
    const current = scope.advance();
    const hash = window.location.hash;
    setIntent(null); setOpening({ session, mode });
    setBusy(true);
    try {
      const opened = await api.openSession(session.id, session.workspaceId);
      if (!current() || window.location.hash !== hash) return;
      if (!sameSession(opened.session, session) || opened.snapshot.session_id !== session.id) throw new Error(t("会话已不可用"));
      acceptOpen(opened.session, opened.snapshot, opened.eventCursor, mode);
    } catch (error) {
      if (current()) setOpening({ session, mode, error: error instanceof Error ? error.message : t("会话已不可用") });
    } finally { if (current()) setBusy(false); }
  }, [scope, setBusy, acceptOpen]);

  const route = directory && intent && readNavigation(directory, intent.hash);
  useEffect(() => {
    if (!intent || !route || route.pending || window.location.hash !== intent.hash) return;
    if (route.session) void openSession(route.session, intent.mode);
    else resetSessionView(route.workspaceId, route.missing ? "replace" : intent.mode);
    if (route.missing) flashNotice(t("历史位置中的会话或工作区已不可用，请重新选择。"), 8_000);
  }, [intent, route, openSession, resetSessionView, flashNotice]);

  return { acceptOpen, openSession, resetSessionView, requestedHash: intent?.hash ?? null,
    restoring: !!intent || (!!opening && opening.mode !== "push"),
    failedWorkspace: route?.failed ? route.workspaceId : null,
    openFailure: opening?.error ? { message: opening.error, retry: () => openSession(opening.session, opening.mode) } : null };
}
