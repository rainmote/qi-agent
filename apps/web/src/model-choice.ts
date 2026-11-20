import type { ModelEntry } from "./types";

const storageKey = "qi-agent.last-model";
const choiceFields = ["model", "provider", "display-name", "provider-name", "settings-provider-id"] as const;

export function isModelEntry(value: unknown): value is ModelEntry {
  return !!value && typeof value === "object" && "id" in value && typeof value.id === "string" && !!value.id;
}

export function modelLabel(entry: ModelEntry): string {
  const name = entry["display-name"] || entry.model;
  const provider = entry["provider-name"] || entry["settings-provider-id"] || (name ? entry.id : entry.provider);
  return provider ? `${provider} / ${name || entry.id}` : entry.id;
}

// A settings provider can expose several models. A profile can also reuse a
// registry ID for a different model. Match both parts against the live catalog.
export function availableChoice(entries: ModelEntry[], choice: ModelEntry | null): ModelEntry | undefined {
  if (!choice) return undefined;
  return entries.find(entry => (entry["settings-provider-id"] || entry.id) === (choice["settings-provider-id"] || choice.id)
    && (entry.model || entry.id) === (choice.model || choice.id));
}

export function readModelChoice(): ModelEntry | null {
  try {
    const entry = JSON.parse(localStorage.getItem(storageKey) || "null");
    if (!isModelEntry(entry)) return null;
    const choice: ModelEntry = { id: entry.id };
    for (const key of choiceFields) {
      if (entry[key] == null) continue;
      if (typeof entry[key] !== "string") return null;
      choice[key] = entry[key];
    }
    return choice;
  } catch { return null; }
}

export function saveModelChoice(entry: ModelEntry): void {
  localStorage.setItem(storageKey, JSON.stringify(entry, ["id", ...choiceFields]));
}
