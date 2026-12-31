import { constants, type BigIntStats } from "node:fs";
import { lstat, open, readdir, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { SessionSummary, Workspace } from "./types.js";
import { TranscriptWatches } from "./transcript-watches.js";

interface SessionMetadata {
  id: string | null;
  name: string | null;
  label: string | null;
  eventCount: number;
  messageCount: number;
  updatedAt: string | null;
}

interface Fingerprint {
  dev: bigint;
  ino: bigint;
  birthtimeNs: bigint;
  size: number;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

interface CatalogEntry {
  fingerprint: Fingerprint;
  metadata: SessionMetadata;
  visibleMetadata: SessionMetadata;
  pending: Buffer;
  prefix: Buffer;
  tail: Buffer;
  // The last complete start/fork can sit far from either end of a forked log.
  // null requires a full read because that identity record exceeded the bound.
  identityGuard?: { offset: number; bytes: Buffer } | null;
  workspaceId: string;
}

export interface CatalogStatistics {
  directoryReads: number;
  fullReads: number;
  incrementalReads: number;
  cacheHits: number;
  bytesRead: number;
  parsedLines: number;
  peakConcurrentReads: number;
}

const READ_CHUNK = 64 * 1024;
const APPEND_GUARD = 1024;
const LF = Buffer.from("\n");
const MAX_CHANGE_ROUNDS = 8;

function fingerprint(info: BigIntStats): Fingerprint {
  const size = Number(info.size);
  if (!Number.isSafeInteger(size)) throw new Error("Session file is too large to index");
  return {
    dev: info.dev, ino: info.ino, birthtimeNs: info.birthtimeNs, size,
    mtimeNs: info.mtimeNs, ctimeNs: info.ctimeNs,
  };
}

function sameFile(left: Fingerprint, right: Fingerprint): boolean {
  return left.dev === right.dev && left.ino === right.ino
    && left.birthtimeNs === right.birthtimeNs;
}

function sameVersion(left: Fingerprint, right: Fingerprint): boolean {
  return sameFile(left, right) && left.size === right.size
    && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

export const sessionKey = (workspaceId: string, id: string) => JSON.stringify([workspaceId, id]);

function sessionDirectories(workspace: Workspace) {
  return [".qi-agent", ".bb-agent"].map(name => join(workspace.path, name, "sessions"));
}

// Directory versions cover creation, rename and removal, including a legacy
// directory appearing after the last scan. Never follow a linked metadata root.
async function directoryVersion(directory: string): Promise<string> {
  try {
    const root = await lstat(dirname(directory), { bigint: true });
    if (!root.isDirectory()) return "linked-root";
    const info = await lstat(directory, { bigint: true });
    if (!info.isDirectory()) return "linked-directory";
    return [root.dev, root.ino, root.birthtimeNs, info.dev, info.ino, info.birthtimeNs,
      info.mtimeNs, info.ctimeNs, info.size].join(":");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
    throw error;
  }
}

async function directoryStamp(workspace: Workspace) {
  return (await Promise.all(sessionDirectories(workspace).map(directoryVersion))).join("|");
}

function emptyMetadata(): SessionMetadata {
  return { id: null, name: null, label: null, eventCount: 0, messageCount: 0, updatedAt: null };
}

/** An in-memory index of append-only transcripts. No worker or credentials are opened. */
export class SessionCatalog {
  readonly concurrency: number;
  #entries = new Map<string, CatalogEntry>();
  #ids = new Map<string, Set<string>>();
  #indexes = new Map<string, { watches?: TranscriptWatches; ready: boolean }>();
  #describing = new Map<string, Promise<SessionSummary | null>>();
  #listing = new Map<string, Promise<SessionSummary[]>>();
  #invalidated = new Map<string, number>();
  #active = 0;
  #waiting: Array<() => void> = [];
  #statistics: CatalogStatistics = {
    directoryReads: 0, fullReads: 0, incrementalReads: 0, cacheHits: 0,
    bytesRead: 0, parsedLines: 0, peakConcurrentReads: 0,
  };

  constructor(concurrency = 8, private readonly observe?: (rows: SessionSummary[]) => Promise<void>) {
    if (!Number.isInteger(concurrency) || concurrency < 1) {
      throw new Error("Catalog concurrency must be a positive integer");
    }
    this.concurrency = concurrency;
  }

  /** Counters measure actual catalog work, rather than estimated speedups. */
  get statistics(): CatalogStatistics {
    return { ...this.#statistics };
  }

  async list(workspace: Workspace): Promise<SessionSummary[]> {
    let listing = this.#listing.get(workspace.id);
    if (!listing) {
      listing = this.scan(workspace);
      this.#listing.set(workspace.id, listing);
      void listing.finally(() => {
        if (this.#listing.get(workspace.id) === listing) this.#listing.delete(workspace.id);
      }).catch(() => undefined);
    }
    return (await listing).map((summary) => ({ ...summary }));
  }

  release(workspaceId?: string) {
    for (const [id, index] of this.#indexes) {
      if (workspaceId !== undefined && workspaceId !== id) continue;
      index.watches?.close();
      this.#indexes.delete(id);
      this.#listing.delete(id);
    }
  }

  async find(id: string, workspaces: Workspace[], fresh = false): Promise<SessionSummary | null> {
    const matches = await Promise.all(workspaces.map(workspace => this.findScoped(id, workspace, fresh)));
    const found = matches.filter((row): row is SessionSummary => row !== null);
    if (found.length > 1) throw new Error("Ambiguous session ID, specify a workspace");
    return found[0] ?? null;
  }

  private async findScoped(id: string, workspace: Workspace, fresh: boolean): Promise<SessionSummary | null> {
    const key = sessionKey(workspace.id, id);
    const index = this.#indexes.get(workspace.id), watches = index?.watches;
    if (!fresh && index?.ready && watches?.complete && watches.directoryStamp === await directoryStamp(workspace)) {
      const paths = this.#ids.get(key);
      if (paths?.size === 1) {
        const path = paths.values().next().value!;
        await watches.drain();
        if (index.ready && watches.complete && await this.recheckChanges(workspace, watches, path)) {
          const current = this.#ids.get(key), entry = this.#entries.get(path);
          if (index.ready && index.watches === watches && watches.complete && !watches.dirty.size
            && current?.size === 1 && current.has(path) && entry?.visibleMetadata.id === id)
            return this.summary(path, entry);
        }
      }
    }
    // A pre-dispatch check must not join a listing started before the wait.
    if (fresh && this.#listing.has(workspace.id)) await this.#listing.get(workspace.id);
    if (index && index !== this.#indexes.get(workspace.id)) throw new Error("Workspace access was revoked");
    const rows = (await this.list(workspace)).filter(row => row.id === id);
    if (rows.length > 1) throw new Error("Ambiguous session ID in this workspace");
    return rows[0] ?? null;
  }

  // Keep membership checks separate from file revisions. A busy writer can
  // advance many times during one large listing. Only revisit its own path.
  private async recheckChanges(workspace: Workspace, watches: TranscriptWatches, target?: string) {
    for (let round = 0; round < MAX_CHANGE_ROUNDS; round++) {
      if (!watches.complete) return false;
      const changes = new Map(watches.dirty);
      if (round === 0 && target && !changes.has(target)) changes.set(target, 0);
      const stable = await Promise.all([...changes].map(async ([path, version]) => {
        const before = this.#entries.get(path);
        // A coalesced describe may have started before this notification.
        const pending = this.#describing.get(path);
        if (pending) await pending;
        const row = await this.describe(path, workspace.id);
        const after = this.#entries.get(path);
        if (!before || !after || !sameFile(before.fingerprint, after.fingerprint)
          || before.visibleMetadata.id !== after.visibleMetadata.id || (row?.id ?? null) !== after.visibleMetadata.id)
          return false;
        if (watches.dirty.get(path) === version) watches.dirty.delete(path);
        return true;
      }));
      if (!stable.every(Boolean) || watches.directoryStamp !== await directoryStamp(workspace)) return false;
      await watches.drain();
      if (!watches.dirty.size) return watches.complete;
    }
    // Fail closed on sustained churn of the files being verified. A full
    // listing would only widen the race and starve unrelated requests.
    throw new Error("Session transcript kept changing during verification");
  }

  fileIdentity(path: string): string {
    const info = this.#entries.get(path)?.fingerprint;
    if (!info) throw new Error("Session transcript identity changed");
    return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
  }

  async describe(path: string, workspaceId: string): Promise<SessionSummary | null> {
    let describing = this.#describing.get(path);
    if (!describing) {
      const generation = this.#invalidated.get(path) || 0;
      describing = this.limited(() => this.refresh(path, workspaceId, generation));
      this.#describing.set(path, describing);
      void describing.finally(() => {
        if (this.#describing.get(path) === describing) this.#describing.delete(path);
      }).catch(() => undefined);
    }
    const summary = await describing;
    return summary ? { ...summary, workspaceId } : null;
  }

  invalidate(path: string): void {
    const entry = this.#entries.get(path);
    if (entry) {
      const index = this.#indexes.get(entry.workspaceId);
      if (index) index.ready = false;
    }
    this.#invalidated.set(path, (this.#invalidated.get(path) || 0) + 1);
    this.removeEntry(path);
  }

  private removeEntry(path: string): void {
    const entry = this.#entries.get(path);
    if (entry?.visibleMetadata.id) {
      const key = sessionKey(entry.workspaceId, entry.visibleMetadata.id);
      const paths = this.#ids.get(key);
      paths?.delete(path);
      if (!paths?.size) this.#ids.delete(key);
    }
    this.#entries.delete(path);
  }

  private summary(path: string, entry: CatalogEntry): SessionSummary | null {
    const { id, ...metadata } = entry.visibleMetadata;
    return id ? { ...metadata, id, path, workspaceId: entry.workspaceId } : null;
  }

  private async scan(workspace: Workspace, attempt = 0): Promise<SessionSummary[]> {
    const index = this.#indexes.get(workspace.id) ?? { ready: false, watches: undefined };
    index.ready = false;
    this.#indexes.set(workspace.id, index);
    const check = () => {
      if (this.#indexes.get(workspace.id) !== index) throw new Error("Workspace access was revoked");
    };
    const stamp = await directoryStamp(workspace);
    const directories = sessionDirectories(workspace);
    const files = (await Promise.all(directories.map((directory) => this.limited(async () => {
      this.#statistics.directoryReads += 1;
      try {
        const [root, sessions] = await Promise.all([lstat(dirname(directory)), lstat(directory)]);
        if (!root.isDirectory() || !sessions.isDirectory()) return [];
        return (await readdir(directory, { withFileTypes: true }))
          .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
          .map((entry) => join(directory, entry.name));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      }
    })))).flat();
    check();
    let watches = index.watches;
    if (!watches?.covers(files) || watches.directoryStamp !== stamp) {
      watches?.close();
      index.watches = watches = new TranscriptWatches(stamp);
      await watches.subscribe(files);
      check();
    }
    // Don't certify an older read that was already in flight at subscription.
    const pending = files.flatMap(path => this.#describing.get(path) ?? []);
    if (pending.length) await Promise.all(pending);
    await watches.drain();
    check();
    const covered = watches.complete;
    const present = new Set(files);
    for (const [path, entry] of this.#entries) {
      if (entry.workspaceId === workspace.id && !present.has(path)) this.invalidate(path);
    }
    const summaries = await Promise.all(files.map((path) => this.describe(path, workspace.id)));
    const rows = summaries.filter((summary): summary is SessionSummary => summary !== null);
    check();
    await this.observe?.(rows);
    check();
    // Fresh checks still enumerate both directories and inspect every file.
    // Losing coverage during a scan invalidates that scan. Without watches,
    // keep the conservative second pass over all file versions.
    const stable = covered ? await this.recheckChanges(workspace, watches)
      : await this.verifyVersions(files, workspace.id) && stamp === await directoryStamp(workspace);
    check();
    if (!stable || (covered && (!watches.complete || watches.dirty.size)) || files.some((path, i) =>
      this.#entries.get(path)?.visibleMetadata.id !== (summaries[i]?.id ?? null))) {
      if (attempt < 2) return this.scan(workspace, attempt + 1);
      throw new Error("Session directory changed while scanning");
    }
    index.ready = covered && summaries.every(row => row !== null);
    // Content-only appends may have updated names and counts during validation.
    return files.map(path => this.summary(path, this.#entries.get(path)!))
      .filter((row): row is SessionSummary => row !== null);
  }

  private async verifyVersions(files: string[], workspaceId: string) {
    let pending = files;
    for (let round = 0; round < MAX_CHANGE_ROUNDS; round++) {
      const changed: string[] = [];
      const intact = await Promise.all(pending.map(path => this.limited(async () => {
        const entry = this.#entries.get(path);
        if (!entry) return false;
        try {
          const info = await lstat(path, { bigint: true });
          if (!info.isFile()) return false;
          const current = fingerprint(info);
          if (!sameFile(entry.fingerprint, current)) return false;
          if (!sameVersion(entry.fingerprint, current)) changed.push(path);
          return true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
          throw error;
        }
      })));
      if (!intact.every(Boolean)) return false;
      if (!changed.length) return true;
      // Re-read and stat the changed subset. The scan still compares every
      // final ID to its initial result and verifies directory membership.
      await Promise.all(changed.map(path => this.describe(path, workspaceId)));
      pending = changed;
    }
    throw new Error("Session transcript kept changing during verification");
  }

  private async limited<T>(operation: () => Promise<T>): Promise<T> {
    if (this.#active >= this.concurrency) {
      await new Promise<void>((resolve) => this.#waiting.push(resolve));
    } else {
      this.#active += 1;
    }
    this.#statistics.peakConcurrentReads = Math.max(this.#statistics.peakConcurrentReads, this.#active);
    try {
      return await operation();
    } finally {
      const next = this.#waiting.shift();
      if (next) next();
      else this.#active -= 1;
    }
  }

  private async readRange(file: FileHandle, start: number, length: number): Promise<Buffer> {
    const data = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await file.read(data, offset, length - offset, start + offset);
      this.#statistics.bytesRead += bytesRead;
      if (!bytesRead) break;
      offset += bytesRead;
    }
    return data.subarray(0, offset);
  }

  /** Returns true for records which establish the transcript identity. */
  private applyLine(metadata: SessionMetadata, line: Buffer): boolean {
    const text = line.toString("utf8").trim();
    if (!text) return false;
    this.#statistics.parsedLines += 1;
    try {
      const event = JSON.parse(text) as {
        type?: string; at?: string; data?: Record<string, unknown>;
      } | null;
      if (!event || typeof event !== "object" || Array.isArray(event)) return false;
      metadata.eventCount += 1;
      metadata.updatedAt = event.at || metadata.updatedAt;
      if ((event.type === "session/start" || event.type === "session/fork") && event.data?.session_id) {
        metadata.id = String(event.data.session_id) || null;
        return true;
      }
      if (event.type === "session/name") metadata.name = String(event.data?.name || "") || null;
      if (event.type === "session/label") metadata.label = String(event.data?.label || "") || null;
      if (event.type === "message") metadata.messageCount += 1;
    } catch {
      // A half-written final JSON object does not hide earlier valid events.
    }
    return false;
  }

  private async refresh(path: string, workspaceId: string, generation: number,
    attempt = 0): Promise<SessionSummary | null> {
    let file: FileHandle | undefined;
    try {
      const [root, sessions] = await Promise.all([
        lstat(dirname(dirname(path))), lstat(dirname(path)),
      ]);
      if (!root.isDirectory() || !sessions.isDirectory()) {
        this.removeEntry(path);
        return null;
      }
      const pathInfo = await lstat(path, { bigint: true });
      if (!pathInfo.isFile()) {
        this.removeEntry(path);
        return null;
      }
      const previous = this.#entries.get(path);
      const initial = fingerprint(pathInfo);
      if (previous && sameVersion(previous.fingerprint, initial)) {
        this.#statistics.cacheHits += 1;
        return this.summary(path, previous);
      }
      file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      const before = fingerprint(await file.stat({ bigint: true }));
      let incremental = Boolean(previous && sameFile(previous.fingerprint, before)
        && before.size > previous.fingerprint.size && previous.identityGuard !== null
        && previous.pending.length <= APPEND_GUARD);
      if (incremental && previous) {
        // Growth alone cannot establish that the effective fork ID survived.
        const prefix = await this.readRange(file, 0, previous.prefix.length);
        const tail = await this.readRange(file,
          previous.fingerprint.size - previous.tail.length, previous.tail.length);
        const guard = previous.identityGuard;
        incremental = prefix.equals(previous.prefix) && tail.equals(previous.tail)
          && (!guard || (await this.readRange(file, guard.offset, guard.bytes.length)).equals(guard.bytes));
      }
      let identityGuard = incremental ? previous?.identityGuard : undefined;
      if (incremental) this.#statistics.incrementalReads += 1;
      else this.#statistics.fullReads += 1;
      const metadata = incremental && previous ? { ...previous.metadata } : emptyMetadata();
      let fragments = incremental && previous?.pending.length ? [previous.pending] : [];
      let fragmentBytes = fragments[0]?.length || 0;
      let prefix = incremental && previous ? previous.prefix : Buffer.alloc(0);
      let tail = incremental && previous ? previous.tail : Buffer.alloc(0);
      let position = incremental && previous ? previous.fingerprint.size : 0;
      while (position < before.size) {
        const bytes = await this.readRange(file, position, Math.min(READ_CHUNK, before.size - position));
        if (!bytes.length) break;
        position += bytes.length;
        if (prefix.length < APPEND_GUARD) {
          prefix = Buffer.concat([prefix, bytes.subarray(0, APPEND_GUARD - prefix.length)]);
        }
        tail = Buffer.from(Buffer.concat([tail, bytes]).subarray(-APPEND_GUARD));
        let start = 0;
        let end: number;
        while ((end = bytes.indexOf(0x0a, start)) !== -1) {
          const part = bytes.subarray(start, end);
          let line = part;
          if (fragments.length) {
            fragments.push(part);
            line = Buffer.concat(fragments, fragmentBytes + part.length);
            fragments = [];
            fragmentBytes = 0;
          }
          if (this.applyLine(metadata, line)) {
            // Store a bounded copy including the surrounding line breaks. Keep
            // it even when the record is in today's tail, which moves on growth.
            const newline = position - bytes.length + end;
            if (newline < APPEND_GUARD) identityGuard = undefined;
            else if (line.length + 2 > APPEND_GUARD) identityGuard = null;
            else identityGuard = { offset: newline - line.length - 1, bytes: Buffer.concat([LF, line, LF]) };
          }
          start = end + 1;
        }
        if (start < bytes.length) {
          const fragment = Buffer.from(bytes.subarray(start));
          fragments.push(fragment);
          fragmentBytes += fragment.length;
        }
      }
      const after = fingerprint(await file.stat({ bigint: true }));
      const currentPathInfo = await lstat(path, { bigint: true });
      const current = fingerprint(currentPathInfo);
      // Do not cache mixed versions after a truncate/replacement during reads.
      // A concurrently appended suffix is safely picked up next time.
      if (position !== before.size || !sameFile(before, current) || !currentPathInfo.isFile()
        || after.size < before.size || current.size < before.size
        || (after.size === before.size && !sameVersion(before, after))) {
        await file.close();
        file = undefined;
        this.removeEntry(path);
        return attempt < 2 ? this.refresh(path, workspaceId, generation, attempt + 1) : null;
      }
      const pending = fragments.length === 1 ? fragments[0] : Buffer.concat(fragments, fragmentBytes);
      const visibleMetadata = { ...metadata };
      // Support a valid last JSON object without a newline, but retain it as
      // pending so adding its newline later cannot count it twice.
      if (pending.length) this.applyLine(visibleMetadata, pending);
      const entry: CatalogEntry = {
        fingerprint: before, metadata, visibleMetadata, pending, prefix, tail, identityGuard, workspaceId,
      };
      if (generation !== (this.#invalidated.get(path) || 0)) return null;
      this.removeEntry(path);
      this.#entries.set(path, entry);
      if (visibleMetadata.id) {
        const key = sessionKey(workspaceId, visibleMetadata.id);
        const paths = this.#ids.get(key) || new Set<string>();
        paths.add(path);
        this.#ids.set(key, paths);
      }
      return this.summary(path, entry);
    } catch (error) {
      if (["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code || "")) {
        this.removeEntry(path);
        return null;
      }
      throw error;
    } finally {
      await file?.close();
    }
  }
}
