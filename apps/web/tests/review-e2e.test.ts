// Run after web:build and cargo build, with the same isolated environment as interaction-e2e.
import assert from "node:assert/strict";
import { chmod, copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { chromium, type Browser } from "playwright";
import { fixture, git } from "../../web-host/candidate-fixture.js";
import { startWebHost } from "../../web-host/server.js";

for (const scenario of ["original", "ordered display", "bilingual consent"]) test("offline browser → trusted workers → managed Git review → loopback GitHub " + scenario, { timeout: 60000 }, async () => {
  const f = await fixture();
  const preset = join(f.root, "presets/offline");
  const env = { QI_AGENT_HOME: join(f.root, "home"), QI_AGENT_PRESET_USER_ROOT: join(f.root, "presets") };
  const previous = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  let host: Awaited<ReturnType<typeof startWebHost>> | undefined, browser: Browser | undefined;
  const api = createServer();
  try {
    await mkdir(preset, { recursive: true });
    await writeFile(join(preset, "preset.edn"), '{:name "Offline review"}');
    await copyFile("test/fixtures/web-interaction-mock.edn", join(preset, "agent.edn"));
    Object.assign(process.env, env);
    git(f.source, "remote", "add", "origin", "https://github.com/fixture/repo.git");
    const record = await f.manager.begin(f.input);
    await writeFile(join(record.cwd, "src/value.mjs"), "value=2\n");
    git(record.cwd, "-c", "user.name=fixture", "-c", "user.email=test@example.invalid", "commit", "-am", "change");
    const head = git(record.cwd, "rev-parse", "HEAD");
    const file = join(f.root, ".github-review.json");
    const repo = { id: 42, full_name: "fixture/repo" };
    await writeFile(file, JSON.stringify({ access: "pull_requests:read", root: f.source,
      repository: repo.full_name, id: repo.id, token: "fixture-only" }), { mode: 0o600 });
    let requests = 0, denied = false;
    api.on("request", (req, res) => {
      assert.equal(req.method, "GET");
      requests++;
      if (denied) { res.writeHead(403).end(); return; }
      res.end(JSON.stringify(req.url?.includes("/comments") ? [{ id: 1, path: "src/value.mjs",
        pull_request_url: "https://api.github.com/repos/fixture/repo/pulls/7", side: "RIGHT", line: 1,
        commit_id: head, original_commit_id: head, body: "inline fixture" }]
        : { number: 7, title: "Offline PR", base: { sha: f.input.base_sha, repo }, head: { sha: head, repo } }));
    });
    await new Promise<void>(resolve => api.listen(0, "127.0.0.1", resolve));
    const address = api.address();
    assert.ok(address && typeof address !== "string");
    host = await startWebHost({ port: 0, workspace: f.source, stateDirectory: join(f.root, "web"),
      candidateConfig: f.config, codexAuthFile: join(f.root, "missing"), githubReviewFile: file,
      githubTransport: (url, options) => fetch(String(url).replace("https://api.github.com", `http://127.0.0.1:${address.port}`), options) });
    const source = await host.sessions.create(f.input.workspace_id, "Source", "offline");
    const candidate = await host.sessions.create(record.candidate_workspace_id, "Candidate", "offline");
    for (const open of [source, candidate]) await open.worker.call("command.execute", { command: "/trust allow" });
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    page.setDefaultTimeout(10000);
    const origin = new URL(host.url).origin;
    await page.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await page.goto(host.url);
    await page.getByRole("combobox", { name: "工作区", exact: true }).selectOption(record.candidate_workspace_id);
    await page.locator(".session-link").first().click();
    await page.locator(".session-header-title button").waitFor();
    await page.keyboard.press("Alt+Shift+KeyF");
    await page.getByRole("button", { name: "提交对比" }).click();
    const panel = page.locator(".git-review");
    await panel.getByText(record.candidate_id, { exact: true }).waitFor();
    assert.equal(requests, 0);
    await panel.getByLabel("GitHub 仓库").fill(repo.full_name);
    await panel.getByLabel("PR 编号").fill("7");
    const load = panel.getByRole("button", { name: "读取 PR 讨论" });
    if (scenario === "bilingual consent") {
      const title = panel.getByText("Offline PR", { exact: true });
      async function language(english: boolean) {
        await page.keyboard.press("Alt+Shift+KeyS");
        await page.getByRole("button", { name: english ? "语言：中文" : "Language: English", exact: true }).click();
        await page.getByRole("menuitemradio", { name: english ? "English" : "中文", exact: true }).click();
        await page.getByRole("button", { name: english ? "Close settings" : "关闭设置", exact: true }).click();
      }
      async function controls(english: boolean) {
        const region = panel.getByRole("region", { name: english ? "Read-only GitHub discussion" : "GitHub 只读讨论" });
        const box = region.getByRole("checkbox", { exact: true, name: english
          ? "Recheck GitHub access and commits before showing the discussion" : "展示前再向 GitHub 只读核对一次权限和提交" });
        const button = region.getByRole("button", { exact: true, name: english ? "Load PR discussion" : "读取 PR 讨论" });
        await box.waitFor();
        const id = await box.getAttribute("aria-describedby");
        assert.ok(id);
        assert.equal(await button.getAttribute("aria-describedby"), id);
        const hint = await region.locator("p[id]").innerText();
        assert.equal(await region.locator("p[id]").getAttribute("id"), id);
        assert.match(hint, english
          ? /While checked.*each manual load.*PR metadata one extra time.*never polled.*15 seconds after you click Load.*silently.*in transit/
          : /保持勾选.*每次手动读取.*多读一次 PR 元数据.*不会在后台轮询.*点击读取起 15 秒.*静默撤权.*仍在传输/);
        if (english) assert.doesNotMatch(await region.innerText(), /[一-鿿]/);
        return { box, button };
      }
      assert.equal(await (await controls(false)).box.isChecked(), false);
      await language(true);
      const en = await controls(true);
      assert.equal(await en.box.isChecked(), false);
      assert.equal(requests, 0);
      await en.button.click();
      await title.waitFor();
      await panel.getByText(/15 seconds from the time you click Load/).waitFor();
      assert.equal(requests, 3);
      await en.box.press("Space");
      assert.equal(await en.box.isChecked(), true);
      await title.waitFor({ state: "detached" });
      assert.equal(requests, 3);
      await en.button.click();
      await title.waitFor();
      assert.equal(requests, 7);
      await language(false);
      const zh = await controls(false);
      assert.equal(await zh.box.isChecked(), true);
      assert.equal(requests, 7);
      await zh.button.click();
      await panel.getByText(/快照最多显示 15 秒/).waitFor();
      assert.equal(requests, 11);
      denied = true;
      await zh.button.click();
      await panel.getByRole("alert").waitFor();
      assert.doesNotMatch(await panel.innerText(), /inline fixture|Offline PR/);
      assert.equal(requests, 12);
      console.log("ZH → EN → ZH, exact names and descriptions, keyboard, GET totals 0/3/7/11/12");
      return;
    }
    if (scenario === "ordered display") {
      const title = panel.getByText("Offline PR", { exact: true });
      const grant = await readFile(file);
      // Simulate a relay withholding the terminal event. Record transient
      // insertions even when a later render removes them before assertion.
      await panel.evaluate(el => {
        new MutationObserver(records => {
          if (records.some(r => [...r.addedNodes].some(n => /Offline PR|inline fixture/.test(n.textContent ?? ""))))
            el.dataset.leak = "yes";
        }).observe(el, { childList: true, subtree: true });
        const Base = window.EventSource;
        window.EventSource = class extends Base {
          get readyState() {
            return el.dataset.hold === "yes" && el.dataset.held === "yes" ? Base.OPEN : super.readyState;
          }
          constructor(url: string | URL, init?: EventSourceInit) {
            super(url, init);
            if (!String(url).includes("git-review-events?")) return;
            this.addEventListener("revoked", event => {
              if (el.dataset.hold !== "yes") return;
              event.stopImmediatePropagation();
              el.dataset.held = "yes";
              el.addEventListener("release", () => this.dispatchEvent(new Event("revoked")), { once: true });
            });
            this.addEventListener("error", event => {
              if (el.dataset.hold === "yes") event.stopImmediatePropagation();
            });
          }
        };
      });
      // Hold response delivery independently of the Host's invalidation.
      async function hold(key: string) {
        let release!: () => void, captured!: () => void;
        const gate = new Promise<void>(r => { release = r; });
        const received = new Promise<void>(r => { captured = r; });
        await page.route("**/git-review?*", async route => {
          if (!new URL(route.request().url()).searchParams.has(key)) return route.continue();
          const response = await route.fetch();
          assert.equal(response.ok(), true);
          captured();
          await gate;
          await route.fulfill({ response }).catch(() => {});
        });
        await load.click();
        await received;
        return async () => { release(); await page.unroute("**/git-review?*"); };
      }
      await panel.evaluate(el => { el.dataset.hold = "yes"; });
      const release = await hold("authorization");
      await rm(file);
      await page.waitForSelector(".git-review[data-held=yes]");
      const ack = page.waitForResponse("**/git-review-display");
      await release();
      assert.equal((await ack).status(), 202);
      assert.equal(await panel.getAttribute("data-leak"), null);
      await panel.evaluate(el => { el.dataset.hold = "no"; el.dispatchEvent(new Event("release")); });
      await panel.getByRole("alert").waitFor();
      assert.equal(await panel.getAttribute("data-leak"), null);
      assert.equal(requests, 3);
      await writeFile(file, grant, { mode: 0o600 });
      await panel.getByRole("checkbox", { name: /GitHub/ }).check();
      const data = await hold("pr");
      assert.equal(requests, 6);
      denied = true;
      await data();
      await panel.getByRole("alert").waitFor();
      assert.equal(requests, 7);
      assert.equal(await panel.getAttribute("data-leak"), null);
      denied = false;
      const display = page.waitForRequest("**/git-review-display");
      await load.click();
      await title.waitFor();
      await panel.locator(".git-file").click();
      assert.match(await panel.locator(".git-inline").innerText(), /RIGHT L1 inline fixture/);
      assert.equal(requests, 11);
      const post = await display;
      const replay = await page.evaluate(async ({ url, body }) => (await fetch(url, {
        method: "POST", headers: { "Content-Type": "application/json" }, body,
      })).status, { url: post.url(), body: post.postData() });
      assert.equal(replay, 202);
      assert.equal(requests, 11);
      // An independent manual read getting 403 invalidates an existing view.
      denied = true;
      const url = new URL(`/api/workspaces/${record.candidate_workspace_id}/git-review`, origin);
      const current = post.postDataJSON();
      url.search = new URLSearchParams({ session: current.session, repository: repo.full_name, pr: "7" }).toString();
      assert.equal((await page.request.get(url.href)).ok(), false);
      await title.waitFor({ state: "detached" });
      await panel.getByRole("alert").waitFor();
      assert.equal(requests, 12);
      return;
    }
    await load.click();
    await panel.getByText("Offline PR", { exact: true }).waitFor();
    await panel.locator(".git-file").click();
    assert.match(await panel.locator(".git-inline").innerText(), /RIGHT L1 inline fixture/);
    const grant = await readFile(file);
    const revokedAt = Date.now();
    await rm(file);
    await panel.getByRole("alert").waitFor();
    assert.doesNotMatch(await panel.innerText(), /inline fixture|Offline PR/);
    assert.equal(requests, 3);
    console.log("Local grant removed to cleared UI (ms)", Date.now() - revokedAt);
    await writeFile(file, grant, { mode: 0o600 });
    const title = panel.getByText("Offline PR", { exact: true });
    await load.click();
    await title.waitFor();
    denied = true;
    await load.click();
    await panel.getByRole("alert").waitFor();
    assert.doesNotMatch(await panel.innerText(), /inline fixture|Offline PR/);
    assert.equal(requests, 7);
    denied = false;
    await page.clock.install();
    await load.click();
    await title.waitFor();
    await page.clock.fastForward(61000);
    await title.waitFor({ state: "detached" });
    assert.equal(requests, 10);
    // Hold an authorized response until the user changes the association.
    let hold!: () => void, release!: () => void, finished!: () => void;
    const held = new Promise<void>(resolve => { hold = resolve; });
    const released = new Promise<void>(resolve => { release = resolve; });
    const done = new Promise<void>(resolve => { finished = resolve; });
    await page.route("**/git-review?*", async route => {
      if (!new URL(route.request().url()).searchParams.has("pr")) return route.continue();
      const response = await route.fetch();
      hold();
      await released;
      try { await route.fulfill({ response }); } finally { finished(); }
    });
    await load.click();
    await held;
    await panel.getByLabel("PR 编号").fill("8");
    release();
    await done;
    await page.clock.runFor(250);
    assert.equal(requests, 13);
    assert.doesNotMatch(await panel.innerText(), /inline fixture|Offline PR/);
    await page.unroute("**/git-review?*");
    await panel.getByLabel("PR 编号").fill("7");
    // Detect even a transient insertion, not just the final cleared state.
    await panel.evaluate(el => {
      el.dataset.leaked = "false";
      new MutationObserver(records => {
        if (records.some(record => [...record.addedNodes].some(n => /Offline PR|inline fixture/.test(n.textContent ?? ""))))
          el.dataset.leaked = "true";
      }).observe(el, { childList: true, subtree: true });
    });
    for (const reason of ["expired", "hidden", "revoked"]) {
      let resume!: () => void, ready!: () => void;
      const gate = new Promise<void>(resolve => { resume = resolve; });
      const received = new Promise<void>(resolve => { ready = resolve; });
      await page.route("**/git-review?*", async route => {
        if (!new URL(route.request().url()).searchParams.has("pr")) return route.continue();
        const response = await route.fetch();
        ready();
        await gate;
        await route.fulfill({ response });
      });
      await load.click();
      await received;
      if (reason === "expired") await page.clock.fastForward(61000);
      if (reason === "hidden") await page.evaluate(() => {
        Object.defineProperty(document, "hidden", { value: true, configurable: true });
        document.dispatchEvent(new Event("visibilitychange"));
        Reflect.deleteProperty(document, "hidden");
        document.dispatchEvent(new Event("visibilitychange"));
      });
      if (reason === "revoked") await rm(file);
      resume();
      if (reason !== "hidden") await panel.getByRole("alert").waitFor();
      await page.unroute("**/git-review?*");
      await page.clock.runFor(250);
      assert.equal(await panel.getAttribute("data-leaked"), "false", reason);
    }
    assert.equal(requests, 22);
    // Delay the *last* local confirmation, after the Host already read the grant.
    for (const periodic of [false, true]) {
      await writeFile(file, grant, { mode: 0o600 });
      if (periodic) { await load.click(); await title.waitFor(); }
      let resume!: () => void, ready!: () => void, finished!: () => void;
      const gate = new Promise<void>(r => { resume = r; });
      const held = new Promise<void>(r => { ready = r; });
      const done = new Promise<void>(r => { finished = r; });
      await page.route("**/git-review?*", async route => {
        if (!new URL(route.request().url()).searchParams.has("authorization")) return route.continue();
        const response = await route.fetch();
        assert.equal((await response.json()).result.authorized, true);
        ready();
        await gate;
        try { await route.fulfill({ response }); } catch { /* timed-out request was aborted */ }
        finally { finished(); }
      });
      if (periodic) await page.clock.fastForward(3100);
      else await load.click();
      await held;
      await rm(file);
      await page.clock.fastForward(6500);
      if (periodic) assert.equal(await title.count(), 0);
      resume();
      await done;
      await page.unroute("**/git-review?*");
      await page.clock.runFor(250);
      if (!periodic) assert.equal(await panel.getAttribute("data-leaked"), "false");
      await panel.getByRole("alert").waitFor();
      assert.equal(await title.count(), 0);
    }
    assert.equal(requests, 28);
    await writeFile(file, grant, { mode: 0o600 });
    await load.click();
    await title.waitFor();
    await panel.getByText(/快照最多显示 15 秒/).waitFor();
    await page.clock.fastForward(15000);
    await title.waitFor({ state: "detached" });
    assert.equal(requests, 31);
    assert.doesNotMatch(await panel.innerText(), /inline fixture|Offline PR/);
    // Freeze all UI timers. Revocation must arrive independently while the
    // original positive HTTP response is still held by the browser.
    await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 2000));
    const click = () => load.evaluate((button: HTMLButtonElement) => button.click());
    await panel.evaluate(el => { el.dataset.leaked = "false"; });
    let resume!: () => void, captured!: (url: string) => void, sent!: () => void;
    const gate = new Promise<void>(r => { resume = r; });
    const received = new Promise<string>(r => { captured = r; });
    const delivered = new Promise<void>(r => { sent = r; });
    await page.route("**/git-review?*", async route => {
      const url = route.request().url();
      if (!new URL(url).searchParams.has("authorization")) return route.continue();
      const response = await route.fetch();
      assert.equal((await response.json()).result.authorized, true);
      captured(url);
      await gate;
      try { await route.fulfill({ response }); } catch { /* cancelled on invalidation */ }
      finally { sent(); }
    });
    await click();
    const oldProbe = await received;
    assert.ok(new URL(oldProbe).searchParams.get("watch"));
    await rm(file);
    await page.clock.fastForward(650);
    await panel.getByRole("alert").waitFor();
    await writeFile(file, grant, { mode: 0o600 });
    assert.equal((await page.request.get(oldProbe)).ok(), false);
    resume();
    await delivered;
    await page.unroute("**/git-review?*");
    await page.clock.runFor(100);
    assert.equal(await panel.getAttribute("data-leaked"), "false");
    assert.equal(requests, 34);
    // A failed subscription cannot fall back to accepting the data alone.
    await page.route("**/git-review-events?*", route => route.abort());
    await click();
    await panel.getByRole("alert").waitFor();
    assert.equal(await title.count(), 0);
    assert.equal(requests, 37);
    await page.unroute("**/git-review-events?*");
    await click();
    await title.waitFor();
    await chmod(file, 0o640);
    await title.waitFor({ state: "detached" });
    await chmod(file, 0o600);
    await click();
    await title.waitFor();
    await source.worker.call("command.execute", { command: "/trust deny" });
    await title.waitFor({ state: "detached" });
    await source.worker.call("command.execute", { command: "/trust allow" });
    await click();
    await title.waitFor();
    await host.workspaces.remove(f.input.workspace_id);
    await title.waitFor({ state: "detached" });
    assert.equal(requests, 46);
  } finally {
    await browser?.close();
    await host?.close();
    api.closeAllConnections(); api.close();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await f.close();
  }
});
