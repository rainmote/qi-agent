import assert from "node:assert/strict";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { CodingCandidates } from "./coding-candidates.js";
import { fixture, git } from "./candidate-fixture.js";

test("candidate ownership survives two controllers, duplicate commands and a lost reply", async () => {
  const f = await fixture();
  try {
    const other = new CodingCandidates(f.config, f.workspaces, f.inspect); await other.initialize();
    const results = await Promise.allSettled([f.manager.begin(f.input), other.begin({ ...f.input, command_id: "competing-command" })]);
    assert.equal(results.filter(row => row.status === "fulfilled").length, 1);
    const record = (results.find(row => row.status === "fulfilled") as PromiseFulfilledResult<Awaited<ReturnType<CodingCandidates["begin"]>>>).value;
    const original = record.command_id === f.input.command_id ? f.input : { ...f.input, command_id: "competing-command" };
    assert.equal((await other.begin({ command_id: original.command_id, base_sha: original.base_sha, workspace_id: original.workspace_id })).candidate_id, record.candidate_id);
    const path = join(f.config.directory, record.candidate_id + ".json");
    await writeFile(path, JSON.stringify({ ...record, status: "unknown", reason: "reply-lost" }));
    assert.equal((await other.begin(original)).status, "unknown");
    assert.equal((await other.reconcile(record.candidate_id)).status, "ready");
    assert.equal(git(f.source, "worktree", "list", "--porcelain").split("worktree ").length - 1, 2);
  } finally { await f.close(); }
});

test("a live or unknown writer retains ownership across host restart", async () => {
  const f = await fixture();
  try {
    const record = await f.manager.begin(f.input);
    await f.manager.claim(record.candidate_workspace_id, "writer-session-1");
    await assert.rejects(() => f.manager.claim(record.candidate_workspace_id, "writer-session-2"), /another writer/);
    const restarted = new CodingCandidates(f.config, f.workspaces, f.inspect); await restarted.initialize();
    f.setWriters([{ agent_id: "native-root", resident: true }]);
    await assert.rejects(() => restarted.close(record.candidate_id), /still resident/);
    f.setWriters(new Error("daemon outcome unknown"));
    await assert.rejects(() => restarted.close(record.candidate_id), /unknown/);
    assert.equal((await restarted.status(record.candidate_id)).writers, null);
    f.setWriters([]);
    assert.equal((await restarted.close(record.candidate_id)).status, "closed");
    await assert.rejects(() => restarted.claim(record.candidate_workspace_id, "writer-session-1"), /not writable/);
    const next = await restarted.begin({ ...f.input, command_id: "next-candidate-command" });
    assert.notEqual(next.candidate_id, record.candidate_id);
    await assert.rejects(() => restarted.claim(record.candidate_workspace_id, "writer-session-1"), /not writable/);
  } finally { await f.close(); }
});

test("changed contracts, base SHA, controller and browser overrides cannot reuse admission", async () => {
  const f = await fixture();
  try {
    await f.manager.begin(f.input);
    await assert.rejects(() => f.manager.begin({ ...f.input, base_sha: "a".repeat(40) }), /frozen host contract/);
    await assert.rejects(() => f.manager.begin({ ...f.input, profile_path: "/tmp/override" }), /Explicit/);
    const contract = JSON.parse(await readFile(f.contract, "utf8")); contract.goal = "changed";
    await writeFile(f.contract, JSON.stringify(contract));
    await assert.rejects(() => f.manager.begin(f.input), /different parameters or contract/);
    await writeFile(join(f.controller, "unreviewed.mjs"), "new rule");
    await assert.rejects(() => f.manager.begin(f.input), /Pinned candidate controller changed/);
  } finally { await f.close(); }
});

test("candidate state cannot be placed inside an original checkout", async () => {
  const f = await fixture();
  try {
    const destination = join(f.source, "must-not-create");
    const manager = new CodingCandidates({ ...f.config, directory: destination }, f.workspaces, f.inspect);
    await assert.rejects(() => manager.initialize(), /overlaps/);
    await assert.rejects(() => stat(destination), { code: "ENOENT" });
  } finally { await f.close(); }
});

test("independent verification gates writers, deduplicates jobs, survives refresh and becomes stale", async () => {
  let release!: () => void, entered!: () => void, calls = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const f = await fixture(async (trusted, record) => {
    calls++; entered(); await gate;
    const { pathToFileURL } = await import("node:url");
    const { runProcess } = await import(pathToFileURL(join(process.cwd(), "evals/lib/core.mjs")).href);
    const lock = await trusted.store.lockStore(record.state_root);
    try {
      return await trusted.api.verify({ root: record.state_root, id: record.candidate_id, lock,
        execute: async (options: any) => {
          const argv = options.argv.map((arg: string) => arg.startsWith("/acceptance/") ? join(options.mounts[0].source, arg.slice(12)) : arg);
          const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;
          return runProcess(process.execPath, argv.slice(1), { cwd: options.workspace, timeoutMs: options.timeoutMs, env });
        } });
    } finally { await lock.close(); }
  });
  try {
    const record = await f.manager.begin(f.input);
    assert.equal((await f.manager.verification(record.candidate_id)).status, "NOT_RUN");
    await writeFile(join(record.cwd, "src/value.mjs"), "export const value=2;\n");
    const current = (await f.manager.status(record.candidate_id)).source_fingerprint!;
    const input = { source_fingerprint: current, command_id: "verification-command-1" };
    assert.equal((await f.manager.verify(record.candidate_id, input, "turn-one")).status, "VERIFYING"); await started;
    assert.equal((await f.manager.verify(record.candidate_id, input)).status, "VERIFYING");
    assert.equal(calls, 1);
    await assert.rejects(() => f.manager.claim(record.candidate_workspace_id, "writer"), /writes are fenced/);
    await assert.rejects(() => f.manager.close(record.candidate_id), /running or unknown/);
    release(); await f.manager.waitForVerification(record.candidate_id);
    const verdict = await f.manager.verification(record.candidate_id);
    assert.equal(verdict.status, "PASS", JSON.stringify(verdict)); assert.equal(verdict.checks.length, 2);
    assert.equal(verdict.source_fingerprint, current); assert.equal(verdict.bindings?.controller_sha, f.config.controller_sha);
    const changes = { turnId: "turn-one", partial: false, files: [{ path: "src/value.mjs", status: "modified", after: "export const value=2;\n" }] };
    assert.equal((await f.manager.forTurn(record.candidate_workspace_id, changes))?.status, "PASS");
    assert.equal((await f.manager.forTurn(record.candidate_workspace_id, { ...changes, turnId: "another-turn" }))?.status, "NOT_RUN");
    assert.equal((await f.manager.forTurn(record.candidate_workspace_id, { ...changes, partial: true }))?.status, "UNKNOWN");
    assert.equal((await f.manager.forTurn(record.candidate_workspace_id, { ...changes, files: [{ ...changes.files[0], after: "different capture" }] }))?.status, "UNKNOWN");
    const detail = await f.manager.checkDetails(record.candidate_id, "acceptance") as any;
    assert.equal(detail.exit_code, 0); assert.ok(Array.isArray(detail.argv)); assert.ok(!Object.hasOwn(detail, "stdout"));
    const restarted = new CodingCandidates(f.config, f.workspaces, f.inspect, async () => { throw new Error("must not replay"); });
    await restarted.initialize(); assert.equal((await restarted.verify(record.candidate_id, input)).status, "PASS");
    await writeFile(join(record.cwd, "src/value.mjs"), "export const value=3;\n");
    assert.equal((await restarted.verification(record.candidate_id)).status, "STALE");
    assert.equal((await restarted.forTurn(record.candidate_workspace_id, changes))?.status, "STALE");
    await assert.rejects(() => restarted.verify(record.candidate_id, input), /Source fingerprint changed/);
  } finally { release(); await f.close(); }
});
