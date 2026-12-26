import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startWebHost } from "./server.js";
import type { AgentWorker } from "./worker.js";

test("trusted HTTP review pins commits, matches Git and never runs configured helpers", async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "qi-git-review-")));
  const workspace = join(dir, "repo");
  await mkdir(workspace);
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args],
    { cwd: workspace, encoding: "utf8", env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", HOME: dir } }).trim();
  const write = (file: string, data: string | Buffer) => writeFile(join(workspace, file), data);
  function commit(subject: string) {
    git("add", "-A"); git("commit", "-qm", subject); return git("rev-parse", "HEAD");
  }
  git("init", "-q");
  await write("old.txt", "rename me"); await write("deleted", "removed\n");
  await write(".gitattributes", "*.txt diff=unsafe\n");
  const base = commit("base");
  await rename(join(workspace, "old.txt"), join(workspace, "new.txt"));
  await rm(join(workspace, "deleted"));
  await write("added.txt", "new line\n"); await write("asset.bin", Buffer.from([0, 1]));
  const head = commit("head");
  const expected = git("diff", "--name-status", "-M", base, head);
  const marker = join(dir, "executed");
  for (const key of ["diff.external", "diff.unsafe.textconv", "diff.unsafe.command"]) git("config", key, "touch " + marker);
  git("remote", "add", "origin", "ext::touch " + marker);
  git("config", "remote.origin.promisor", "true");
  await write("added.txt", "dirty tree");
  const before = git("status", "--porcelain");
  const host = await startWebHost({ port: 0, token: "fixture", workspace, stateDirectory: join(dir, "state"),
    codexAuthFile: join(dir, "missing.json") });
  t.after(() => host.close());
  const url = `http://127.0.0.1:${host.port}/api/workspaces/${host.workspaces.list()[0].id}/git-review?session=test`;
  const request = (query = "") => fetch(url + query, { headers: { Authorization: "Bearer fixture" } });
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await request()).status, 400, "an unknown session cannot be activated by a read");
  let decision = "allow", root = workspace, revoke = false;
  host.sessions.worker = async () => ({ workspaceRoot: root, call: async (method: string) => {
    assert.equal(method, "trust.status");
    const status = { configured: true, decision, root };
    if (revoke) decision = "deny";
    return status;
  } }) as unknown as AgentWorker;
  async function read(query = "") {
    const response = await request(query);
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(response.headers.get("cache-control"), "no-store");
    return body.result;
  }
  assert.deepEqual((await read()).commits.map((c: any) => c.id), [head, base]);
  const pair = `&base=${base}&head=${head}`;
  assert.equal((await request("&repository=other/repo&pr=7")).status, 400, "unapproved PR associations must fail closed");
  const page = await read(pair);
  assert.equal(page.files.map((f: any) => [f.status, f.from, f.path].filter(Boolean).join("\t")).join("\n"), expected);
  for (const file of page.files) {
    const { detail } = await read(pair + "&file=" + file.index);
    if (file.path === "asset.bin") assert.equal(detail.binary, true);
    if (file.path === "added.txt") assert.match(detail.diff, /\+new line/);
    if (file.path === "deleted") assert.match(detail.diff, /-removed/);
  }
  assert.equal(git("status", "--porcelain"), before);
  assert.equal(git("rev-parse", "HEAD"), head);
  assert.equal(git("remote", "get-url", "origin"), "ext::touch " + marker);
  await write("patch.txt", "y".repeat(140000));
  await write("large.txt", "x".repeat(300000)); await write(".env", "private");
  await symlink("../outside", join(workspace, "link"));
  for (let i = 0; i < 24; i++) await write("entry-" + i, String(i));
  const next = commit("next");
  assert.equal((await read()).commits[0].id, next);
  assert.deepEqual(await read(pair), page);
  const updated = `&base=${head}&head=${next}`;
  const second = await read(updated + "&page=1");
  assert.equal(second.total, 27); assert.equal(second.omitted, 2);
  const large = second.files.find((file: any) => file.path === "large.txt");
  assert.equal((await read(updated + "&page=1&file=" + large.index)).detail.truncated, true);
  const patch = second.files.find((file: any) => file.path === "patch.txt");
  const partial = (await read(updated + "&page=1&file=" + patch.index)).detail;
  assert.equal(partial.truncated, true); assert.equal(partial.diff.length, 128 * 1024);
  for (const invalid of [pair + "&page=-1", pair + "&file=../../outside", "&base=HEAD&head=" + head,
    "&base=" + base + "&head=" + "a".repeat(40)]) assert.equal((await request(invalid)).status, 400);
  await assert.rejects(access(marker));
  decision = "deny"; assert.equal((await request()).status, 400);
  decision = "allow"; root = dir; assert.equal((await request()).status, 400);
  root = workspace; revoke = true;
  assert.equal((await request(pair)).status, 400, "revocation during a read discards the result");
  revoke = false; decision = "allow";
  await write(".git/objects/info/alternates", dir);
  assert.equal((await request()).status, 400);
});

test("executable additions and deletions preserve Git tree modes", async t => {
  const { gitReview } = await import("./git-review.js");
  const root = await realpath(await mkdtemp(join(tmpdir(), "qi-review-mode-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c",
    "user.email=test@example.invalid", ...args], { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q");
  git("commit", "--allow-empty", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  await writeFile(join(root, "script"), "echo fixture\n", { mode: 0o755 });
  git("add", "script");
  git("commit", "-qm", "add");
  const head = git("rev-parse", "HEAD");
  for (const [a, b, mode] of [[base, head, "new"], [head, base, "deleted"]]) {
    const page = await gitReview(root, new URLSearchParams({ base: a, head: b, file: "0" }));
    assert.ok("detail" in page);
    assert.match(page.detail!.diff!, new RegExp(mode + " file mode 100755"));
  }
});
