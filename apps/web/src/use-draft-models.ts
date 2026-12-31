import { useEffect, useMemo, useState } from "react";
import { api } from "./api";
import { availableChoice } from "./model-choice";
import type { ModelEntry, ProviderSettings, SessionSnapshot } from "./types";

// Draft IDs are menu keys only. prepareDraft resolves the pair against model.list
// before sending a worker ID to model.select.
export function draftCatalog(providers: ProviderSettings[], worker: SessionSnapshot["models"], pending: string | null) {
  const previous = worker?.providers.find(entry => entry.id === pending) || worker?.current || null;
  // A profile can have its own registry, distinct from the Web settings directory.
  if (previous && !previous.id.startsWith("draft/")
    && !providers.some(provider => provider.id === previous["settings-provider-id"])) return null;
  const entries: ModelEntry[] = providers.filter(provider => provider.authStatus === "configured").flatMap(provider =>
    provider.models.map(model => ({
      id: `draft/${provider.id}/${encodeURIComponent(model.id)}`,
      model: model.id, "display-name": model.name,
      "settings-provider-id": provider.id, "provider-name": provider.name,
      "thinking-levels": model.thinkingLevels, "thinking-level": model.defaultThinkingLevel,
    })));
  // Preserve an explicit choice and the standard profile's configured defaults.
  const current = entries.find(entry => entry.id === pending) || availableChoice(entries, previous)
    || entries.find(entry => entry["settings-provider-id"] === "chatgpt")
    || entries.find(entry => entry["settings-provider-id"] === "openai") || entries[0];
  return { current: current ?? null, providers: entries };
}

export function useDraftModels(enabled: boolean, worker: SessionSnapshot["models"], pending: string | null) {
  const [providers, setProviders] = useState<ProviderSettings[] | null>(null);
  const [revision, setRevision] = useState(0);
  const [failed, setFailed] = useState(false);
  const refresh = () => setRevision(value => value + 1);
  useEffect(() => {
    setProviders(null); setFailed(false);
    if (!enabled) return;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 10_000);
    let current = true;
    void api.listProviders(controller.signal).then(result => {
      if (current) setProviders(result.providers);
    }).catch(() => { if (current) setFailed(true); }).finally(() => window.clearTimeout(timeout));
    return () => { current = false; controller.abort(); window.clearTimeout(timeout); };
  }, [enabled, revision]);

  const catalog = useMemo(() => enabled && providers ? draftCatalog(providers, worker, pending) : null,
    [enabled, providers, worker, pending]);
  return { catalog, refresh, failed: enabled && failed, loading: enabled && !providers && !failed,
    needsSetup: catalog?.providers.length === 0 };
}
