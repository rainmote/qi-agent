import { watch, type FSWatcher } from "node:fs";
import { statfs } from "node:fs/promises";
import { dirname } from "node:path";
import { setImmediate as nextPoll } from "node:timers/promises";

// Directory timestamps do not change for in-place writes. On macOS a directory
// watch uses delayed FSEvents, while a file watch uses vnode notifications.
// Limit file descriptors across ALL projects. Incomplete coverage never grants
// a fast lookup, even when the other subscriptions are healthy.
const MAX_FILES = 4096;
let watching = 0;
async function supported(directory: string): Promise<boolean> {
  const type = (await statfs(directory)).type >>> 0;
  if (process.platform === "darwin") return type === 26; // APFS
  // ext, XFS, Btrfs, tmpfs. Network, FUSE and unknown mounts must rescan.
  return process.platform === "linux" && [0xef53, 0x58465342, 0x9123683e, 0x01021994].includes(type);
}

export class TranscriptWatches {
  // A reader may acknowledge only the exact change it rechecked. A later
  // notification for the same path must survive that reader's completion.
  readonly dirty = new Map<string, number>();
  readonly #files = new Map<string, FSWatcher>();
  #version = 0;
  closed = false;
  complete = false;
  constructor(readonly directoryStamp: string) {}

  async subscribe(paths: string[]) {
    if (paths.length === 0 || paths.length > MAX_FILES) return;
    try {
      const directories = new Set(paths.map(path => dirname(path)));
      if (!(await Promise.all([...directories].map(supported))).every(Boolean) || this.closed) return;
      // With one file there is no sibling. The lookup still checks the file
      // itself and both directories before and after the metadata read.
      if (paths.length > 1) {
        if (watching + paths.length > MAX_FILES) return;
        for (const path of paths) {
          const file = watch(path, { persistent: false }, event => {
            if (this.closed) return;
            if (event !== "change") { this.close(); return; }
            this.dirty.set(path, ++this.#version);
          });
          this.#files.set(path, file);
          watching++;
          file.on("error", () => this.close());
          file.on("close", () => this.close());
        }
      }
      this.complete = true;
    } catch {
      // Quota, unsupported filesystem, or a concurrent rename. Drop the
      // partial set and let the catalog validate by full enumeration.
      this.close();
    }
  }

  covers(paths: string[]) {
    return this.complete && paths.length > 0 && (paths.length === 1 ? this.#files.size === 0
      : paths.length === this.#files.size && paths.every(path => this.#files.has(path)));
  }

  async drain() {
    // A promise can resume before the remaining events in the current poll
    // batch. Cross a poll boundary before certifying a cached result.
    if (this.#files.size) { await nextPoll(); await nextPoll(); }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.complete = false;
    watching -= this.#files.size;
    for (const file of this.#files.values()) file.close();
    this.#files.clear();
    this.dirty.clear();
  }
}
