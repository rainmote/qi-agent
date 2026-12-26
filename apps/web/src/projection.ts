import { boundaryEvents, type HistoryPage, type HistoryBoundary } from "./history";
import { appendTimeline, buildTimeline, type TimelineModel } from "./timeline-model";
import type { AgentState, DurableEvent, HostEvent, Interaction, SessionSnapshot } from "./types";
import { effectiveOutcome, runOutcome } from "./run-outcome";

// Sharding keeps immutable updates from copying a full session-sized Set on each event.
const INDEX_BUCKETS = 128;
function bucketFor(id: string): number {
  let hash = 2166136261;
  for (let i = 0; i < id.length; i++) hash = Math.imul(hash ^ id.charCodeAt(i), 16777619);
  return (hash >>> 0) % INDEX_BUCKETS;
}
export class EventIdIndex {
  private constructor(private readonly buckets: readonly ReadonlySet<string>[]) {}
  static from(events: readonly DurableEvent[]): EventIdIndex {
    const buckets = Array.from({ length: INDEX_BUCKETS }, () => new Set<string>());
    for (const event of events) buckets[bucketFor(event.id)].add(event.id);
    return new EventIdIndex(buckets);
  }
  has(id: string): boolean { return this.buckets[bucketFor(id)].has(id); }
  add(id: string): EventIdIndex {
    const slot = bucketFor(id);
    const buckets = [...this.buckets];
    buckets[slot] = new Set(buckets[slot]).add(id);
    return new EventIdIndex(buckets);
  }
}

export interface RunSummary { turns: number; steps: number; calls: number; durationMs: number }
function addSummary(summary: RunSummary, event: DurableEvent): RunSummary {
  const next = { ...summary };
  if (event.type === "message" && (event.data.message as { role?: string } | undefined)?.role === "user") next.turns++;
  if (event.type === "step/start") next.steps++;
  if (event.type === "tool/call") next.calls++;
  if (event.type === "tool/result") {
    const duration = event.data["duration-ms"] ?? event.data.duration_ms;
    if (typeof duration === "number" && Number.isFinite(duration)) next.durationMs += duration;
  }
  return next;
}

export interface Projection {
  sessionId: string;
  preferences?: SessionSnapshot["preferences"];
  history?: HistoryBoundary;
  jobSnapshot?: { jobs: Record<string, unknown>[]; through: number };
  events: DurableEvent[];
  eventIds: EventIdIndex;
  timeline: TimelineModel;
  summary: RunSummary;
  state: AgentState;
  interactions: Interaction[];
  liveTools: Record<string, Record<string, unknown>>;
  lastRunError: string | null;
  stateRevision: number | null;
  snapshotInteractionRevision: number | null;
  interactionRevisions: ReadonlyMap<string, number>;
  clearedRunIds: ReadonlySet<string>;
}

function clearedRunIds(events: readonly DurableEvent[], previous: ReadonlySet<string> = new Set()): Set<string> {
  const ids = new Set(previous);
  let clear = -1;
  events.forEach((event, index) => { if (event.type === "session/clear") clear = index; });
  for (let index = 0; index < clear; index++) {
    const id = events[index].data["run-id"] ?? events[index].data.run_id;
    if (typeof id === "string") ids.add(id);
  }
  return ids;
}

function clearedOutcome(event: DurableEvent, ids: ReadonlySet<string>): boolean {
  return (event.type === "agent/run/end" || event.type === "agent.run/end")
    && ids.has(String(event.data["run-id"] ?? event.data.run_id));
}

function runsAfterClear(events: readonly DurableEvent[]): ReadonlySet<string> {
  const ids = new Set<string>();
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event.type === "session/clear") break;
    const id = event.data["run-id"] ?? event.data.run_id;
    if (typeof id === "string") ids.add(id);
  }
  return ids;
}

function revision(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function withOutcome(projection: Projection, value: unknown): Projection {
  const incoming = runOutcome(value);
  if (!incoming) return projection;
  if (projection.clearedRunIds.has(incoming["run-id"])) {
    if (projection.state["last-outcome"]?.["run-id"] !== incoming["run-id"]) return projection;
    const { "last-outcome": _cleared, ...state } = projection.state;
    return { ...projection, state };
  }
  const existing = projection.timeline.rows.find(row => row.id === `outcome:${incoming["run-id"]}`);
  const outcome = effectiveOutcome(existing?.kind === "outcome" ? runOutcome(existing.event.data) : null, incoming);
  const timeline = appendTimeline(projection.timeline, { id: `outcome:${outcome["run-id"]}`,
    seq: 0, at: "", type: "agent/run/end", data: { ...outcome } });
  const activeRun = projection.state["run-id"];
  // A historical correction changes its row, not the latest run's summary.
  let latest = outcome;
  for (let index = timeline.rows.length - 1; index >= 0; index--) {
    const row = timeline.rows[index];
    if (row.kind === "outcome") { latest = runOutcome(row.event.data)!; break; }
  }
  const state = activeRun && activeRun !== outcome["run-id"] ? projection.state
    : { ...projection.state, "last-outcome": latest };
  return { ...projection, timeline, state,
    lastRunError: projection.lastRunError === outcome.error ? null : projection.lastRunError };
}

export function staleSnapshot(snapshot: SessionSnapshot, previous?: Projection | null) {
  if (!previous?.history || previous.sessionId !== snapshot.session_id) return false;
  const known = Math.max(previous.history.head, previous.events.at(-1)?.seq ?? 0);
  if (!snapshot.history) return (snapshot.events.at(-1)?.seq ?? 0) < known;
  return previous.history.generation > snapshot.history.generation ||
    (previous.history.generation === snapshot.history.generation && snapshot.history.head < known);
}

export function fromSnapshot(snapshot: SessionSnapshot, previous?: Projection | null): Projection {
  // A reset snapshot can overlap pages already read. Retain only a contiguous
  // prefix with a matching immutable event, never bridge an uncovered gap.
  if (previous && staleSnapshot(snapshot, previous)) return previous;
  if (previous?.history && previous.sessionId === snapshot.session_id && snapshot.history) {
    if (previous.history.generation === snapshot.history.generation
      && previous.history.before < snapshot.history.before
      && snapshot.events[0] && previous.eventIds.has(snapshot.events[0].id)) {
      snapshot = { ...snapshot, history: { ...previous.history, head: snapshot.history.head },
        events: [...previous.events.filter(event => event.seq < snapshot.history!.before), ...snapshot.events] };
    }
  }
  const seen = new Set<string>();
  const events = snapshot.events.filter((event) => {
    if (seen.has(event.id)) return false;
    seen.add(event.id);
    return true;
  }).sort((a, b) => a.seq - b.seq);
  const cleared = clearedRunIds(events);
  let clearedAt = -1;
  events.forEach((event, index) => { if (event.type === "session/clear") clearedAt = index; });
  const stateOutcome = runOutcome(snapshot.state["last-outcome"]);
  if (clearedAt >= 0 && stateOutcome && !runsAfterClear(events).has(stateOutcome["run-id"])) cleared.add(stateOutcome["run-id"]);
  const projection: Projection = {
    jobSnapshot: { jobs: snapshot.background_jobs ?? [], through: events.at(-1)?.seq ?? 0 },
    sessionId: snapshot.session_id, preferences: snapshot.preferences, history: snapshot.history, events,
    eventIds: EventIdIndex.from(events),
    timeline: buildTimeline([...boundaryEvents(snapshot.history), ...events.filter(event => !clearedOutcome(event, cleared))]),
    summary: events.reduce(addSummary, snapshot.history?.totals ?? { turns: 0, steps: 0, calls: 0, durationMs: 0 }),
    state: snapshot.state,
    interactions: snapshot.interactions || [],
    liveTools: {},
    lastRunError: null,
    stateRevision: revision(snapshot.state.revision),
    snapshotInteractionRevision: revision(snapshot.interactions_revision),
    interactionRevisions: new Map(),
    clearedRunIds: cleared,
  };
  const last = events.slice(clearedAt + 1).reverse().find(event => event.type === "agent/run/end");
  const restored = withOutcome(projection, snapshot.state["last-outcome"]);
  return withOutcome(restored, clearedAt >= 0 ? last?.data : snapshot.state["last-outcome"] ?? last?.data);
}

export function prependHistory(current: Projection, page: HistoryPage): Projection {
  const prior = current.history;
  if (!prior?.more || !page.history || current.sessionId !== page.session_id
    || prior.generation !== page.history.generation || page.events.length === 0 || page.events.length > 200
    || page.history.before + page.events.length !== prior.before
    || page.events.some((event, i) => event.seq !== page.history.before + i || current.eventIds.has(event.id))
    || new Set(page.events.map(event => event.id)).size !== page.events.length) return current;
  const events = [...page.events, ...current.events];
  const history = { ...page.history, head: prior.head };
  let timeline = buildTimeline([...boundaryEvents(history), ...events.filter(event => !clearedOutcome(event, current.clearedRunIds))]);
  for (const row of current.timeline.rows) if (row.kind === "outcome") timeline = appendTimeline(timeline, row.event);
  return { ...current, history, events, timeline, eventIds: EventIdIndex.from(events) };
}

export function applyHostEvent(projection: Projection, envelope: HostEvent): Projection {
  if (envelope.durable && envelope.event_id && typeof envelope.seq === "number" && Number.isFinite(envelope.seq)) {
    if (projection.eventIds.has(envelope.event_id)
      || (projection.history && envelope.seq < projection.history.before)) return projection;
    const event: DurableEvent = {
      id: envelope.event_id,
      seq: envelope.seq,
      at: envelope.at || new Date().toISOString(),
      type: envelope.event || "unknown",
      data: envelope.data || {},
    };
    const events = [...projection.events];
    const appending = !events.length || events[events.length - 1].seq <= event.seq;
    if (appending) events.push(event);
    else {
      // Insert after existing equal sequence values, preserving snapshot sort stability.
      let low = 0;
      let high = events.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (events[middle].seq <= event.seq) low = middle + 1;
        else high = middle;
      }
      events.splice(low, 0, event);
    }
    const cleared = !appending || event.type === "session/clear"
      ? clearedRunIds(events, projection.clearedRunIds) : projection.clearedRunIds;
    if (event.type === "session/clear") {
      const ids = cleared as Set<string>;
      const afterClear = runsAfterClear(events);
      const retire = (id: string) => { if (!afterClear.has(id)) ids.add(id); };
      for (const row of projection.timeline.rows) {
        if (row.kind === "outcome") retire(String(row.event.data["run-id"] ?? row.event.data.run_id));
      }
      const previous = runOutcome(projection.state["last-outcome"]);
      if (previous) retire(previous["run-id"]);
      if (projection.state["run-id"]) retire(projection.state["run-id"]!);
    }
    let timeline = appending ? (clearedOutcome(event, cleared) ? projection.timeline : appendTimeline(projection.timeline, event))
      : buildTimeline([...boundaryEvents(projection.history), ...events.filter(item => !clearedOutcome(item, cleared))]);
    if (!appending) for (const row of projection.timeline.rows) {
      if (row.kind === "outcome" && !clearedOutcome(row.event, cleared)) timeline = appendTimeline(timeline, row.event);
    }
    if (projection.history && event.type === "session/clear") {
      const retained = events.filter(item => item.seq >= event.seq);
      const history = { generation: event.seq, origin: { id: event.id, seq: event.seq }, before: event.seq, more: false, head: retained.at(-1)!.seq,
        totals: { turns: 0, steps: 0, calls: 0, durationMs: 0 }, queues: [], calls: [], jobs: [], runs: [] };
      return withOutcome({ ...projection, history, jobSnapshot: undefined, events: retained, eventIds: EventIdIndex.from(retained),
        timeline, clearedRunIds: cleared, summary: retained.reduce(addSummary, history.totals) }, projection.state["last-outcome"]);
    }
    const preferences = event.type === "session/preferences"
      ? event.data as SessionSnapshot["preferences"] : projection.preferences;
    const history = projection.history && { ...projection.history, head: Math.max(projection.history.head, event.seq) };
    if (history && appending && event.type === "session/compaction" && event.data.checkout_event_id)
      history.checkout = event.id;
    const next = { ...projection, history, jobSnapshot: event.type === "session/clear" ? undefined : projection.jobSnapshot, preferences, events, eventIds: projection.eventIds.add(event.id), timeline,
      clearedRunIds: cleared, summary: addSummary(projection.summary, event) };
    return event.type === "agent/run/end" || event.type === "agent.run/end" ? withOutcome(next, event.data)
      : event.type === "session/clear" ? withOutcome(next, next.state["last-outcome"]) : next;
  }
  if (envelope.event === "agent.run/end" || envelope.event === "agent/run/end") return withOutcome(projection, envelope.data);
  if (envelope.event === "agent/state") {
    const incomingRevision = revision(envelope.data?.revision);
    if (incomingRevision !== null && projection.stateRevision !== null && incomingRevision <= projection.stateRevision) return projection;
    const next = { ...projection, state: { phase: "idle", ...envelope.data } as unknown as AgentState,
      stateRevision: incomingRevision ?? projection.stateRevision };
    return withOutcome(next, envelope.data?.["last-outcome"]);
  }
  if (envelope.event === "interaction/request" || envelope.event === "interaction/resolved") {
    const incomingRevision = revision(envelope.data?.revision);
    const id = String(envelope.data?.id || "");
    const knownRevision = projection.interactionRevisions.get(id) ?? projection.snapshotInteractionRevision;
    if (incomingRevision !== null && knownRevision !== null && incomingRevision <= knownRevision) return projection;
    if (incomingRevision !== null) projection = { ...projection,
      interactionRevisions: new Map(projection.interactionRevisions).set(id, incomingRevision) };
  }
  if (envelope.event === "interaction/request") {
    const interaction = envelope.data as unknown as Interaction;
    return projection.interactions.some((entry) => entry.id === interaction.id)
      ? projection
      : { ...projection, interactions: [...projection.interactions, interaction] };
  }
  if (envelope.event === "interaction/resolved") {
    return {
      ...projection,
      interactions: projection.interactions.filter((entry) => entry.id !== envelope.data?.id),
    };
  }
  if (envelope.event === "tool.execution/update") {
    const callId = String(envelope.data?.["call-id"] || envelope.data?.call_id || "");
    return callId ? {
      ...projection,
      liveTools: { ...projection.liveTools, [callId]: envelope.data || {} },
    } : projection;
  }
  if (envelope.event === "remote/run-result" && envelope.data?.ok === false) {
    const error = envelope.data.error as { message?: string; data?: unknown } | undefined;
    if (runOutcome(error?.data)) return withOutcome(projection, error?.data);
    return { ...projection, lastRunError: error?.message || "Agent run failed" };
  }
  return projection;
}

export function visibleEvents(events: DurableEvent[]): DurableEvent[] {
  let start = 0;
  events.forEach((event, index) => {
    if (event.type === "session/clear") start = index + 1;
  });
  return events.slice(start).filter((event) => !event.type.startsWith("session/"));
}
