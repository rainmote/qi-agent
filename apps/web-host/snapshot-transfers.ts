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

interface Transfer {
  lastRequest: number;
  expectedBytes: number;
  expectedChunks: number;
  chunks: string[];
  bytes: number;
  ended: boolean;
  timer: NodeJS.Timeout;
}

export class SnapshotTransfers {
  #active = new Map<string, Transfer>();
  // Only compact reasons survive a rejected transfer, until its response or
  // the last pending call. Never retain a frame, payload or unbounded key.
  #errors = new Map<string, string>();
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
      snapshotExpired: this.#expired, snapshotRejected: this.#rejected };
  }

  receive(frame: WorkerMessage, lastRequest: number): void {
    const id = frame.transfer_id;
    if (!id || typeof id !== "string" || id.length > 128 || this.#errors.has(id)) return;
    const transfer = this.#active.get(id);
    if (frame.type === "snapshot.begin") {
      if (transfer) return this.reject(id, "duplicate begin");
      const { bytes, chunks } = frame;
      if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 1 ||
          typeof chunks !== "number" || !Number.isSafeInteger(chunks) || chunks < 1 || chunks > bytes)
        return this.reject(id, "invalid size or chunk count");
      if (bytes > MAX_BYTES || chunks > MAX_CHUNKS)
        return this.reject(id, "transfer limit exceeded");
      if (hostReserved + bytes > HOST_BYTES || hostTransfers >= MAX_TRANSFERS)
        return this.reject(id, "host capacity exceeded");
      const timer = setTimeout(() => {
        this.#expired++;
        this.reject(id, "transfer expired");
      }, TTL_MS);
      timer.unref();
      this.#active.set(id, { lastRequest, expectedBytes: bytes, expectedChunks: chunks,
        chunks: [], bytes: 0, ended: false, timer });
      hostReserved += bytes;
      hostTransfers++;
      return;
    }
    if (!transfer) return this.reject(id, "missing begin");
    if (transfer.ended) return this.reject(id, "frame after end");
    if (frame.type === "snapshot.chunk") {
      // WorkerMessage.data normally describes events. A chunk carries raw text.
      const data: unknown = frame.data;
      if (frame.index !== transfer.chunks.length || frame.index >= transfer.expectedChunks ||
          typeof data !== "string" || !data.length)
        return this.reject(id, "invalid or out-of-order chunk");
      const size = Buffer.byteLength(data);
      if (transfer.bytes + size > transfer.expectedBytes)
        return this.reject(id, "declared byte limit exceeded");
      transfer.chunks.push(data);
      transfer.bytes += size;
      return;
    }
    if (transfer.chunks.length !== transfer.expectedChunks || transfer.bytes !== transfer.expectedBytes)
      return this.reject(id, "incomplete transfer");
    transfer.ended = true;
  }

  // Protocol v1 only associates a transfer with a request in the response.
  // Never discard a concurrent caller's snapshot just because one RPC timed out.
  prune(oldestRequest?: number): void {
    for (const [id, transfer] of this.#active) {
      if (oldestRequest === undefined || transfer.lastRequest < oldestRequest) this.take(id);
    }
    if (oldestRequest === undefined) this.#errors.clear();
  }

  finish(result: unknown, request?: number): unknown {
    if (!result || typeof result !== "object" || Array.isArray(result)) return result;
    const value = result as Record<string, unknown>;
    if (!Object.hasOwn(value, "snapshot_transfer_id")) return result;
    const id = value.snapshot_transfer_id;
    if (typeof id !== "string" || !id || id.length > 128) {
      if (request === undefined) return;
      throw new Error("Invalid snapshot transfer id");
    }
    const transfer = this.take(id);
    const reason = this.#errors.get(id);
    this.#errors.delete(id);
    // Late or failed response: release the payload without joining or parsing it.
    if (request === undefined) return;
    if (!transfer?.ended || request > transfer.lastRequest)
      throw new Error(`Invalid qì agent snapshot: ${reason ?? "missing or incomplete transfer"}`);
    let snapshot: unknown;
    try { snapshot = JSON.parse(transfer.chunks.join("")); }
    catch { throw new Error("Invalid qì agent snapshot JSON"); }
    const { snapshot_transfer_id: _, ...rest } = value;
    return Object.keys(rest).length ? { ...rest, snapshot } : snapshot;
  }

  private reject(id: string, reason: string): void {
    this.take(id);
    this.#rejected++;
    if (this.#errors.size >= MAX_TRANSFERS) this.#errors.delete(this.#errors.keys().next().value!);
    this.#errors.set(id, reason);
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
