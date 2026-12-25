import type { DurableEvent } from "./types";
import type { Projection } from "./projection";
import { draftDisabledReason } from "./draft-recovery";

export interface ResendIdentity {
  session_id: string;
  generation: string;
  queue_id: string;
  confirmed: true;
}

export function matchesResend(value: unknown, identity: ResendIdentity) {
  const key = value as ResendIdentity | undefined;
  return key?.session_id === identity.session_id && key?.generation === identity.generation
    && key?.queue_id === identity.queue_id && key?.confirmed === true;
}

// Only a matching reservation and start prove admission. Neither proves success.
export function resendReceipt(events: readonly DurableEvent[], identity: ResendIdentity, origin?: string) {
  let fence = events.length - 1;
  while (fence >= 0 && !["session/clear", "session/fork"].includes(events[fence].type)) fence--;
  if ((events[fence]?.id ?? origin ?? "initial") !== identity.generation) return null;
  const records = events.slice(fence + 1).filter(e => ["queue/resend-pending", "agent/run/start"].includes(e.type)
    && (e.data.resend as ResendIdentity | undefined)?.queue_id === identity.queue_id
    && (e.data.resend as ResendIdentity).generation === identity.generation);
  if (!records.length) return null;
  const [claim, start] = records;
  const run = claim.data["run-id"];
  const request = (claim.data.resend as Record<string, unknown>).request_id;
  if (records.length === 2 && claim.type === "queue/resend-pending" && start.type === "agent/run/start"
    && records.every(e => matchesResend(e.data.resend, identity) && (e.data.session_id ?? identity.session_id) === identity.session_id)
    && claim.seq < start.seq && typeof run === "string" && run && run === start.data["run-id"]
    && typeof request === "string" && request && request === (start.data.resend as Record<string, unknown>).request_id)
    return { run };
  return { run: null };
}

export function resendSource(projection: Projection, event: DurableEvent) {
  if (draftDisabledReason(projection, event) || event.data.kind !== "follow-up" || typeof event.data.id !== "string") return null;
  const { events } = projection;
  let boundary = events.length - 1;
  while (boundary >= 0 && !["session/clear", "session/fork"].includes(events[boundary].type)) boundary--;
  const facts = events.slice(boundary + 1).filter(e => e.data.id === event.data.id
    && ["queue/added", "queue/discarded", "queue/consumed"].includes(e.type));
  if (facts.length !== 2 || facts[0].type !== "queue/added" || facts[1] !== event
    || events.some(e => ["agent/run/end", "agent.run/end"].includes(e.type) && facts[0].seq < e.seq && e.seq < event.seq)
    || facts[0].data.kind !== "follow-up" || (facts[0].data.session_id ?? projection.sessionId) !== projection.sessionId) return null;
  const identity: ResendIdentity = { session_id: projection.sessionId, generation: events[boundary]?.id ?? projection.history?.origin?.id ?? "initial",
    queue_id: event.data.id, confirmed: true };
  return { identity, receipt: resendReceipt(events, identity, projection.history?.origin?.id) };
}
