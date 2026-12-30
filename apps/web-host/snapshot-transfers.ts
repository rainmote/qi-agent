import type { WorkerMessage } from "./types.js";

// daemon.rs writes UTF-8 JSON in ~64 KiB chunks. Reserve the declared size
// across all connections, but never allocate from an untrusted frame count.
const MAX_BYTES = 128 * 1024 * 1024;
const HOST_BYTES = 2 * MAX_BYTES;
const MAX_TRANSFERS = 32;
const MAX_CHUNKS = 4096;
const TTL_MS = 30_000;
let hostReserved = 0;
let hostTransfers = 0;

interface Ownership {
  lastRequest: number;
  owner?: number;
}

interface Transfer extends Ownership {
  expectedBytes: number;
  expectedChunks: number;
  chunks: string[];
  bytes: number;
  ended: boolean;
  timer: NodeJS.Timeout;
}

export class SnapshotTransfers {
  #active = new Map<string, Transfer>();
  // Never evict an in-flight rejection. If the table fills, refuse further
  // ambiguous starts until the affected request window has drained.
  #errors = new Map<string, Ownership & { reason: string }>();
  #blockedThrough = 0;
  #expired = 0;
  #rejected = 0;

  get metrics() {
    let bytes = 0, reserved = 0;
    for (const transfer of this.#active.values()) {
      bytes += transfer.bytes;
      reserved += transfer.expectedBytes;
    }
    return { snapshotTransfers: this.#active.size, snapshotBytes: bytes,
      snapshotReservedBytes: reserved, hostSnapshotReservedBytes: hostReserved,
      snapshotExpired: this.#expired, snapshotRejected: this.#rejected,
      snapshotRejectionsHeld: this.#errors.size, snapshotAdmissionBlocked: this.#blockedThrough !== 0 };
  }

  receive(frame: WorkerMessage, lastRequest: number, owner?: number): void {
    const id = frame.transfer_id;
    if (!id || typeof id !== "string" || id.length > 128 || this.#errors.has(id)) return;
    const transfer = this.#active.get(id);
    if (!transfer && this.#blockedThrough && (!owner || owner <= this.#blockedThrough)) {
      if (!owner) this.#blockedThrough = lastRequest;
      return;
    }
    if (transfer && owner !== undefined && transfer.owner !== undefined && transfer.owner !== owner)
      return this.reject(id, "conflicting request id", transfer);
    if (frame.type === "snapshot.begin") {
      const ownership = { lastRequest, owner };
      if (transfer) return this.reject(id, "duplicate begin", transfer);
      const { bytes, chunks } = frame;
      if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 1 ||
          typeof chunks !== "number" || !Number.isSafeInteger(chunks) || chunks < 1 || chunks > bytes)
        return this.reject(id, "invalid size or chunk count", ownership);
      if (bytes > MAX_BYTES || chunks > MAX_CHUNKS)
        return this.reject(id, "transfer limit exceeded", ownership);
      if (hostReserved + bytes > HOST_BYTES || hostTransfers >= MAX_TRANSFERS)
        return this.reject(id, "host capacity exceeded", ownership);
      const timer = setTimeout(() => {
        this.#expired++;
        this.reject(id, "transfer expired", ownership);
      }, TTL_MS);
      timer.unref();
      this.#active.set(id, { ...ownership, expectedBytes: bytes, expectedChunks: chunks,
        chunks: [], bytes: 0, ended: false, timer });
      hostReserved += bytes;
      hostTransfers++;
      return;
    }
    if (!transfer) return this.reject(id, "missing begin", { lastRequest, owner });
    if (transfer.ended) return this.reject(id, "frame after end", transfer);
    if (frame.type === "snapshot.chunk") {
      // WorkerMessage.data normally describes events. A chunk carries raw text.
      const data: unknown = frame.data;
      if (frame.index !== transfer.chunks.length || frame.index >= transfer.expectedChunks ||
          typeof data !== "string" || !data.length)
        return this.reject(id, "invalid or out-of-order chunk", transfer);
      const size = Buffer.byteLength(data);
      if (transfer.bytes + size > transfer.expectedBytes)
        return this.reject(id, "declared byte limit exceeded", transfer);
      transfer.chunks.push(data);
      transfer.bytes += size;
      return;
    }
    if (transfer.chunks.length !== transfer.expectedChunks || transfer.bytes !== transfer.expectedBytes)
      return this.reject(id, "incomplete transfer", transfer);
    transfer.ended = true;
  }

  // The default v1 stream only names the request in the response. Untagged
  // frames can belong only to a snapshot-capable call already pending at begin.
  prune(pending?: ReadonlySet<number>): void {
    const oldest = pending?.values().next().value;
    const expired = ({ owner, lastRequest }: Ownership) => owner !== undefined
      ? !pending?.has(owner) : oldest === undefined || oldest > lastRequest;
    for (const [id, transfer] of this.#active) if (expired(transfer)) this.take(id);
    for (const [id, failure] of this.#errors) if (expired(failure)) this.#errors.delete(id);
    if (oldest === undefined || oldest > this.#blockedThrough) this.#blockedThrough = 0;
  }

  finish(result: unknown, request?: number, discard = false): unknown {
    if (!result || typeof result !== "object" || Array.isArray(result)) return result;
    const value = result as Record<string, unknown>;
    if (!Object.hasOwn(value, "snapshot_transfer_id")) return result;
    const id = value.snapshot_transfer_id;
    const ignored = discard || request === undefined;
    if (typeof id !== "string" || !id || id.length > 128) {
      if (ignored) return;
      throw new Error("Invalid snapshot transfer id");
    }
    const transfer = this.#active.get(id);
    // A foreign, stale or unrelated response must not consume a live owner's
    // payload or erase a rejection. Only prune retires rejection records.
    if (request === 0 || (transfer?.owner !== undefined && transfer.owner !== request)
        || (transfer && request !== undefined && request > transfer.lastRequest)) {
      if (ignored) return;
      throw new Error("Invalid qì agent snapshot request id");
    }
    this.take(id);
    if (ignored) return;
    if (!transfer?.ended) {
      const reason = this.#errors.get(id)?.reason ?? (this.#blockedThrough
        ? "rejection capacity exceeded" : "missing or incomplete transfer");
      throw new Error(`Invalid qì agent snapshot: ${reason}`);
    }
    let snapshot: unknown;
    try { snapshot = JSON.parse(transfer.chunks.join("")); }
    catch { throw new Error("Invalid qì agent snapshot JSON"); }
    const { snapshot_transfer_id: _, ...rest } = value;
    return Object.keys(rest).length ? { ...rest, snapshot } : snapshot;
  }

  private reject(id: string, reason: string, { lastRequest, owner }: Ownership): void {
    this.take(id);
    this.#rejected++;
    if (this.#errors.size < MAX_TRANSFERS) this.#errors.set(id, { reason, lastRequest, owner });
    else this.#blockedThrough = Math.max(this.#blockedThrough, lastRequest);
  }

  private take(id: string): Transfer | undefined {
    const transfer = this.#active.get(id);
    if (transfer) {
      clearTimeout(transfer.timer);
      this.#active.delete(id);
      hostReserved -= transfer.expectedBytes;
      hostTransfers--;
    }
    return transfer;
  }
}
