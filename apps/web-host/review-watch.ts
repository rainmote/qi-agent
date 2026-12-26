import { randomUUID } from "node:crypto";
import { watch } from "node:fs";
import type { ServerResponse } from "node:http";
import { basename, dirname } from "node:path";
import type { WorkspaceRegistry } from "./workspaces.js";
import type { AgentWorker } from "./worker.js";

// No bearer token or discussion body is retained in the registry.
type Scope = { workspace: string; session: string; repository: string };
type Display = Scope & { authorization: string; watch: string; nonce: string };
type Revision = { number: number; base: string; head: string; authorization: string };

export class ReviewWatches {
  // A Host has one configured GitHub grant. Any observed access denial
  // retires both pending reads and already visible snapshots on all tabs.
  private epoch = randomUUID();
  private invalidations = new Set<() => void>();

  get platformEpoch() { return this.epoch; }

  deny() {
    this.epoch = randomUUID();
    this.tickets.clear();
    for (const revoke of this.invalidations) revoke();
  }

  private tickets = new Map<string, Revision>();
  private challenges = new Map<string, string>();
  private permits = new Map<string, (input: Display) => Promise<void>>();

  // Only an explicit manual read may schedule one additional metadata GET.
  // Keep no discussion text, path, token or transport closure in this map.
  issue({ number, base, head, authorization }: Revision) {
    if (this.tickets.size >= 64) throw new Error("Too many pending reviews");
    const id = randomUUID();
    this.tickets.set(id, { number, base, head, authorization });
    setTimeout(() => this.tickets.delete(id), 15_000).unref();
    return id;
  }

  take(id: string, authorization: string) {
    const revision = this.tickets.get(id);
    if (!revision || revision.authorization !== authorization) throw new Error("Invalid review ticket");
    this.tickets.delete(id);
    return revision;
  }

  confirm(id: string, authorization: string) {
    this.check(id, authorization);
    if (!this.permits.has(id)) return;
    const nonce = randomUUID();
    this.challenges.set(id, nonce);
    return nonce;
  }

  async display(workspace: string, input: Record<string, unknown>) {
    const { session, repository, authorization, watch, nonce } = input;
    if (typeof session !== "string" || typeof repository !== "string" || typeof authorization !== "string"
      || typeof watch !== "string" || typeof nonce !== "string" || !/^[a-f0-9-]{36}$/.test(nonce))
      throw new Error("Invalid review display request");
    // A retired watch already has a terminal event in flight. Never send an
    // out-of-band authorization on the command connection.
    await this.permits.get(watch)?.({ workspace, session, repository, authorization, watch, nonce });
  }

  private active = new Map<string, string>();

  check(id: string, authorization: string) {
    if (this.active.get(id) !== authorization) throw new Error("Review subscription expired");
  }

  async subscribe(response: ServerResponse, authorization: string, paths: string[],
    workspaces: WorkspaceRegistry, roots: string[], workers: AgentWorker[], verify: () => Promise<void>,
    scope?: Scope, recheck?: () => Promise<void>) {
    if (response.destroyed || this.active.size >= 32) throw new Error("Review subscription unavailable");
    const id = randomUUID();
    const cleanup: (() => void)[] = [];
    let closed = false;
    const revoke = () => {
      if (closed) return;
      closed = true;
      this.active.delete(id);
      this.permits.delete(id);
      this.challenges.delete(id);
      for (const release of cleanup) release();
      if (!response.destroyed) {
        if (!response.headersSent) response.writeHead(403);
        response.end("event: revoked\ndata: {}\n\n");
      }
    };
    response.once("close", revoke);
    try {
      this.active.set(id, authorization);
      this.invalidations.add(revoke);
      cleanup.push(() => this.invalidations.delete(revoke));
      cleanup.push(workspaces.onRevoke(async root => { if (roots.includes(root)) revoke(); }));
      for (const worker of new Set(workers)) {
        worker.once("exit", revoke);
        worker.once("reset", revoke);
        cleanup.push(() => { worker.off("exit", revoke); worker.off("reset", revoke); });
      }
      // The file watch covers writes and chmod. Its directory also covers
      // atomic rename/replacement even if the old inode stays open.
      for (const path of new Set(paths)) {
        const file = watch(path, revoke).on("error", revoke);
        cleanup.push(() => file.close());
        const parent = watch(dirname(path), (_, name) => {
          if (!name || name === basename(path)) revoke();
        }).on("error", revoke);
        cleanup.push(() => parent.close());
      }
      const timer = setTimeout(revoke, 15_000);
      cleanup.push(() => clearTimeout(timer));
      // Close the validation-to-registration gap before acknowledging readiness.
      await verify();
      if (closed) return;
      if (scope) this.permits.set(id, async input => {
        if (this.challenges.get(id) !== input.nonce || input.workspace !== scope.workspace || input.session !== scope.session ||
          input.repository !== scope.repository || input.authorization !== authorization)
          throw new Error("Invalid review scope");
        this.permits.delete(id); // consume before the first await
        this.challenges.delete(id);
        try {
          await verify();
          if (closed || response.destroyed) return revoke();
          if (recheck) {
            await recheck();
            await verify();
          }
          if (closed || response.destroyed) return revoke();
          this.check(id, authorization);
          response.write(`event: display\ndata: ${JSON.stringify({ id, authorization, nonce: input.nonce })}\n\n`);
        } catch { revoke(); }
      });
      response.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no" });
      response.write(`event: grant\ndata: ${JSON.stringify({ id, authorization })}\n\n`);
    } catch { revoke(); }
  }
}
