import assert from "node:assert/strict";
import { cp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fixture, git } from "./candidate-fixture.js";

test("managed review binds both trusted sessions, admission, object store and detached HEAD", async t => {
  const f = await fixture();
  let close: (() => Promise<void>) | undefined;
  t.after(async () => { try { await close?.(); } finally { await f.close(); } });
  const record = await f.manager.begin(f.input);
  const { startWebHost } = await import("./server.js");
  const host = await startWebHost({ port: 0, workspace: f.source, stateDirectory: join(f.root, "web"),
    candidateConfig: f.config, token: "fixture", codexAuthFile: join(f.root, "missing") });

  close = host.close;
  const id = record.candidate_workspace_id;
  let denied = "";
  const worker = (root: string) => ({ workspaceRoot: root, call: async (method: string) => {
    assert.equal(method, "trust.status");
    return { root, configured: true, decision: denied === root ? "deny" : "allow" };
  } }) as unknown as import("./worker.js").AgentWorker;
  const source = worker(f.source), candidate = worker(record.cwd);
  host.sessions.worker = async () => candidate;
  host.sessions.reviewSource = async () => source;
  const read = async (query = "") => {
    const response = await fetch(`${host.url.split("?")[0]}api/workspaces/${id}/git-review?session=test${query}`,
      { headers: { Authorization: "Bearer fixture" } });
    return response.json();
  };
  await writeFile(join(record.cwd, "src/value.mjs"), "changed\n");
  await writeFile(join(record.cwd, ".env"), "hidden");
  git(record.cwd, "add", "-A");
  git(record.cwd, "-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-m", "unique");
  const head = git(record.cwd, "rev-parse", "HEAD");
  const admin = git(record.cwd, "rev-parse", "--absolute-git-dir");
  const snapshot = () => Promise.all([join(admin, "HEAD"), join(admin, "index"), join(f.source, ".git/index"),
    join(record.cwd, "src/value.mjs"), join(f.source, "src/value.mjs"), join(f.source, ".git/refs/heads/main")]
    .map(path => readFile(path)));
  const before = await snapshot();
  const history = await read();
  assert.equal(history.ok, true, JSON.stringify(history));
  assert.deepEqual(history.result.candidate, { id: record.candidate_id, base: f.input.base_sha });
  assert.equal(history.result.commits[0].id, head);
  const pair = `&base=${f.input.base_sha}&head=${head}&file=0`;
  const page = (await read(pair)).result;
  assert.equal(page.omitted, 1);
  assert.equal(page.files[0].path, git(record.cwd, "diff", "--name-only", f.input.base_sha, head, "--", "src"));
  assert.match(page.detail.diff, /\+changed/);
  assert.deepEqual(await snapshot(), before);
  for (denied of [f.source, record.cwd]) assert.equal((await read(pair)).ok, false);
  denied = "";
  assert.equal((await read("&gitdir=/tmp")).ok, false);
  const { gitReview } = await import("./git-review.js");
  await assert.rejects(gitReview(record.cwd, new URLSearchParams()), /standalone/);
  const alternate = join(f.source, ".git/objects/info/alternates");
  await writeFile(alternate, f.root);
  assert.equal((await read(pair)).ok, false);
  await rm(alternate);
  const { rename } = await import("node:fs/promises");
  for (const path of [join(f.source, ".git/objects"), f.source]) {
    await rename(path, path + "-old");
    await cp(path + "-old", path, { recursive: true });
    assert.equal((await read(pair)).ok, false);
    await rm(path, { recursive: true }); await rename(path + "-old", path);
  }
  for (const file of [join(record.cwd, ".git"), join(admin, "gitdir"), join(admin, "commondir"),
    join(f.source, ".git/qi-maintenance-admission/active.json"),
    join(f.config.directory, `workspace-${id}.json`), join(f.config.directory, `owner-${f.input.workspace_id}.json`)]) {
    const original = await readFile(file);
    await writeFile(file, "{}\n");
    assert.equal((await read(pair)).ok, false);
    await writeFile(file, original);
  }
  assert.equal((await read(pair)).ok, true);
  await host.workspaces.remove(f.input.workspace_id);
  assert.equal((await read(pair)).ok, false);
  await host.workspaces.add(f.source);
  await f.manager.close(record.candidate_id);
  assert.equal((await read(pair)).ok, false);
});

test("GitHub discussion through the host uses only the pinned origin and drops stale or revoked data", async t => {
  const f = await fixture();
  let close: (() => Promise<void>) | undefined;
  t.after(async () => { try { await close?.(); } finally { await f.close(); } });
  const record = await f.manager.begin(f.input);
  const repository = "fixture/repo", pr = "/repos/fixture/repo/pulls/7";
  git(f.source, "remote", "add", "origin", "git@github.com:fixture/repo.git");
  await writeFile(join(record.cwd, "src/value.mjs"), "value=2\n");
  git(record.cwd, "-c", "user.name=fixture", "-c", "user.email=test@example.invalid", "commit", "-am", "change");
  const head = git(record.cwd, "rev-parse", "HEAD"), base = f.input.base_sha;
  const file = join(f.root, ".github-review.json");
  const grant = () => writeFile(file, JSON.stringify({ access: "pull_requests:read", root: f.source,
    repository, id: 42, token: "fixture-only" }), { mode: 0o600 });
  await grant();
  const { createServer } = await import("node:http");
  let mode = "ok", tip = head, calls = 0, writes = 0;
  const mock = createServer(async (req, res) => {
    calls++;
    if (req.method !== "GET") writes++;
    assert.equal(req.headers.authorization, "Bearer fixture-only");
    if (mode === "deny") { res.writeHead(403); return res.end("fixture-only"); }
    if (mode === "redirect") { res.writeHead(302, { Location: "/forbidden" }); return res.end(); }
    if (mode === "malformed") return res.end("{");
    const repo = { id: mode === "wrong" ? 77 : 42, full_name: repository };
    if (req.url === pr) return res.end(JSON.stringify({ number: 7, title: "Review", base: { sha: base, repo }, head: { sha: tip, repo } }));
    const second = req.url === pr + "/comments?per_page=100&page=2";
    if (!second) {
      assert.equal(req.url, pr + "/comments?per_page=100&page=1");
      res.setHeader("Link", '<https://evil.invalid/>; rel="next"');
    }
    if (mode === "revoke") await rm(file, { force: true });
    if (mode === "push") tip = "a".repeat(40);
    const comment = { id: second ? 2 : 1, path: "src/value.mjs", body: second ? "old" : "current",
      commit_id: head, original_commit_id: second ? base : head, line: 1, side: "RIGHT",
      pull_request_url: "https://api.github.com" + (mode === "other" ? "/repos/other/repo/pulls/7" : pr) };
    res.end(JSON.stringify(mode === "empty" ? [] : [comment, ...(second ? [] : [{ ...comment, id: 3, path: ".env" }])]));
  });
  await new Promise<void>(resolve => mock.listen(0, "127.0.0.1", resolve));
  t.after(() => { mock.closeAllConnections(); mock.close(); });
  const address = mock.address();
  assert.ok(address && typeof address !== "string");
  const { startWebHost } = await import("./server.js");
  const host = await startWebHost({ port: 0, workspace: f.source, stateDirectory: join(f.root, "web"),
    candidateConfig: f.config, token: "fixture", codexAuthFile: join(f.root, "missing"), githubReviewFile: file,
    githubTransport: (url, options) => {
      const api = new URL(String(url));
      assert.equal(api.origin, "https://api.github.com");
      return fetch(`http://127.0.0.1:${address.port}${api.pathname}${api.search}`, options);
    } });

  close = host.close;
  const worker = (root: string) => ({ workspaceRoot: root,
    call: async () => ({ root, configured: true, decision: "allow" }) }) as unknown as import("./worker.js").AgentWorker;
  host.sessions.worker = async () => worker(record.cwd);
  host.sessions.reviewSource = async () => worker(f.source);
  const read = async (repo = repository) => {
    const url = new URL(`api/workspaces/${record.candidate_workspace_id}/git-review`, host.url);
    url.search = new URLSearchParams({ repository: repo, pr: "7", session: "test" }).toString();
    const response = await fetch(url, { headers: { Authorization: "Bearer fixture" } });
    assert.equal(response.headers.get("cache-control"), "no-store");
    const body = await response.json();
    assert.doesNotMatch(JSON.stringify(body), /fixture-only|\.env/);
    return body.result?.discussion;
  };
  assert.equal(await read("other/repo"), undefined);
  assert.equal(calls, 0);
  const result = await read();
  assert.equal(result.head, head); assert.equal(result.base, base);
  assert.deepEqual(result.comments.map((c: any) => [c.body, c.line, c.stale]), [["current", 1, false], ["old", 1, true]]);
  assert.equal(calls, 4);
  const probe = async (session: string) => {
    const url = new URL(`api/workspaces/${record.candidate_workspace_id}/git-review`, host.url);
    url.search = new URLSearchParams({ session, repository, authorization: result.authorization }).toString();
    return (await fetch(url, { headers: { Authorization: "Bearer fixture" } })).ok;
  };
  assert.equal(await probe("test"), true);
  assert.equal(await probe("different"), false);
  await host.workspaces.remove(f.input.workspace_id);
  await host.workspaces.add(f.source);
  assert.equal(await probe("test"), false);
  assert.equal(calls, 4);
  await writeFile(join(record.cwd, "src/value.mjs"), "rewritten\n");
  git(record.cwd, "-c", "user.name=fixture", "-c", "user.email=test@example.invalid", "commit", "--amend", "-am", "rewrite");
  tip = git(record.cwd, "rev-parse", "HEAD");
  assert.notEqual(tip, head);
  const rewritten = await read();
  assert.equal(rewritten.head, tip);
  assert.deepEqual(rewritten.comments.map((c: any) => c.stale), [true, true]);
  tip = head;
  for (mode of ["wrong", "other", "redirect", "malformed", "deny", "push"]) assert.equal(await read(), undefined, mode);
  mode = "ok";
  assert.equal((await read()).unavailable, true);
  tip = head; mode = "empty";
  assert.deepEqual((await read()).comments, []);
  mode = "revoke";
  assert.equal(await read(), undefined);
  const count = calls;
  assert.equal(await read(), undefined);
  await grant();
  git(f.source, "remote", "set-url", "origin", "https://github.com/other/repo.git");
  assert.equal(await read(), undefined);
  assert.equal(calls, count);
  assert.equal(writes, 0);
});
