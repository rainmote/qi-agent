import type { DurableEvent } from "./types";

type Fact = Record<string, unknown> & { event_id: string; seq: number; at: string };
export interface HistoryBoundary {
  generation: number;
  checkout?: string | null;
  origin?: { id: string; seq: number } | null;
  head: number;
  before: number;
  more: boolean;
  totals: { turns: number; steps: number; calls: number; durationMs: number };
  runs: Fact[];
  jobs: Fact[];
  queues: Fact[];
  calls: (Fact & { declaration?: DurableEvent; invocation?: DurableEvent; start?: DurableEvent;
    receipt?: DurableEvent; result?: Fact; delivery?: Fact & { record?: DurableEvent } })[];
}
export interface HistoryPage { session_id: string; events: DurableEvent[]; history: HistoryBoundary }

// Only for the timeline builder. Boundary facts never enter durable IDs, export or counts.
export function boundaryEvents(history?: HistoryBoundary): DurableEvent[] {
  if (!history) return [];
  const rows: DurableEvent[] = [];
  function seed(type: string, fact: Fact, data: Record<string, unknown> = fact) {
    rows.push({ type, id: fact.event_id, at: fact.at, seq: fact.seq, data: { ...data, boundary: true } });
  }
  if (history.generation > 0 && history.generation < history.before)
    seed("session/clear", { event_id: "boundary-clear", seq: history.generation, at: "" });
  for (const run of history.runs) seed("agent/run/start", run);
  for (const job of history.jobs) if (job["job-id"]) seed("job/started", job);
  for (const item of history.queues) seed(item.state === "discarded" ? "queue/discarded" : "queue/added", item);
  for (const call of history.calls) {
    if (!call.proposed || call.result) seed("tool/call", call.proposed
      ? { ...call, event_id: JSON.stringify([call.event_id, call["call-id"]]) } : call);
    if (call.result) seed("tool/result", call.result, { ...call, ...call.result,
      repaired: call.delivery?.["source-result-event-id"] === call.result.event_id });
  }
  return rows.sort((a, b) => a.seq - b.seq);
}
