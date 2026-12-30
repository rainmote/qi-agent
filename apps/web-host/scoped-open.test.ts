import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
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
    return Object.assign(new EventEmitter(), { start: async () => ({}), call: async () => ({}), close: async () => {} });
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
