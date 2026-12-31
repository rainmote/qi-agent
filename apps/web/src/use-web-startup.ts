import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api";
import { RequestScope } from "./request-scope";
import { nextCatalogRequests, readNavigation, registerSession, sessionDirectory, updateCatalog, type Catalog, type Directory } from "./session-directory";
import type { AgentPresetSummary, SessionSummary } from "./types";

export function selectablePresets(presets: AgentPresetSummary[]) {
  return presets.filter(preset => !preset.broken).sort((left, right) =>
    (left.order ?? Number.MAX_SAFE_INTEGER) - (right.order ?? Number.MAX_SAFE_INTEGER)
      || left.name.localeCompare(right.name, "zh-CN"));
}

export function defaultPresetId(presets: AgentPresetSummary[]) {
  return presets.find(preset => preset.id === "standard")?.id || presets[0]?.id || null;
}

// Navigation resets the explicit choice, not a default captured before discovery.
export function draftPresetId(presets: AgentPresetSummary[], choice: string) {
  return presets.some(p => p.id === choice) ? choice : defaultPresetId(presets) || "";
}

export function useWebStartup() {
  const [bootstrap, setBootstrap] = useState<Directory | null>(null);
  const [metadataFailed, setMetadataFailed] = useState(false);
  const [presets, setPresets] = useState<AgentPresetSummary[]>([]);
  const [presetChoice, setPendingPreset] = useState("");
  const pendingPreset = draftPresetId(presets, presetChoice);
  const [presetsFailed, setPresetsFailed] = useState(false);
  const metadataScope = useRef(new RequestScope());
  const presetScope = useRef(new RequestScope());
  const catalogScopes = useRef(new Map<string, RequestScope>());
  const catalogScope = useCallback((id: string) => {
    if (!catalogScopes.current.has(id)) catalogScopes.current.set(id, new RequestScope());
    return catalogScopes.current.get(id)!;
  }, []);

  const loadMetadata = useCallback(async () => {
    const current = metadataScope.current.advance();
    setMetadataFailed(false);
    try {
      const data = await api.bootstrap();
      if (!current()) return;
      for (const scope of catalogScopes.current.values()) scope.advance();
      catalogScopes.current.clear();
      setBootstrap(previous => sessionDirectory(data, previous));
      return data;
    } catch {
      if (current()) setMetadataFailed(true);
    }
  }, []);

  const loadPresets = useCallback(async () => {
    const current = presetScope.current.advance();
    setPresetsFailed(false);
    try {
      const available = selectablePresets(await api.listPresets());
      if (!current()) return;
      setPresets(available);
      setPresetsFailed(!available.length);
    } catch { if (current()) setPresetsFailed(true); }
  }, []);

  useEffect(() => {
    // Avoid issuing duplicate requests during StrictMode's setup/cleanup replay.
    let disposed = false;
    queueMicrotask(() => {
      if (!disposed) { void loadMetadata(); void loadPresets(); }
    });
    return () => {
      disposed = true;
      metadataScope.current.advance(); presetScope.current.advance();
      for (const scope of catalogScopes.current.values()) scope.advance();
    };
  }, [loadMetadata, loadPresets]);

  const refreshCatalog = useCallback(async (id: string) => {
    const current = catalogScope(id).advance();
    const apply = (update: (catalog: Catalog) => Catalog) => {
      if (current()) setBootstrap(data => data && updateCatalog(data, id, update));
    };
    apply(catalog => ({ ...catalog, state: "loading" }));
    try {
      const sessions = (await api.listSessions(id)).filter(session => session.workspaceId === id);
      apply(catalog => ({ ...catalog, sessions, state: "ready" }));
    } catch { apply(catalog => ({ ...catalog, state: "error" })); }
  }, [catalogScope]);

  const confirmSession = useCallback((session: SessionSummary) => {
    // A list requested before a create, fork or live rename must not erase it.
    catalogScope(session.workspaceId).advance();
    setBootstrap(data => data && registerSession(data, session));
  }, [catalogScope]);

  return { bootstrap, metadataFailed, loadMetadata, presets, pendingPreset, setPendingPreset, presetsFailed, loadPresets,
    refreshCatalog, confirmSession };
}

export function useCatalogQueue(bootstrap: Directory | null, requestedHash: string | null, workspaceId: string | null,
  refreshCatalog: (id: string) => Promise<void>) {
  useEffect(() => {
    if (!bootstrap) return;
    const priority = requestedHash === null ? workspaceId : readNavigation(bootstrap, requestedHash).workspaceId;
    for (const id of nextCatalogRequests(bootstrap, priority)) void refreshCatalog(id);
  }, [bootstrap, requestedHash, workspaceId, refreshCatalog]);
}
