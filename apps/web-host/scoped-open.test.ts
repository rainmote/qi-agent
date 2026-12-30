import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import native, { type FSWatcher } from "node:fs";
import fs, { appendFile, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager } from "./sessions.js";
import { WorkspaceRegistry } from "./workspaces.js";

const start = (id: string) => JSON.stringify({ type: "session/start", data: { session_id: id } }) + "\n";
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "qi-scoped-open-")));
  const project = join(root, "project"), directory = join(project, ".qi-agent", "sessions");
  await mkdir(directory, { recursive: true });
  const registry = new WorkspaceRegistry(join(root, "state"));
  await registry.load(project);
  const workspace = registry.list()[0];
  const workers: string[] = [];
  const manager = new SessionManager(registry, root, {}, (_, path) => {
    workers.push(path);
    return Object.assign(new EventEmitter(), {
      start: async () => ({}), call: async () => ({}), callDaemon: async () => ({}), close: async () => {},
    });
  });
  const open = () => manager.open("target", true, workspace.id);
  const cleanup = async () => { await manager.closeAll(); await rm(root, { recursive: true, force: true }); };
  return { manager, open, cleanup, workspace, directory, workers, project, root };
}

// Measure the real fs calls in SessionManager.open, with a deterministic zero-cost
// worker. The test process is isolated. Count lstat on both versions without
// depending on the implementation's counters or timing thresholds.
for (const size of [500, 2000]) test(`50 warm scoped opens among ${size} transcripts touch only the target`, async () => {
  const f = await fixture();
  const target = join(f.directory, "0.jsonl");
  const original = fs.lstat;
  try {
    for (let offset = 0; offset < size; offset += 32) {
      await Promise.all(Array.from({ length: Math.min(32, size - offset) }, (_, i) => offset + i)
        .map(i => writeFile(join(f.directory, `${i}.jsonl`), start(i ? `other-${i}` : "target"))));
    }
    assert.equal((await f.manager.list(f.workspace)).length, size);
    await f.open();
    let stats = 0, unrelated = 0, fileStats = 0;
    fs.lstat = ((...args: Parameters<typeof original>) => {
      stats++;
      if (String(args[0]).endsWith(".jsonl")) {
        fileStats++;
        if (args[0] !== target) unrelated++;
      }
      return original(...args);
    }) as typeof original;
    syncBuiltinESMExports();
    const before = f.manager.catalog.statistics, ms: number[] = [];
    for (let index = 0; index < 50; index++) {
      const begin = performance.now();
      const opened = await f.open();
      ms.push(performance.now() - begin);
      assert.equal(opened.summary.path, target);
    }
    const after = f.manager.catalog.statistics;
    const scans = after.directoryReads - before.directoryReads;
    const times = [...ms].sort((a, b) => a - b);
    console.log(JSON.stringify({ size, opens: ms.length, scans, lstat: stats, fileStats, unrelated,
      p95Ms: times[Math.ceil(ms.length * 0.95) - 1], medianMs: times[24], samplesMs: ms }));
    assert.equal(scans, 0, "Warm scoped opens must not rescan directories");
    assert.equal(unrelated, 0);
    assert.ok(fileStats >= 50 && stats <= 50 * 24, `unexpected lstat count ${stats}`);
    assert.equal(after.bytesRead, before.bytesRead);
    assert.equal(f.workers.length, 1);
  } finally {
    fs.lstat = original;
    syncBuiltinESMExports();
    await f.cleanup();
  }
});

test("a warm scoped index rechecks both directories, rejects duplicates and discovers moves or invalidation", async () => {
  const f = await fixture();
  const path = join(f.directory, "one.jsonl"), legacy = join(f.project, ".bb-agent", "sessions");
  try {
    await writeFile(path, start("target"));
    await f.manager.list(f.workspace);
    await mkdir(legacy, { recursive: true });
    const duplicate = join(legacy, "two.jsonl");
    await writeFile(duplicate, start("target"));
    await assert.rejects(f.open(), /ambiguous|available in this workspace/i);
    await assert.rejects(f.manager.open("target"), /ambiguous|available in this workspace/i);
    assert.deepEqual(f.workers, []);
    await rm(path);
    const opened = await f.open();
    assert.equal(opened.summary.path, duplicate);
    opened.worker.emit("exit");
    const moved = join(f.directory, "moved.jsonl");
    await rename(duplicate, moved);
    assert.equal((await f.open()).summary.path, moved);
    await appendFile(moved, JSON.stringify({ type: "session/name", data: { name: "New title" } }) + "\n");
    assert.equal((await f.open()).summary.name, "New title");
    f.manager.catalog.invalidate(moved);
    assert.equal((await f.open()).summary.path, moved);
    await writeFile(moved, start("replacement"));
    await assert.rejects(f.open());
  } finally { await f.cleanup(); }
});

for (const change of ["unfinished header", "invalidation during scan"]) {
  test(`an ${change} cannot hide a second matching transcript from the index`, async () => {
    const f = await fixture(), sibling = join(f.directory, "other.jsonl");
    try {
      await writeFile(join(f.directory, "one.jsonl"), start("target"));
      const catalog = f.manager.catalog, describe = catalog.describe.bind(catalog);
      if (change === "unfinished header") {
        await writeFile(sibling, start("target").slice(0, -3));
        await f.manager.list(f.workspace);
        await appendFile(sibling, start("target").slice(-3));
      } else {
        await writeFile(sibling, start("other"));
        catalog.describe = async (path, id) => {
          const row = await describe(path, id);
          if (path === sibling) {
            catalog.describe = describe;
            await writeFile(sibling, start("target"));
            catalog.invalidate(sibling);
          }
          return row;
        };
        await f.manager.list(f.workspace);
      }
      await assert.rejects(f.open(), /ambiguous/i);
      assert.deepEqual(f.workers, []);
    } finally { await f.cleanup(); }
  });
}

test("a duplicate appearing during a snapshot blocks reopen and cached RPC lookup", async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.directory, "one.jsonl"), start("target"));
    const { worker } = await f.open();
    worker.snapshot = async () => {
      await writeFile(join(f.directory, "other.jsonl"), start("target"));
      return { snapshot: {} };
    };
    await assert.rejects(f.open(), /ambiguous/i);
    await assert.rejects(f.manager.worker("target"), /ambiguous/i);
    await assert.rejects(f.manager.worker("target", f.workspace.id, true), /ambiguous/i);
    assert.equal(f.workers.length, 1);
  } finally { await f.cleanup(); }
});

test("cached RPC and receipt lookups reject replacement before dispatch, even after detach", async () => {
  const f = await fixture(), path = join(f.directory, "one.jsonl"), replacement = join(f.root, "new");
  try {
    await writeFile(path, start("target"));
    const { worker } = await f.open();
    await writeFile(replacement, start("target"));
    await rename(replacement, path);
    await assert.rejects(f.manager.worker("target", f.workspace.id, true), /identity/i);
    await assert.rejects(f.manager.commandStatus("target", "command-id", f.workspace.id), /identity/i);
    worker.emit("exit");
    await assert.rejects(f.manager.commandStatus("target", "command-id", f.workspace.id), /identity/i);
    await assert.rejects(f.manager.worker("target", f.workspace.id, true), /identity/i);
    assert.deepEqual(f.workers, [path]);
  } finally { await f.cleanup(); }
});

for (const change of ["overwrite", "append", "watch error", "watch close", "watch quota", "network filesystem"]) {
  test(`hot sibling ${change} cannot hide duplicate IDs from cached workers, opens or receipts`, async () => {
    const f = await fixture(), sibling = join(f.directory, "other.jsonl"), watchers: FSWatcher[] = [];
    const watch = native.watch, statfs = fs.statfs;
    try {
      await writeFile(join(f.directory, "first.jsonl"), start("target"));
      await writeFile(sibling, start("second"));
      native.watch = ((...args: Parameters<typeof watch>) => {
        if (change === "watch quota" && watchers.length) throw Object.assign(new Error("quota"), { code: "EMFILE" });
        const handle = watch(...args);
        watchers.push(handle);
        return handle;
      }) as typeof watch;
      if (change === "network filesystem") fs.statfs = (async () => ({ type: 0x6969 })) as unknown as typeof statfs;
      syncBuiltinESMExports();
      await f.manager.list(f.workspace);
      await f.open();
      const reads = f.manager.catalog.statistics.directoryReads;
      if (change === "watch error") watchers[0]?.emit("error", new Error("subscription lost"));
      if (change === "watch close") watchers[0]?.close();
      if (change === "append") await appendFile(sibling, JSON.stringify({ type: "session/fork", data: { session_id: "target" } }) + "\n");
      else await writeFile(sibling, start("target"));
      await assert.rejects(f.manager.worker("target", f.workspace.id, true), /ambiguous/i);
      await assert.rejects(f.open(), /ambiguous/i);
      await assert.rejects(f.manager.commandStatus("target", "receipt-1", f.workspace.id), /ambiguous/i);
      assert.equal(f.workers.length, 1);
      assert.ok(f.manager.catalog.statistics.directoryReads > reads);
      if (change === "network filesystem") assert.equal(watchers.length, 0);
      await writeFile(sibling, start("second"));
      assert.equal((await f.open()).summary.id, "target");
      if (change === "watch quota" || change === "network filesystem") {
        const before = f.manager.catalog.statistics.directoryReads;
        await f.open();
        assert.ok(f.manager.catalog.statistics.directoryReads > before, "no fast path without coverage");
      }
    } finally {
      native.watch = watch;
      fs.statfs = statfs;
      syncBuiltinESMExports();
      await f.cleanup();
    }
  });
}

test("ordinary appends during fresh verification only revisit changed files, then a fork collision is refused", async () => {
  const f = await fixture(), sibling = join(f.directory, "sibling.jsonl"), target = join(f.directory, "0.jsonl");
  try {
    await writeFile(target, start("target"));
    await writeFile(sibling, start("second"));
    for (let i = 1; i < 30; i++) await writeFile(join(f.directory, `${i}.jsonl`), start(`other-${i}`));
    const { worker } = await f.open();
    const catalog = f.manager.catalog, describe = catalog.describe.bind(catalog);
    let appends = 0, duplicate = false;
    const append = () => appendFile(sibling, JSON.stringify(duplicate
      ? { type: "session/fork", data: { session_id: "target" } }
      : { type: "message", data: { message: { role: "assistant", content: `progress ${++appends}` } } }) + "\n");
    await append();
    const before = catalog.statistics;
    await f.open();
    assert.equal(catalog.statistics.directoryReads, before.directoryReads);
    const reads = catalog.statistics.directoryReads;
    catalog.describe = async (path, id) => {
      const row = await describe(path, id);
      // Each complete pass has one unrelated append after a read. A retry
      // of the whole directory will never find a quiet global generation.
      if (path === target) await append();
      return row;
    };
    assert.equal(await f.manager.worker("target", f.workspace.id, false, worker), worker);
    assert.equal(catalog.statistics.directoryReads - reads, 2);
    assert.equal(appends, 2);
    duplicate = true;
    await assert.rejects(f.manager.worker("target", f.workspace.id, false, worker), /ambiguous/i);
    assert.equal(f.workers.length, 1);
  } finally { await f.cleanup(); }
});

test("a second revision of a dirty sibling cannot be cleared by verification of its first append", async () => {
  const f = await fixture(), sibling = join(f.directory, "other.jsonl");
  try {
    await writeFile(join(f.directory, "one.jsonl"), start("target"));
    await writeFile(sibling, start("other"));
    await f.open();
    await appendFile(sibling, JSON.stringify({ type: "message", data: {} }) + "\n");
    const catalog = f.manager.catalog, describe = catalog.describe.bind(catalog);
    let injected = false;
    catalog.describe = async (path, workspace) => {
      const row = await describe(path, workspace);
      if (path === sibling && !injected) {
        injected = true;
        await appendFile(sibling, JSON.stringify({ type: "session/fork", data: { session_id: "target" } }) + "\n");
      }
      return row;
    };
    await assert.rejects(f.manager.worker("target", f.workspace.id), /ambiguous/i);
    assert.equal(injected, true);
  } finally { await f.cleanup(); }
});

test("without watch coverage a changed sibling is checked again without starving the entire listing", async () => {
  const f = await fixture(), sibling = join(f.directory, "other.jsonl"), statfs = fs.statfs;
  try {
    fs.statfs = (async () => ({ type: 0x6969 })) as unknown as typeof statfs;
    syncBuiltinESMExports();
    await writeFile(join(f.directory, "one.jsonl"), start("target"));
    await writeFile(sibling, start("other"));
    const { worker } = await f.open();
    const catalog = f.manager.catalog, describe = catalog.describe.bind(catalog);
    const before = catalog.statistics.directoryReads;
    let lastPass = before;
    catalog.describe = async (path, workspace) => {
      const row = await describe(path, workspace);
      if (path === sibling && lastPass !== catalog.statistics.directoryReads) {
        lastPass = catalog.statistics.directoryReads;
        await appendFile(sibling, JSON.stringify({ type: "message", data: {} }) + "\n");
      }
      return row;
    };
    assert.equal(await f.manager.worker("target", f.workspace.id, false, worker), worker);
    assert.equal(catalog.statistics.directoryReads - before, 2);
    await appendFile(sibling, JSON.stringify({ type: "session/fork", data: { session_id: "target" } }) + "\n");
    await assert.rejects(f.manager.worker("target", f.workspace.id, false, worker), /ambiguous/i);
  } finally {
    fs.statfs = statfs;
    syncBuiltinESMExports();
    await f.cleanup();
  }
});

test("a fork split across chunks stays guarded when it moves out of the tail on later growth", async () => {
  const f = await fixture(), path = join(f.directory, "one.jsonl");
  const header = start("base"), prefix = header + " ".repeat(64 * 1024 - header.length - 10) + "\n";
  const fork = (session_id: string) => JSON.stringify({ type: "session/fork", data: { session_id } }) + "\n";
  const tail = JSON.stringify({ type: "message", data: { content: "x".repeat(2048) } }) + "\n";
  try {
    await writeFile(path, prefix + fork("target"));
    const { worker } = await f.open();
    const before = f.manager.catalog.statistics;
    await appendFile(path, tail);
    assert.equal((await f.open()).summary.messageCount, 1);
    assert.equal(f.manager.catalog.statistics.fullReads, before.fullReads);
    await writeFile(path, prefix + fork("second") + tail + tail);
    await assert.rejects(f.manager.worker("target", f.workspace.id, false, worker), /identity/i);
    assert.equal((await f.manager.list(f.workspace))[0].id, "second");
  } finally { await f.cleanup(); }
});

test("a sibling that changes during target lookup invalidates the in-flight result", async () => {
  const f = await fixture(), target = join(f.directory, "target.jsonl"), sibling = join(f.directory, "sibling.jsonl");
  try {
    await writeFile(target, start("target"));
    await writeFile(sibling, start("second"));
    await f.open();
    const catalog = f.manager.catalog, describe = catalog.describe.bind(catalog);
    catalog.describe = async (path, workspace) => {
      const row = await describe(path, workspace);
      if (path === target) {
        catalog.describe = describe;
        await writeFile(sibling, start("target"));
      }
      return row;
    };
    await assert.rejects(f.manager.worker("target", f.workspace.id), /ambiguous/i);
  } finally { await f.cleanup(); }
});

test("revocation and shutdown release watch sets and stop late scans from reinstalling them", async () => {
  const f = await fixture(), original = native.watch, active = new Set<FSWatcher>();
  try {
    native.watch = ((...args: Parameters<typeof original>) => {
      const watcher = original(...args);
      active.add(watcher);
      watcher.once("close", () => active.delete(watcher));
      return watcher;
    }) as typeof original;
    syncBuiltinESMExports();
    await writeFile(join(f.directory, "a.jsonl"), start("target"));
    await writeFile(join(f.directory, "b.jsonl"), start("second"));
    await f.open();
    const catalog = f.manager.catalog, describe = catalog.describe.bind(catalog);
    catalog.describe = async (path, workspace) => {
      catalog.describe = describe;
      await f.manager.workspaces.remove(workspace);
      return describe(path, workspace);
    };
    await assert.rejects(f.manager.list(f.workspace), /revoked/);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(active.size, 0);
    await f.manager.workspaces.add(f.project);
    await f.open();
    await f.manager.closeAll();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(active.size, 0);
  } finally {
    native.watch = original;
    syncBuiltinESMExports();
    await f.cleanup();
  }
});

test("an open worker cannot be reused after same-ID inode replacement or a linked session directory", async () => {
  const f = await fixture();
  const path = join(f.directory, "one.jsonl"), outside = join(f.root, "other");
  try {
    await writeFile(path, start("target"));
    await f.open();
    await writeFile(outside, start("target"));
    await rename(outside, path);
    await assert.rejects(f.open(), /identity|replaced/i);
    await rename(f.directory, outside);
    await symlink(outside, f.directory, "dir");
    await assert.rejects(f.open());
    assert.equal(f.workers.length, 1);
  } finally { await f.cleanup(); }
});
