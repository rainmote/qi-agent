import type { AgentWorker } from "./worker.js";
import type { HostEvent } from "./types.js";
import type { WorkspaceFiles, TurnExecution } from "./workspace-files.js";
import { createHash } from "node:crypto";

export const snapshotTurnId = (sessionId: string, commandId: string): string =>
  createHash("sha256").update(JSON.stringify([sessionId, commandId])).digest("hex");

/** Holds the event subscription through disconnects of the browser, and deduplicates command retries. */
export class TurnFiles {
  private active = new Map<string, {
    worker: AgentWorker;
    prepare: (check?: () => Promise<void>) => Promise<void>;
    admit: (result: unknown) => void;
    finish: (aborted: boolean) => Promise<void>;
    discard: () => Promise<void>;
  }>();
  constructor(private files: WorkspaceFiles) {}
  async begin(worker: AgentWorker, workspaceId: string, sessionId: string, commandId: string,
    check?: () => Promise<void>): Promise<void> {
    const turnId = snapshotTurnId(sessionId, commandId);
    const key = `${workspaceId}:${turnId}`;
    const existing = this.active.get(key);
    if (existing) {
      if (existing.worker !== worker) throw new Error("Turn belongs to an earlier connection, check its receipt");
      return existing.prepare(check);
    }
    // Register before awaiting the snapshot so concurrent retries cannot attach two listeners.
    let started!: Promise<boolean>;
    let rollback: (() => Promise<void>) | undefined;
    let waiting = 0, dispatched = false;
    let finished: Promise<void> | undefined;
    let release: (() => void) | undefined;
    let requestId: string | undefined;
    const early = new Map<string, HostEvent>();
    const cleanup = () => {
      worker.off("event", onEvent); worker.off("exit", onExit); worker.off("reset", onExit);
      release?.(); release = undefined;
      if (this.active.get(key)?.prepare === prepare) this.active.delete(key);
    };
    const finish = (aborted: boolean, execution?: TurnExecution): Promise<void> => finished ||= (async () => {
      try { await started; await this.files.finishTurn(workspaceId, turnId, { aborted, execution }); await this.files.recordSessionTurn(workspaceId, sessionId, turnId); }
      finally { cleanup(); }
    })();
    const onEvent = (event: HostEvent) => {
      if (event.event !== "remote/run-result" || typeof event.data?.request_id !== "string") return;
      if (!requestId) { if (early.size >= 128) early.delete(early.keys().next().value!); early.set(event.data.request_id, event); return; }
      if (event.data.request_id !== requestId) return;
      const result = event.data.result as { aborted?: boolean; status?: string; reason?: string } | undefined;
      const error = event.data.error as { data?: { status?: string; reason?: string } } | undefined;
      const terminal = result || error?.data;
      const execution = terminal?.status && ["completed", "failed", "cancelled", "uncertain"].includes(terminal.status)
        ? { status: terminal.status as TurnExecution["status"], reason: terminal.reason } : undefined;
      void finish(event.data.ok !== true || result?.aborted === true, execution).catch(() => undefined);
    };
    const onExit = () => {
      if (dispatched) void finish(true, { status: "uncertain", reason: "worker-outcome-unconfirmed" }).catch(() => undefined);
    };
    // Each caller checks its own lease and connection. A rejected retry cannot
    // discard another caller's pending, admitted or uncertain command.
    let cancelling = false;
    const prepare = async (validate?: () => Promise<void>) => {
      if (cancelling) throw new Error("Turn preflight was cancelled");
      waiting++;
      try {
        await started;
        await validate?.();
        dispatched = true;
      } finally {
        if (--waiting === 0 && !dispatched && !finished) {
          cancelling = true;
          try { await rollback?.(); } finally { cleanup(); }
        }
      }
    };
    this.active.set(key, { worker, prepare, admit: result => {
      dispatched = true;
      const admission = result as { request_id?: unknown } | undefined;
      if (typeof admission?.request_id !== "string") { void finish(true).catch(() => undefined); return; }
      requestId = admission.request_id;
      const completed = early.get(requestId); early.clear(); if (completed) onEvent(completed);
    }, finish, discard: async () => { await started.catch(() => undefined); cleanup(); await this.files.discardTurn(workspaceId, turnId); } });
    started = this.files.beginTurn(workspaceId, turnId, sessionId, undo => { rollback = undo; }).then(created => {
      if (created === false) { cleanup(); return false; }
      release = worker.subscribeClient();
      worker.on("event", onEvent);
      worker.on("exit", onExit);
      worker.on("reset", onExit);
      return true;
    });
    return prepare(check);
  }
  admit(workspaceId: string, sessionId: string, commandId: string, result: unknown): void { this.active.get(`${workspaceId}:${snapshotTurnId(sessionId, commandId)}`)?.admit(result); }
  async reject(workspaceId: string, sessionId: string, commandId: string): Promise<void> { await this.active.get(`${workspaceId}:${snapshotTurnId(sessionId, commandId)}`)?.discard(); }
  async close(): Promise<void> { await Promise.allSettled([...this.active.values()].map(turn => turn.finish(true))); }
}
