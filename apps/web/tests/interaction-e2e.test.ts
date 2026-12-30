// Production browser -> real Web Host -> isolated Rust daemon -> offline Babashka worker.
// No provider credentials, real model calls, or existing daemon/profile are used.
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { chromium, type Page } from "playwright";
import { startWebHost } from "../../web-host/server.js";
import type { SessionSnapshot } from "../src/types.js";

const repository = resolve(import.meta.dirname, "../../..");
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(check: () => Promise<boolean>, message: string) {
  const deadline = Date.now() + 15_000;
  while (!await check()) {
    assert.ok(Date.now() < deadline, message);
    await delay(40);
  }
}

test("production Web trust, cancellation, recovery and composer E2E", { timeout: 120_000 }, async t => {
  const root = await realpath(await mkdtemp("/tmp/qi-web-e2e-"));
  const project = join(root, "project"), initial = join(root, "initial");
  const preset = join(root, "presets", "web-e2e");
  const ptcPreset = join(root, "presets", "web-ptc");
  const artifacts = process.env.QI_AGENT_E2E_ARTIFACTS;
  const env = { QI_AGENT_HOME: join(root, "home"), QI_AGENT_PRESET_USER_ROOT: join(root, "presets") };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  let host: Awaited<ReturnType<typeof startWebHost>> | undefined;
  let daemon: ChildProcess | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  let page: Page | undefined;
  let diagnostics = "";
  const errors: string[] = [];
  const scenario = async (name: string, run: () => Promise<void>) => {
    let failure: unknown;
    await t.test(name, async () => { try { await run(); } catch (error) { failure = error; throw error; } });
    if (failure) throw failure;
  };
  try {
    for (const directory of [project, initial, preset, ptcPreset, env.QI_AGENT_HOME]) await mkdir(directory, { recursive: true });
    await writeFile(join(preset, "preset.edn"), '{:name "离线 E2E" :description "Deterministic browser fixture" :order 0}\n');
    await copyFile(join(repository, "test/fixtures/web-interaction-mock.edn"), join(preset, "agent.edn"));
    await writeFile(join(ptcPreset, "preset.edn"), '{:name "离线 PTC" :order 10}');
    await copyFile(join(repository, "test/fixtures/web-ptc-mock.edn"), join(ptcPreset, "agent.edn"));
    Object.assign(process.env, env);
    host = await startWebHost({codexAuthFile:join(root,"fixture-only-missing-codex-auth.json"), port: 0, workspace: initial, stateDirectory: join(root, "web") });
    const environment = host.sessions.daemonEnvironment;
    daemon = spawn(process.env.QI_AGENT_BIN || join(repository, "apps/tui-rs/target/debug/qi-agent"),
      ["daemon", "serve", "--repository-root", repository, "--config", join(preset, "agent.edn")], {
        cwd: root, stdio: ["ignore", "ignore", "pipe"], env: { ...process.env,
          QI_AGENT_ATTACHMENT_DIR: environment.attachmentDirectory, QI_AGENT_RUNTIME_DIR: environment.runtimeDirectory, QI_AGENT_STATE_DIR: environment.stateDirectory,
          QI_AGENT_PROVIDER_SETTINGS_FILE: environment.providerSettingsPath },
      });
    daemon.stderr?.on("data", bytes => { diagnostics = (diagnostics + bytes.toString()).slice(-8_000); });
    daemon.on("error", error => errors.push(error.message));
    await until(async () => {
      assert.equal(daemon!.exitCode, null, diagnostics);
      return existsSync(join(environment.runtimeDirectory!, "daemon.sock"));
    }, "Isolated daemon did not start");
    browser = await chromium.launch({ headless: true,
      ...(process.env.QI_AGENT_BROWSER_CHANNEL ? { channel: process.env.QI_AGENT_BROWSER_CHANNEL } : {}) });
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, reducedMotion: "reduce" });
    page = await context.newPage();
    page.setDefaultTimeout(12_000);
    page.on("pageerror", error => errors.push(error.message));
    const calls: Array<{ path: string; body: any }> = [];
    let rejectTrust = false, rejectStop = false, rejectApproval = false, dropTrustResponse = false, dropStopResponse = false;
    let holdStop: Promise<void> | null = null;
    const origin = new URL(host.url).origin;
    await page.route("**/*", async route => {
      const request = route.request(), url = new URL(request.url());
      if (url.origin !== origin) { errors.push(`Unexpected external browser request: ${url.origin}`); await route.abort(); return; }
      if (request.method() === "POST") {
        const body = request.postDataJSON(); calls.push({ path: url.pathname, body });
        if (url.pathname === "/api/sessions" && !["web-e2e", "web-ptc"].includes(body.presetId)) {
          errors.push("Attempted a non-fixture preset");
          await route.fulfill({ status: 400, json: { ok: false, error: { message: "Only the offline fixture is allowed" } } }); return;
        }
        if (body.method === "command.execute" && body.params.command === "/trust allow" && rejectTrust) {
          rejectTrust = false;
          await route.fulfill({ status: 400, json: { ok: false, error: { message: "Injected trust save failure" } } }); return;
        }
        if (body.method === "command.execute" && body.params.command === "/trust allow" && dropTrustResponse) {
          dropTrustResponse = false;
          assert.ok((await route.fetch()).ok(), "Trust mutation did not reach the real worker");
          await route.abort("failed"); return;
        }
        if (body.method === "turn.abort") {
          if (rejectStop) {
            rejectStop = false;
            await route.fulfill({ status: 503, json: { ok: false, error: { message: "Injected stop failure" } } }); return;
          }
          if (holdStop) await holdStop;
          if (dropStopResponse) {
            dropStopResponse = false;
            assert.ok((await route.fetch()).ok(), "Stop did not reach the real worker");
            await route.abort("failed"); return;
          }
        }
        if (body.method === "interaction.resolve" && rejectApproval) {
          rejectApproval = false;
          await route.fulfill({ status: 503, json: { ok: false, error: { message: "Injected approval failure" } } }); return;
        }
      }
      await route.continue();
    });
    const p = page;
    const input = p.getByRole("textbox", { name: "给代理发送消息", exact: true });
    const submitCount = () => calls.filter(call => ["turn.submit", "turn.steer", "turn.follow-up"].includes(call.body.method)).length;
    const rpc = async <T,>(sessionId: string, method: string): Promise<T> => {
      const response = await p.request.post(`${origin}/api/sessions/${sessionId}/rpc`, { data: { method, params: {} } });
      const body = await response.json(); assert.equal(body.ok, true, JSON.stringify(body)); return body.result;
    };
    const latestSession = async (path: string) => {
      const workspace = host!.workspaces.list().find(workspace => workspace.path === path)!;
      const sessions = await host!.sessions.list(workspace); assert.equal(sessions.length, 1); return sessions[0];
    };
    const reopen = async (path: string) => {
      await p.reload();
      const workspace = host!.workspaces.list().find(workspace => workspace.path === path)!;
      const group = p.getByRole("navigation", { name: "会话列表" }).getByRole("group", { name: workspace.name, exact: true });
      await group.locator(".session-link").first().click();
      await p.waitForURL(url => new URLSearchParams(url.hash.slice(1)).get("workspace") === workspace.id);
      await p.locator(".session-header-title button").waitFor();
    };
    const add = async (path: string, presetId = "web-e2e") => {
      await p.getByRole("button", { name: "Agent 模式", exact: true }).click();
      await p.locator(`[role="menuitemradio"][data-preset-id="${presetId}"]`).click();
      await p.getByRole("button", { name: "选择工作区", exact: true }).click();
      await p.getByRole("menuitem", { name: "添加工作区…", exact: true }).click();
      const picker = p.getByRole("dialog", { name: "添加工作区", exact: true });
      await until(async () => await picker.getByRole("button", { name: "添加工作区", exact: true }).isEnabled(), "Directory listing did not finish");
      await picker.getByRole("textbox", { name: "文件夹路径" }).fill(path);
      assert.equal(await picker.getByRole("textbox", { name: "文件夹路径" }).inputValue(), path);
      await picker.getByRole("button", { name: "添加工作区", exact: true }).click();
      await until(async () => host!.workspaces.list().some(workspace => workspace.path === path), `Wrong project added: ${path}`);
      await picker.waitFor({ state: "hidden" });
    };
    const trustDialog = p.getByRole("dialog", { name: "是否信任这个项目？", exact: true });
    await p.goto(host.url);

    await scenario("adding a project asks before any turn, cancel preserves the draft and failure never submits", async () => {
      await add(project);
      await trustDialog.waitFor();
      assert.match(await trustDialog.innerText(), new RegExp(project));
      assert.equal(submitCount(), 0);
      const session = await latestSession(project);
      const snapshot = await rpc<SessionSnapshot>(session.id, "session.snapshot");
      assert.equal(snapshot.trust?.decision, "deny"); assert.equal(snapshot.trust?.["explicit?"], false);
      assert.equal(snapshot.events.filter(event => event.type === "step/start").length, 0);
      await trustDialog.getByRole("button", { name: "取消", exact: true }).click();
      await input.fill("请执行离线测试命令"); await input.press("Enter");
      await trustDialog.waitFor();
      await trustDialog.getByRole("button", { name: "取消", exact: true }).click();
      assert.equal(await input.inputValue(), "请执行离线测试命令"); assert.equal(submitCount(), 0);
      await input.press("Enter"); await trustDialog.waitFor(); rejectTrust = true;
      await trustDialog.getByRole("button", { name: "信任并继续", exact: true }).click();
      await trustDialog.getByRole("alert").filter({ hasText: "Injected trust save failure" }).waitFor();
      assert.equal(submitCount(), 0); assert.equal(existsSync(join(project, "approval.txt")), false);
      dropTrustResponse = true;
      await trustDialog.getByRole("button", { name: "信任并继续", exact: true }).click();
      await trustDialog.getByRole("alert").filter({ hasText: "操作结果尚未确认" }).waitFor();
      assert.equal(submitCount(), 0);
      assert.equal((await rpc<SessionSnapshot>(session.id, "session.snapshot")).trust?.decision, "allow");
      const trustWrites = calls.filter(call => call.body.params?.command === "/trust allow").length;
      await trustDialog.getByRole("button", { name: "信任并继续", exact: true }).click();
      await p.getByRole("region", { name: "待确认操作", exact: true }).waitFor();
      assert.equal(calls.filter(call => call.body.params?.command === "/trust allow").length, trustWrites);
      assert.equal(submitCount(), 1);
      assert.equal((await rpc<SessionSnapshot>(session.id, "session.snapshot")).trust?.decision, "allow");
      assert.equal(existsSync(join(project, "approval.txt")), false);
    });

    await scenario("stop works inside approval, handles failure, suppresses repeat clicks and survives refresh", async () => {
      const session = await latestSession(project);
      const approval = p.getByRole("region", { name: "待确认操作", exact: true });
      await p.getByRole("button", { name: "待处理", exact: true }).click();
      await p.locator(".review-result").filter({ hasText: "在线 · 待审批" }).click();
      await approval.waitFor();
      await until(async () => approval.evaluate(el => el.contains(document.activeElement)), "Approval not focused");
      assert.equal(await p.getByRole("dialog").count(), 0, "Approval must leave the conversation accessible");
      await p.getByRole("tab", { name: "轨迹", exact: true }).click();
      await p.getByRole("tab", { name: "对话", exact: true }).click();
      await input.fill("审批期间保留的草稿");
      await input.press("Enter");
      assert.equal(submitCount(), 1, "Pending approval must block keyboard submission");
      assert.equal(await input.inputValue(), "审批期间保留的草稿");
      await p.setViewportSize({ width: 375, height: 840 });
      await until(async () => {
        const bounds = await approval.boundingBox();
        return !!bounds && bounds.x >= 0 && bounds.x + bounds.width <= 375 && bounds.y >= 0 && bounds.y + bounds.height <= 840;
      }, "Approval must remain within the narrow viewport after responsive layout commits");
      // Chromium may acknowledge viewport changes before the responsive layout commits.
      await until(async () => {
        const buttons = await approval.getByRole("button").all();
        const boxes = await Promise.all(buttons.map(button => button.boundingBox()));
        return boxes.length > 0 && boxes.every(box => box && box.height >= 44);
      }, "Approval buttons must reach the required 44px mobile hit target after resize");
      await p.setViewportSize({ width: 1440, height: 1000 });
      // A second client can queue a follow-up while the browser is awaiting approval.
      const upload = await p.request.post(`${origin}/api/workspaces/${session.workspaceId}/attachments`, {
        data: { name: "queued.txt", mime: "text/plain", base64: "b2s=" },
      });
      const file = await upload.json();
      assert.equal(file.ok, true, JSON.stringify(file));
      const queued = await p.request.post(`${origin}/api/sessions/${session.id}/rpc`, {
        data: { method: "turn.follow-up", commandId: "fixture-queued-restore",
          params: { message: [{ type: "text", text: "待恢复的内容" }, file.result] } },
      });
      const admission = await queued.json(); assert.equal(admission.ok, true, JSON.stringify(admission));
      rejectStop = true;
      await approval.getByRole("button", { name: "停止运行", exact: true }).click();
      await approval.getByRole("alert").filter({ hasText: "Injected stop failure" }).waitFor();
      assert.equal((await rpc<SessionSnapshot>(session.id, "session.snapshot")).interactions.length, 1);
      let release!: () => void; holdStop = new Promise<void>(resolve => { release = resolve; });
      const before = calls.filter(call => call.body.method === "turn.abort").length;
      await approval.getByRole("button", { name: "停止运行", exact: true }).click();
      await until(async () => calls.filter(call => call.body.method === "turn.abort").length === before + 1, "Stop was not sent");
      assert.equal(await approval.getByRole("button", { name: "正在停止…", exact: true }).isDisabled(), true);
      assert.equal(await approval.getByRole("button", { name: "Allow once", exact: true }).isDisabled(), true);
      release(); holdStop = null;
      await approval.waitFor({ state: "hidden" });
      await until(async () => (await rpc<SessionSnapshot>(session.id, "session.snapshot")).state.phase === "idle", "Runtime did not stop");
      assert.equal((await rpc<SessionSnapshot>(session.id, "session.snapshot")).interactions.length, 0);
      assert.equal(existsSync(join(project, "approval.txt")), false);
      assert.equal(await input.inputValue(), "审批期间保留的草稿");
      await reopen(project);
      await p.getByRole("button", { name: "发送消息", exact: true }).waitFor();
      assert.equal(await p.getByRole("dialog").count(), 0);
      await p.getByRole("button", { name: "恢复到草稿" }).click();
      await p.locator(".attachment-list").getByText("queued.txt").waitFor();
      assert.equal(await input.inputValue(), "待恢复的内容");
      assert.equal(submitCount(), 1);
      await p.getByRole("button", { name: "移除 queued.txt" }).click();
      await input.fill("停止后继续对话"); await input.press("Enter");
      await p.locator(".timeline").getByText("Offline continuation complete.", { exact: true }).waitFor();
      assert.equal(submitCount(), 2);
      assert.equal(existsSync(join(project, "approval.txt")), false);
    });

    await scenario("composer menu, IME, multiline draft, focus and responsive geometry remain usable", async () => {
      await input.fill("中文输入");
      await input.dispatchEvent("keydown", { key: "Enter", code: "Enter", isComposing: true });
      assert.equal(await input.inputValue(), "中文输入"); assert.equal(submitCount(), 2);
      await input.press("Shift+Enter"); assert.match(await input.inputValue(), /\n/);
      await p.getByRole("button", { name: "添加附件与工具", exact: true }).click();
      await p.getByRole("menuitem", { name: "添加附件", exact: true }).waitFor();
      await p.keyboard.press("Escape");
      assert.equal(await p.getByRole("button", { name: "添加附件与工具" }).evaluate(node => node === document.activeElement), true);
      assert.equal(await p.getByRole("menu", { name: "附件与工具" }).count(), 0);
      await input.fill("");
      for (const width of [1440, 768, 414, 375, 320]) {
        await p.setViewportSize({ width, height: 900 });
        assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `Overflow at ${width}`);
        const box = await p.locator(".composer").boundingBox(); assert.ok(box && box.height < 165, JSON.stringify(box));
        for (const selector of [".composer-tools > button", ".send-button", ".permission-trigger", ".model-trigger"]) {
          const rect = await p.locator(selector).boundingBox();
          assert.ok(rect && rect.x >= 0 && rect.x + rect.width <= width && rect.height >= 28, `${width}: ${selector} ${JSON.stringify(rect)}`);
          const hitTarget = await p.locator(selector).evaluate(element => {
            const b = element.getBoundingClientRect(), pseudo = getComputedStyle(element, "::before");
            const x = b.x + b.width / 2, y = b.y + b.height / 2;
            return parseFloat(pseudo.width) >= 44 && parseFloat(pseudo.height) >= 44
              && [y - 21, y + 21].every(probeY => { const hit = document.elementFromPoint(x, probeY); return hit === element || !!hit && element.contains(hit); });
          });
          assert.equal(hitTarget, true, `${width}: ${selector} keeps a real 44px hit target around source-sized chrome`);
        }
        if (artifacts && [1440, 375].includes(width)) {
          await mkdir(artifacts, { recursive: true }); await p.screenshot({ path: join(artifacts, `composer-${width}.png`) });
        }
      }
      await p.setViewportSize({ width: 1440, height: 1000 });
    });

    await scenario("stop cancels a blocking direct-command approval even when no model turn is running", async () => {
      const session = await latestSession(project);
      const endpoint = `${origin}/api/sessions/${session.id}/rpc`;
      const created = await p.request.post(endpoint, { data: { method: "planning.create", params: {
        title: "Direct approval cancellation", steps: [{ id: "check", title: "Check offline data" }],
      } } });
      const plan = await created.json(); assert.equal(plan.ok, true, JSON.stringify(plan));
      const submission = p.request.post(endpoint, { data: { method: "planning.submit", params: { expected_revision: plan.result.plan.revision } } });
      const approval = p.getByRole("region", { name: "待确认操作", exact: true }).filter({ hasText: "Approve plan: Direct approval cancellation" });
      await approval.waitFor();
      const pending = await host!.sessions.review(session.workspaceId);
      assert.ok(pending.items.some(row => row.sessionId === session.id && row.state === "approval"));
      dropStopResponse = true;
      const stops = calls.filter(call => call.body.method === "turn.abort").length;
      await approval.getByRole("button", { name: "停止运行", exact: true }).click();
      await approval.waitFor({ state: "hidden" });
      const result = await (await submission).json(); assert.equal(result.ok, false);
      assert.match(result.error.message, /cancelled/i);
      const snapshot = await rpc<SessionSnapshot>(session.id, "session.snapshot");
      assert.equal(snapshot.state.phase, "idle"); assert.equal(snapshot.interactions.length, 0);
      const state = await rpc<{ plan: { status: string } }>(session.id, "planning.show");
      assert.equal(state.plan.status, "paused");
      assert.equal(existsSync(join(project, "approval.txt")), false);
      const reconcile = p.getByRole("button", { name: "核对结果", exact: true });
      await reconcile.click();
      await reconcile.waitFor({ state: "hidden" });
      assert.equal(calls.filter(call => call.body.method === "turn.abort").length, stops + 1);
    });

    await scenario("trust inheritance is respected and an approved real write succeeds only after approval", async () => {
      const child = join(project, "child"); await mkdir(child);
      await p.locator(".new-session").click(); await add(child);
      await until(async () => (await host!.sessions.listAll()).some(session => session.workspaceId === host!.workspaces.list().find(workspace => workspace.path === child)?.id), "Child draft missing");
      await until(async () => await input.isEnabled(), "Child trust check did not finish");
      assert.equal(await trustDialog.count(), 0);
      const session = await latestSession(child);
      const status = await rpc<SessionSnapshot>(session.id, "session.snapshot");
      assert.equal(status.trust?.decision, "allow"); assert.equal(status.trust?.["matched-root"], project);
      await input.fill("允许测试写入"); await input.press("Enter");
      const approval = p.getByRole("region", { name: "待确认操作", exact: true }); await approval.waitFor();
      assert.equal(existsSync(join(child, "approval.txt")), false);
      await input.fill("确认操作后继续编辑的草稿");
      rejectApproval = true;
      await approval.getByRole("button", { name: "Allow once", exact: true }).click();
      await approval.getByRole("alert").filter({ hasText: "Injected approval failure" }).waitFor();
      assert.equal((await rpc<SessionSnapshot>(session.id, "session.snapshot")).interactions.length, 1);
      assert.equal(existsSync(join(child, "approval.txt")), false);
      await approval.getByRole("button", { name: "Allow once", exact: true }).click();
      await p.locator(".timeline").getByText("Offline continuation complete.", { exact: true }).waitFor();
      assert.equal(await readFile(join(child, "approval.txt"), "utf8"), "approved by browser");
      assert.equal(existsSync(join(project, "approval.txt")), false);
      assert.equal(await input.inputValue(), "确认操作后继续编辑的草稿");
    });

    await scenario("trust management revokes an inherited directory without changing parent trust or submitting a draft", async () => {
      const child = join(project, "child"), session = await latestSession(child);
      const before = submitCount(), writes = calls.filter(call => call.body.params?.command === "/trust deny").length;
      const manage = p.getByRole("dialog", { name: "项目信任", exact: true });
      const openTrust = async () => {
        const banner = p.locator(".composer-trust").getByRole("button", { name: "管理项目信任", exact: true });
        if (await banner.isVisible()) await banner.click();
        else { await p.locator(".permission-trigger").click(); await p.getByRole("menuitem", { name: "管理项目信任", exact: true }).click(); }
      };
      await input.fill("管理信任时保留的草稿"); await openTrust();
      await manage.getByText("继承自父目录", { exact: true }).waitFor();
      assert.equal(await manage.getByText(project, { exact: true }).count(), 1);
      if (artifacts) await p.screenshot({ path: join(artifacts, "trust-real-inherited-1440.png") });
      await manage.getByRole("button", { name: "返回", exact: true }).click();
      assert.equal(submitCount(), before); assert.equal(await input.inputValue(), "管理信任时保留的草稿");
      await openTrust(); await manage.getByText(child, { exact: true }).waitFor();
      await p.setViewportSize({ width: 390, height: 844 });
      if (artifacts) await p.screenshot({ path: join(artifacts, "trust-real-inherited-390.png") });
      assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await manage.getByRole("button", { name: "撤销信任", exact: true }).evaluate(button => {
        if (!(button instanceof HTMLButtonElement)) throw new Error("Expected a native trust action button");
        button.click(); button.click();
      });
      await manage.waitFor({ state: "hidden" });
      const restricted = await rpc<SessionSnapshot>(session.id, "session.snapshot");
      assert.equal(restricted.trust?.decision, "deny"); assert.equal(restricted.trust?.["matched-root"], child);
      const parent = await latestSession(project);
      assert.equal((await rpc<SessionSnapshot>(parent.id, "session.snapshot")).trust?.decision, "allow");
      assert.equal(calls.filter(call => call.body.params?.command === "/trust deny").length, writes + 1);
      assert.equal(submitCount(), before); assert.equal(await readFile(join(child, "approval.txt"), "utf8"), "approved by browser", "revoking trust cannot undo an already approved write");
      assert.equal(await input.inputValue(), "管理信任时保留的草稿"); await p.setViewportSize({ width: 1440, height: 1000 });
      await reopen(child); assert.match(await p.locator(".composer-trust").innerText(), /项目受限/);
      const persisted = await readFile(join(env.QI_AGENT_HOME, "trust.edn"), "utf8");
      assert.ok(persisted.includes(child) && persisted.includes(":deny"));
      if (artifacts) await p.screenshot({ path: join(artifacts, "trust-real-revoked-reload.png") });
      await openTrust(); await manage.getByRole("button", { name: "信任项目", exact: true }).click(); await manage.waitFor({ state: "hidden" });
      assert.equal((await rpc<SessionSnapshot>(session.id, "session.snapshot")).trust?.decision, "allow"); assert.equal(submitCount(), before);
    });

    await scenario("declining trust persists, stays visible and does not trust a sibling project", async () => {
      const restricted = join(root, "restricted"); await mkdir(restricted);
      await p.locator(".new-session").click(); await add(restricted); await trustDialog.waitFor();
      await trustDialog.getByRole("button", { name: "保持受限", exact: true }).click();
      await trustDialog.waitFor({ state: "hidden" });
      await p.locator(".composer-trust").waitFor();
      const session = await latestSession(restricted);
      const snapshot = await rpc<SessionSnapshot>(session.id, "session.snapshot");
      assert.equal(snapshot.trust?.decision, "deny"); assert.equal(snapshot.trust?.["explicit?"], true);
      await input.fill("受限模式执行测试"); await input.press("Enter");
      await p.locator(".timeline").getByText("Offline continuation complete.", { exact: true }).waitFor();
      assert.equal(existsSync(join(restricted, "approval.txt")), false);
      assert.equal(await trustDialog.count(), 0);
      const final = await rpc<SessionSnapshot>(session.id, "session.snapshot");
      assert.ok(final.events.some(event => event.type === "tool/result" && JSON.stringify(event.data).includes("requires a trusted project")));
      await reopen(restricted); await p.locator(".composer-trust").waitFor();
      assert.equal(await trustDialog.count(), 0);
    });

    await scenario("after disconnect a duplicate session ID writes only to the selected workspace", async () => {
      // Reuse the restricted fixture as B. No additional trust decision is needed.
      const projects = [initial, join(root, "restricted")].map(path => host!.workspaces.list().find(row => row.path === path)!);
      const files: string[] = [];
      for (const workspace of projects) {
        const directory = join(workspace.path, ".qi-agent", "sessions");
        await mkdir(directory, { recursive: true });
        const file = join(directory, "duplicate.jsonl");
        await writeFile(file, JSON.stringify({ type: "session/start", id: "s1", seq: 1,
          at: "2026-12-28T00:00:00Z", data: { session_id: "same" } }) + "\n");
        files.push(file);
        assert.equal((await host!.sessions.list(workspace)).filter(entry => entry.id === "same").length, 1);
      }
      const selected = projects[1], marker = "duplicate-workspace-durable-marker";
      const route = `#workspace=${selected.id}&session=same`;
      await p.goto(`${origin}/?duplicate=1${route}`);
      await p.locator(".session-header-title button").waitFor();
      await p.locator(".composer-trust").waitFor();
      assert.equal(new URL(p.url()).hash, route);
      const requests: Array<string | null> = [];
      await p.route("**/api/sessions/same/rpc*", async intercepted => {
        const request = intercepted.request();
        if (request.postDataJSON().method === "turn.submit") {
          requests.push(new URL(request.url()).searchParams.get("workspace"));
          const worker = await host!.sessions.worker("same", selected.id);
          await worker.close();
        }
        await intercepted.fallback();
      });
      const counts = async () => Promise.all(files.map(async file => (await readFile(file, "utf8"))
        .split("\n").slice(0, -1).filter(line => {
          const event = JSON.parse(line);
          return event.type === "message" && event.data.message?.role === "user" && event.data.message.content === marker;
        }).length));
      await input.fill(marker); await input.press("Enter");
      await until(async () => (await counts()).some(Boolean), "No durable user message after disconnect");
      const durable = await counts();
      console.log(JSON.stringify({ duplicateSession: "same", selected: selected.id, requests, durableUserMessages: { A: durable[0], B: durable[1] } }));
      assert.deepEqual(durable, [0, 1], "The user message must be persisted exactly once in B and never in A");
      assert.deepEqual(requests, [selected.id]);
      await p.locator(".timeline").getByText("Offline continuation complete.", { exact: true }).waitFor();
      assert.deepEqual(await counts(), [0, 1]);
    });

    await scenario("a finishing run cannot unlock a new submission while its stop request is still in flight", async () => {
      const raceProject = join(project, "finish-during-stop"); await mkdir(raceProject);
      await p.locator(".new-session").click(); await add(raceProject);
      await until(async () => await input.isEnabled(), "Race project did not finish loading");
      await input.fill("等待审批时结束原任务"); await input.press("Enter");
      const approval = p.getByRole("region", { name: "待确认操作", exact: true }); await approval.waitFor();
      const session = await latestSession(raceProject);
      const snapshot = await rpc<SessionSnapshot>(session.id, "session.snapshot");
      const before = submitCount();
      let release!: () => void; holdStop = new Promise<void>(resolve => { release = resolve; });
      try {
        await approval.getByRole("button", { name: "停止运行", exact: true }).click();
        // Another client resolves the old turn while the browser's abort is delayed.
        const response = await p.request.post(`${origin}/api/sessions/${session.id}/rpc`, { data: {
          method: "interaction.resolve", params: { id: snapshot.interactions[0].id, decision: "deny" },
        } });
        assert.equal((await response.json()).ok, true);
        await approval.waitFor({ state: "hidden" });
        await p.locator(".timeline").getByText("Offline continuation complete.", { exact: true }).waitFor();
        await until(async () => (await rpc<SessionSnapshot>(session.id, "session.snapshot")).state.phase === "idle", "Original turn did not finish");
        await input.fill("停止确认后再发送的新任务"); await input.press("Enter");
        assert.equal(submitCount(), before, "New work was sent before the earlier abort completed");
        assert.equal(await input.inputValue(), "停止确认后再发送的新任务");
        assert.equal(await p.getByRole("button", { name: "正在停止", exact: true }).isDisabled(), true);
      } finally { release(); holdStop = null; }
      await p.getByRole("button", { name: "发送消息", exact: true }).waitFor();
      await input.press("Enter");
      await p.locator(".timeline").getByText("Offline follow-up complete.", { exact: true }).waitFor();
      assert.equal(submitCount(), before + 1);
      assert.equal(existsSync(join(raceProject, "approval.txt")), false);
    });
    await scenario("workspace Markdown links use authorized preview and actual sandboxed new-tab content", async () => {
      const projectPath = join(project, "finish-during-stop");
      await writeFile(join(projectPath, "guide.md"), "# Actual link fixture\n[Related file](result.md)\n[Static page](result.html)\n[Blocked fixture](.env)\n[Root escape](../outside.md)\n");
      await writeFile(join(projectPath, "result.md"), "# Actual linked file\nOffline content loaded through the real Host.\n");
      await writeFile(join(projectPath, "result.html"), "<h1>Sandboxed linked HTML</h1><script>window.fixtureScriptRan=true</script>");
      await writeFile(join(projectPath, ".env"), "TASK_ONLY_SECRET_FIXTURE=true\n");
      const before = submitCount();
      await p.keyboard.press("Alt+Shift+KeyF");
      const files = p.getByRole("complementary", { name: "工作区文件", exact: true }); await files.waitFor();
      await files.locator(".workspace-file-list").getByRole("button", { name: "guide.md", exact: true }).click();
      await files.getByRole("heading", { name: "Actual link fixture", exact: true }).waitFor();
      const related = files.getByRole("link", { name: "Related file", exact: true });
      const contentUrl = await related.getAttribute("href"); assert.ok(contentUrl);
      const response = await p.request.get(origin + contentUrl);
      assert.equal(response.status(), 200); assert.match(response.headers()["content-security-policy"], /sandbox/);
      assert.match(response.headers()["content-security-policy"], /default-src 'none'/);
      assert.match(await response.text(), /Actual linked file/);
      // noopener intentionally removes the opener relationship; observe the context's new page.
      const popupPromise = p.context().waitForEvent("page"); await files.getByRole("link", { name: "Static page", exact: true }).click({ modifiers: ["Meta"] });
      const popup = await popupPromise; await popup.waitForLoadState("domcontentloaded");
      assert.match(await popup.locator("body").innerText(), /Sandboxed linked HTML/);
      assert.equal(await popup.evaluate(() => (window as Window & { fixtureScriptRan?: boolean }).fixtureScriptRan), undefined);
      assert.equal(await popup.evaluate(() => window.opener === null), true);
      if (artifacts) await popup.screenshot({ path: join(artifacts, "interaction-real-file-new-tab.png") });
      await popup.close();
      await related.click(); await files.getByRole("heading", { name: "Actual linked file", exact: true }).waitFor();
      await files.getByRole("button", { name: "返回文件", exact: true }).click();
      await files.locator(".workspace-file-list").getByRole("button", { name: "guide.md", exact: true }).click();
      const blocked = files.getByRole("link", { name: "Blocked fixture", exact: true });
      const denied = await p.request.get(origin + await blocked.getAttribute("href")); assert.equal(denied.status(), 400);
      assert.equal((await denied.json()).ok, false);
      await blocked.click(); await files.getByRole("alert").waitFor();
      assert.equal(await files.getByText("TASK_ONLY_SECRET_FIXTURE=true", { exact: true }).count(), 0);
      if (artifacts) await p.screenshot({ path: join(artifacts, "interaction-real-file-denied.png") });
      assert.equal(submitCount(), before, "file navigation cannot submit a turn or approval");
      await files.getByRole("button", { name: "关闭文件面板", exact: true }).click();
    });
    await scenario("MCP import, explicit connection, tool selection, model approval and revocation", async () => {
      const requests: string[] = [];
      const listener = createServer(async (req, res) => {
        let body = "";
        for await (const chunk of req) body += chunk;
        const { method, id, params } = JSON.parse(body);
        requests.push(method === "tools/call" ? params.name : method);
        const result = method === "server/discover"
          ? { resultType: "complete", supportedVersions: ["2026-07-28"], capabilities: { tools: {} },
              _meta: { "io.modelcontextprotocol/serverInfo": { name: "fixture", version: "1" } } }
          : method === "tools/list" ? { tools: [{ name: "echo", inputSchema: { type: "object" } }] }
          : { content: [{ type: "text", text: "isolated result" }] };
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
      });
      listener.listen(0, "127.0.0.1");
      await once(listener, "listening");
      try {
        const address = listener.address(); assert.ok(address && typeof address === "object");
        const folder = join(root, "mcp"); await mkdir(folder);
        const profile = (await readFile(join(repository, "test/fixtures/web-interaction-mock.edn"), "utf8"))
          .replace("{:ns qi.plugins.runtime", "{:ns qi.plugins.mcp-client}\n  {:ns qi.plugins.runtime")
          .replace('[{:message {:role "assistant"', '[{:message {:role "assistant" :content "Ready for import."} :finish-reason "stop"} {:message {:role "assistant"')
          .replace(/:name "write"\s+:arguments ".*"/, ':name "mcp__local__echo" :arguments "{}"');
        assert.ok(profile.includes('"mcp__local__echo"'));
        await writeFile(join(preset, "agent.edn"), profile);
        await p.locator(".new-session").click(); await add(folder);
        await trustDialog.getByRole("button", { name: "信任并继续", exact: true }).click();
        await trustDialog.waitFor({ state: "hidden" });
        await input.fill("Start offline session"); await input.press("Enter");
        await p.locator(".timeline").getByText("Ready for import.", { exact: true }).waitFor();
        const panel = p.locator(".mcp-panel");
        const button = (name: string) => panel.getByRole("button", { name, exact: true });
        const approve = async () => {
          const approval = p.getByRole("region", { name: "待确认操作", exact: true });
          await approval.getByRole("button", { name: "Allow once", exact: true }).click();
          await approval.waitFor({ state: "hidden" });
        };
        const open = async () => {
          await p.locator('button[title="插件（打开会话后可用）"]').click();
          await panel.locator("summary").click();
        };
        await open();
        await panel.locator("textarea").fill(`[mcp_servers.local]\nurl = "http://127.0.0.1:${address.port}/mcp"`);
        await button("预览配置").click();
        assert.deepEqual(requests, []);
        await button("确认新增 1 台").click(); await approve();
        await button("连接").waitFor();
        assert.deepEqual(requests, []);
        await button("连接").click(); await approve();
        await panel.getByRole("checkbox", { name: "mcp__local__echo" }).check();
        await button("应用选择").click(); await approve();
        await panel.getByText("已开放 1 / 1").waitFor();
        const active = await latestSession(folder);
        const previously = (await rpc<any>(active.id, "mcp.status")).servers[0];
        const addition = `[mcp_servers.second]\nurl = "http://127.0.0.1:${address.port}/mcp"`;
        await panel.locator("textarea").fill(addition);
        await button("预览配置").click(); await button("取消").click();
        assert.deepEqual((await rpc<any>(active.id, "mcp.status")).servers, [previously]);
        await panel.locator("textarea").fill(addition);
        await button("预览配置").click();
        await button("确认新增 1 台").click(); await approve();
        await panel.getByText("已开放 0 / 0").waitFor();
        const added = (await rpc<any>(active.id, "mcp.status")).servers;
        assert.deepEqual(added[0], previously);
        assert.equal(added[1].connected, false);
        assert.deepEqual(added[1].selected, []);
        assert.deepEqual(requests, ["server/discover", "tools/list"]);
        await p.getByRole("button", { name: "关闭工作台" }).click();
        await input.fill("Use the offline tool"); await input.press("Enter");
        await p.getByRole("region", { name: "待确认操作" }).filter({ hasText: "mcp__local__echo" }).waitFor();
        assert.equal(requests.length, 2);
        await approve();
        await p.locator(".timeline").getByText("Offline continuation complete.", { exact: true }).waitFor();
        assert.deepEqual(requests, ["server/discover", "tools/list", "echo"]);
        await open(); await button("撤销全部").click();
        await panel.getByText("已开放 0 / 1").waitFor();
        const session = await latestSession(folder);
        const runtime = await rpc<{ tools: { name: string }[] }>(session.id, "runtime.status");
        assert.ok(!runtime.tools.some(tool => tool.name.startsWith("mcp__")));
        await p.getByRole("button", { name: "关闭工作台" }).click();
      } finally { listener.close(); listener.closeAllConnections(); }
    });
    await scenario("model continuation preserves history and completed tool effects across refresh", async () => {
      const continuationProject = join(root, "continuation");
      await mkdir(continuationProject);
      const profile = (await readFile(join(repository, "test/fixtures/web-interaction-mock.edn"), "utf8"))
        .replace('"Offline continuation complete."}\n              :finish-reason "stop"',
          '"Partial model output."}\n              :finish-reason "length"')
        .replace("Offline follow-up complete.", "Recovered model answer.");
      assert.ok(profile.includes(':finish-reason "length"'));
      await writeFile(join(preset, "agent.edn"), profile);
      await p.locator(".new-session").click();
      await add(continuationProject);
      await trustDialog.waitFor();
      await trustDialog.getByRole("button", { name: "信任并继续", exact: true }).click();
      await trustDialog.waitFor({ state: "hidden" });
      await input.fill("Write the file once, then report the result.");
      await input.press("Enter");
      const approval = p.getByRole("region", { name: "待确认操作", exact: true });
      await approval.waitFor();
      await approval.getByRole("button", { name: "Allow once", exact: true }).click();
      await p.getByRole("button", { name: "继续生成", exact: true }).waitFor();
      const session = await latestSession(continuationProject);
      const before = await rpc<SessionSnapshot>(session.id, "session.snapshot");
      const failed = before.events.filter(event => event.type === "agent/run/end").at(-1)!;
      assert.equal(failed.data.reason, "output-limit");
      assert.equal(await readFile(join(continuationProject, "approval.txt"), "utf8"), "approved by browser");
      await reopen(continuationProject);
      await input.fill("Unsent draft stays here");
      await p.getByRole("button", { name: "继续生成", exact: true }).click();
      await p.getByText("Recovered model answer.", { exact: true }).waitFor();
      await until(async () => (await rpc<SessionSnapshot>(session.id, "session.snapshot")).state.phase === "idle", "Continuation did not settle");
      const after = await rpc<SessionSnapshot>(session.id, "session.snapshot");
      assert.equal(after.events.filter(event => event.type === "message"
        && (event.data.message as { role?: string } | undefined)?.role === "user").length, 1);
      assert.equal(after.events.filter(event => event.type === "tool/call").length, 1, "Completed tool must not replay");
      const receipt = after.events.filter(event => event.type === "agent/continuation");
      assert.equal(receipt.length, 1);
      assert.equal(receipt[0].data["previous-run-id"], failed.data["run-id"]);
      assert.equal(after.events.filter(event => event.type === "agent/run/end").at(-1)!.data.status, "completed");
      assert.equal(await input.inputValue(), "Unsent draft stays here");
      assert.equal(await p.getByRole("button", { name: "继续生成", exact: true }).count(), 0);
      if (artifacts) await p.screenshot({ path: join(artifacts, "harness-real-continuation.png") });
    });
    await scenario("branch from a durable turn without replaying a write or rolling back files", async () => {
      const continuationProject = join(root, "continuation");
      const session = await latestSession(continuationProject);
      const before = await rpc<SessionSnapshot>(session.id, "session.snapshot");
      const end = before.events.filter(e => e.type === "agent/run/end").at(-1)!;
      const file = join(continuationProject, "approval.txt");
      await writeFile(file, "newer working tree");
      const submissions = submitCount();
      await p.reload();
      await p.getByText("轮次操作", { exact: true }).last().click();
      p.once("dialog", dialog => void dialog.accept());
      const response = p.waitForResponse(r => {
        const url = new URL(r.url());
        return url.pathname === `/api/sessions/${encodeURIComponent(session.id)}/fork`
          && url.searchParams.get("workspace") === session.workspaceId;
      });
      await p.getByRole("button", { name: "从这里分支" }).last().click();
      const fork = await (await response).json();
      assert.equal(fork.ok, true, JSON.stringify(fork.error));
      const child = fork.result.session.id;
      assert.notEqual(child, session.id);
      await p.waitForURL(url => url.href.includes(child));
      await p.reload();
      await p.getByText("Recovered model answer.", { exact: true }).waitFor();
      const snapshot = await rpc<SessionSnapshot>(child, "session.snapshot");
      assert.equal(snapshot.events.find(e => e.type === "session/fork")?.parent_id, end.id);
      assert.equal(snapshot.interactions.length, 0);
      assert.equal(snapshot.state.phase, "idle");
      assert.equal(submitCount(), submissions);
      assert.equal(await readFile(file, "utf8"), "newer working tree");
    });
    let accepted!: { session: string; run: unknown; queue: unknown };
    await scenario("two tabs resend one discarded attachment and reconcile the lost acceptance", async () => {
      await reopen(project);
      const session = await latestSession(project);
      const before = await rpc<SessionSnapshot>(session.id, "session.snapshot");
      const original = before.events.find(e => e.type === "queue/discarded")!;
      assert.ok(original);
      assert.equal(before.events.some(e => e.data.resend), false, "editing a restored draft is ordinary input");
      const second = await p.context().newPage();
      second.setDefaultTimeout(12_000);
      const responses: any[] = [];
      let release!: () => void, sent = 0;
      const both = new Promise<void>(resolve => { release = resolve; });
      try {
        await second.goto(p.url());
        await second.locator(`[data-workspace-id="${session.workspaceId}"] .session-link`).first().click();
        for (const tab of [p, second]) {
          await tab.route("**/rpc*", async route => {
            const body = route.request().postDataJSON();
            if (!body.params?.resend) return route.fallback();
            assert.deepEqual(body.params.message, original.data.message);
            if (++sent === 2) release();
            await both;
            const response = await route.fetch();
            const result = await response.json();
            responses.push(result);
            if (result.ok) await route.abort("failed");
            else await route.fulfill({ response });
          });
          tab.once("dialog", dialog => dialog.accept());
        }
        await input.fill("draft stays separate");
        await Promise.all([p, second].map(tab => tab.getByRole("button", { name: "原样重送" }).click()));
        await until(async () => responses.length === 2, "Both resend requests should settle");
        assert.equal(responses.filter(r => r.ok).length, 1, JSON.stringify(responses));
        assert.equal(await input.inputValue(), "draft stays separate");
        const lost = await p.evaluate(key => !!sessionStorage.getItem(key), `qi-agent.pending-operation:${session.workspaceId}:${session.id}`) ? p : second;
        await lost.reload();
        await lost.locator(`[data-workspace-id="${session.workspaceId}"] .session-link`).first().click();
        const check = lost.getByRole("button", { name: "核对结果", exact: true });
        await check.click();
        await check.waitFor({ state: "hidden" });
        await lost.getByText(/重送已接纳/).waitFor();
        assert.equal(await lost.getByRole("button", { name: "原样重送" }).count(), 0);
        assert.equal(sent, 2);
        const after = await rpc<SessionSnapshot>(session.id, "session.snapshot");
        const extra = after.events.slice(before.events.length);
        const starts = extra.filter(e => e.type === "agent/run/start");
        assert.equal(starts.length, 1);
        accepted = { session: session.id, run: starts[0].data["run-id"], queue: original.data.id };
        assert.equal((starts[0].data.resend as any).queue_id, original.data.id);
        assert.equal(starts[0].data["run-id"], responses.find(r => r.ok).result["run-id"]);
        assert.deepEqual(extra.filter(e => e.type === "message" && (e.data.message as any).role === "user")
          .map(e => (e.data.message as any).content), [original.data.message]);
      } finally { release(); await second.close(); }
    });
    await scenario("another tab clears before reconciliation, both tabs send independent new messages", async () => {
      const folder = join(root, "retired-resend");
      await mkdir(folder);
      const profile = (await readFile(join(repository, "test/fixtures/web-interaction-mock.edn"), "utf8"))
        .replace(':content "Offline follow-up complete."}', ':content "First new reply."} :finish-reason "stop"} {:message {:role "assistant" :content "Second new reply."}');
      await writeFile(join(preset, "agent.edn"), profile);
      await p.locator(".new-session").click();
      await add(folder);
      await trustDialog.getByRole("button", { name: "信任并继续", exact: true }).click();
      await trustDialog.waitFor({ state: "hidden" });
      await input.fill("Prepare old run"); await input.press("Enter");
      const approval = p.getByRole("region", { name: "待确认操作", exact: true });
      await approval.waitFor();
      const session = await latestSession(folder);
      const queue = await p.request.post(`${origin}/api/sessions/${session.id}/rpc`, {
        data: { method: "turn.follow-up", commandId: "queued-before-clear", params: { message: "old question" } },
      });
      assert.equal((await queue.json()).ok, true);
      await approval.getByRole("button", { name: "停止运行", exact: true }).click();
      const second = await p.context().newPage();
      second.setDefaultTimeout(12_000);
      const tabs = [p, second];
      const responses: { ok: boolean; tab: Page; run?: string }[] = [];
      let release!: () => void, sent = 0;
      const both = new Promise<void>(resolve => { release = resolve; });
      const open = async (tab: Page) => {
        await tab.goto(origin);
        await tab.locator(`[data-workspace-id="${session.workspaceId}"] .session-link`).first().click();
      };
      try {
        await open(second);
        for (const tab of tabs) {
          await tab.route("**/rpc*", async route => {
            const body = route.request().postDataJSON();
            if (!body.params?.resend) return route.fallback();
            assert.equal(body.params.message, "old question");
            if (++sent === 2) release();
            await both;
            const response = await route.fetch();
            const result = await response.json();
            responses.push({ ok: result.ok, tab, run: result.result?.["run-id"] });
            if (result.ok) await route.abort("failed");
            else await route.fulfill({ response });
          });
          tab.once("dialog", dialog => dialog.accept());
        }
        await Promise.all(tabs.map(tab => tab.getByRole("button", { name: "原样重送" }).click()));
        await until(async () => responses.length === 2, "Both requests must settle");
        assert.equal(responses.filter(r => r.ok).length, 1);
        const { tab: lost, run } = responses.find(r => r.ok)!;
        const peer = tabs.find(tab => tab !== lost)!;
        await lost.getByRole("button", { name: "核对结果", exact: true }).waitFor();
        const editor = (tab: Page) => tab.locator(".composer-editor textarea");
        await editor(lost).fill("must remain blocked");
        assert.equal(await lost.locator(".send-button").first().isDisabled(), true);
        const key = `qi-agent.pending-operation:${session.workspaceId}:${session.id}`;
        assert.ok(await lost.evaluate(k => sessionStorage.getItem(k), key));
        await lost.goto("about:blank"); // No SSE client while the peer clears.
        assert.equal((await rpc<SessionSnapshot>(session.id, "session.snapshot")).events
          .filter(e => e.type === "agent/run/start" && e.data.resend).length, 1);
        await rpc(session.id, "session.clear");
        await open(lost);
        await lost.locator(".retired-resends summary").click();
        assert.ok((await lost.locator(".retired-resends").innerText()).includes(String(run)));
        assert.equal(await lost.evaluate(k => sessionStorage.getItem(k), key), null);
        await lost.reload();
        await lost.locator(".retired-resends").waitFor();
        for (const [i, tab] of [lost, peer].entries()) {
          await editor(tab).fill("new question " + i);
          await tab.getByRole("button", { name: "发送消息", exact: true }).click();
          await tab.locator(".timeline").getByText(i ? "Second new reply." : "First new reply.", { exact: true }).waitFor();
        }
        const { events } = await rpc<SessionSnapshot>(session.id, "session.snapshot");
        assert.equal(sent, 2);
        assert.equal(events.filter(e => e.type === "agent/run/start" && e.data.resend).length, 1);
        const next = events.slice(events.findIndex(e => e.type === "session/clear") + 1);
        assert.equal(next.filter(e => e.type === "agent/run/start").length, 2);
        assert.deepEqual(next.filter(e => (e.data.message as any)?.role === "user").map(e => (e.data.message as any).content),
          ["new question 0", "new question 1"]);
      } finally { release(); await second.close(); }
    });
    // A visible answer or an admission receipt can precede the durable terminal event.
    const snapshotAtRunEnd = async (sessionId: string, type: "agent/run/end" | "subagent/run/end", runId: unknown) => {
      assert.ok(typeof runId === "string" && runId);
      let terminal: { snapshot: SessionSnapshot; end: SessionSnapshot["events"][number] } | undefined;
      await until(async () => {
        const snapshot = await rpc<SessionSnapshot>(sessionId, "session.snapshot");
        assert.equal(snapshot.session_id, sessionId);
        const end = snapshot.events.find(e => e.type === type && e.data["run-id"] === runId);
        if (!end) return false;
        assert.equal(end.data.status, "completed", JSON.stringify(end.data));
        terminal = { snapshot, end };
        return true;
      }, `Missing ${type} for ${sessionId}/${runId}`);
      assert.ok(terminal);
      return terminal;
    };
    let pruned!: { workspace: string; child: string; audit: unknown };
    await scenario("cumulative read pressure preserves original output in the reopened transcript", async () => {
      const folder = join(root, "pruning");
      await mkdir(folder);
      for (const id of ["a", "b"])
        await writeFile(join(folder, id), "0123456789".repeat(900) + "ORIGINAL-" + id + "0123456789".repeat(900));
      const read = (id: string) => `{:message {:role "assistant" :tool_calls [{:id "${id}" :type "function"
        :function {:name "read" :arguments ${JSON.stringify(JSON.stringify({ path: id }))}}}]} :finish-reason "tool_calls"}`;
      const profile = (await readFile(join(repository, "test/fixtures/web-interaction-mock.edn"), "utf8"))
        .replace(":context-window 32000", ":context-window 8192")
        .replace(/:responses[\s\S]*?(?=\n  \{:ns qi.plugins.execution-world)/,
          `:responses [${read("a")} ${read("b")} {:message {:role "assistant" :content "Both files read."} :finish-reason "stop"}]}}
  {:ns qi.plugins.context-manager :config {:context-window 8192 :reserve-tokens 1024}}`);
      await writeFile(join(preset, "agent.edn"), profile);
      await p.locator(".new-session").click();
      await add(folder);
      await trustDialog.getByRole("button", { name: "信任并继续", exact: true }).click();
      await input.fill("Read both files.");
      await input.press("Enter");
      await p.getByText("Both files read.", { exact: true }).waitFor();
      const session = await latestSession(folder);
      const { events } = await rpc<Pick<SessionSnapshot, "events">>(session.id, "session.events");
      const starts = events.filter(e => e.type === "agent/run/start");
      assert.equal(starts.length, 1, "Expected one turn in the new pruning session");
      const { snapshot, end } = await snapshotAtRunEnd(session.id, "agent/run/end", starts[0].data["run-id"]);
      assert.equal(snapshot.events.filter(e => e.type === "context/prune").length, 1);
      assert.equal(snapshot.events.filter(e => e.type === "session/compaction").length, 0);
      assert.equal(snapshot.events.filter(e => e.type === "tool/result").length, 2);
      await p.reload();
      const toggle = p.locator(".turn-process-toggle");
      await toggle.waitFor();
      if (await toggle.getAttribute("aria-expanded") !== "true") await toggle.click();
      const group = p.locator(".compact-step-toggle");
      if (await group.getAttribute("aria-expanded") !== "true") await group.click();
      await p.getByText("模型上下文已精简 · 查看工具原文").click();
      await p.getByText(/省略区间/).click();
      await p.locator(".context-snapshot pre").filter({ hasText: "ORIGINAL-a" }).waitFor();
      const at = { session_id: session.id, generation: 0, seq: end.seq, id: end.id };
      const { summary, worker } = await host!.sessions.fork(session.id, "Read branch", true, at);
      pruned = { workspace: session.workspaceId, child: summary.id,
        audit: snapshot.events.find(e => e.type === "context/prune")!.data };
      const copy = await worker.call("session.snapshot") as SessionSnapshot;
      assert.deepEqual(copy.events.find(e => e.type === "context/prune")?.data, pruned.audit);
      const results = (s: SessionSnapshot) => s.events.filter(e => e.type === "tool/result").map(e => [e.id, e.data]);
      assert.deepEqual(results(copy), results(snapshot));
      const search = async (query: string) => (await host!.sessions.review(pruned.workspace, query)).items.map(i => i.sessionId);
      assert.deepEqual(await search("ORIGINAL-a"), []);
      assert.deepEqual((await search("Both files read.")).sort(), [session.id, summary.id].sort());
      await rpc(session.id, "session.clear");
      assert.deepEqual(await search("Both files read."), [summary.id]);
      await assert.rejects(host!.sessions.fork(session.id, "Stale", true, at));

    });
    await scenario("stop a managed process and reconcile a lost direct-child receipt", async () => {
      const folder = join(root, "controls"); await mkdir(folder);
      const profile = (await readFile(join(repository, "test/fixtures/session-controls.edn"), "utf8"))
        .replace("{:ns qi.plugins.tools}", '{:ns qi.plugins.trust :config {:root "."}} {:ns qi.plugins.tools}')
        .replace("{:ns qi.plugins.policy}", '{:ns qi.plugins.policy :config {:trusted-tools ["bash"] :approval-tools ["bash"]}}')
        .replace(":mode :allow", ":mode :ask");
      await writeFile(join(preset, "agent.edn"), profile);
      await p.locator(".new-session").click(); await add(folder);
      await trustDialog.getByRole("button", { name: "信任并继续", exact: true }).click();
      await trustDialog.waitFor({ state: "hidden" });
      await input.fill("Run offline controls"); await input.press("Enter");
      await p.getByRole("button", { name: "Allow once", exact: true }).click();
      await p.locator(".timeline").getByText("root completed", { exact: true }).waitFor();
      const submission = calls.filter(call => call.body.method === "turn.submit").at(-1)!;
      const session = { id: decodeURIComponent(submission.path.split("/")[3]) };
      await p.getByRole("button", { name: "会话信息", exact: true }).click();
      const panel = p.getByRole("region", { name: "后台作业" });
      await panel.getByText("查看输出").click();
      await panel.getByText("前 12 个字符未显示").waitFor();
      assert.equal(await panel.locator("pre").innerText(), "cdef");
      p.once("dialog", dialog => dialog.accept());
      await panel.getByText("停止作业").click();
      await panel.getByText("已取消").waitFor();
      const child = p.locator(".details-panel .subagent-disclosure").nth(1);
      await child.locator("summary").click();
      await child.locator("textarea").fill("Find evidence");
      let sent = 0;
      let receipt: import("playwright").APIResponse | undefined;
      await p.route("**/rpc*", async route => {
        const body = route.request().postDataJSON();
        if (body.method !== "subagent.followup") return route.fallback();
        sent++;
        receipt = await route.fetch();
        await route.abort();
      });
      // The recovery notice appears as soon as the command is journaled, even before route.fetch returns.
      const [lost] = await Promise.all([
        p.waitForEvent("requestfailed", request => new URL(request.url()).pathname === submission.path
          && request.postDataJSON()?.method === "subagent.followup"),
        child.getByText("发送追问").click(),
      ]);
      const { workspaceId, params } = lost.postDataJSON();
      assert.equal(workspaceId, submission.body.workspaceId);
      assert.ok(receipt, "The follow-up failed before the simulated response loss");
      const { ok, result, error } = await receipt.json();
      assert.equal(ok, true, JSON.stringify(error));
      assert.equal(result.accepted, true);
      assert.equal(result.agent_id, params.to);
      const messageId = params.message_id;
      assert.equal(result.message_id, messageId);
      const reconcile = p.locator(".provider-reload-notice").filter({ hasText: messageId })
        .getByText("核对结果", { exact: true });
      await reconcile.waitFor();
      await p.reload();
      await reconcile.click();
      await p.getByText("核对结果", { exact: true }).waitFor({ state: "hidden" });
      const { snapshot, end } = await snapshotAtRunEnd(session.id, "subagent/run/end", result.run_id);
      assert.equal(end.data["message-id"], messageId);
      assert.equal(snapshot.events.filter(e => e.type === "agent/message/sent" && e.data.message_id === messageId).length, 1);
      const children = (await rpc<any>(session.id, "subagent.status")).jobs;
      const job = children.find((job: any) => job["message-id"] === messageId);
      assert.ok(job, `Missing child for message ${messageId}`);
      assert.equal(job["run-id"], result.run_id);
      assert.equal(job.result.output, "child follow-up completed");
      assert.equal(sent, 1);
    });
    await scenario("live background jobs and pinned Git patches use the trusted session", async () => {
      const repo = join(root, "review");
      await mkdir(repo);
      const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", ...args],
        { cwd: repo, env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1" } });
      git("init", "-q");
      for (const text of ["first", "second"]) {
        await writeFile(join(repo, "review.txt"), text + "\n");
        git("add", "review.txt"); git("commit", "-qm", text);
      }
      const args = JSON.stringify({ command: "sleep 1; printf PRIVATE", description: "检查后台结果", run_in_background: true });
      const profile = (await readFile(join(repository, "test/fixtures/web-interaction-mock.edn"), "utf8"))
        // This temporary mock profile runs only the fixed sleep/printf fixture after approval.
        .replace('qi.plugins.execution-world :config {:root "."}', 'qi.plugins.execution-world :config {:root "." :sandbox :none}')
        .replace("{:ns qi.plugins.tools}", "{:ns qi.plugins.jobs} {:ns qi.plugins.tools}")
        .replaceAll('"write"', '"bash"')
        .replace(/:arguments "[^\n]+?"}}\]/, () => ':arguments ' + JSON.stringify(args) + '}}]');
      assert.ok(profile.includes("run_in_background"));
      await writeFile(join(preset, "agent.edn"), profile);
      await p.locator(".new-session").click();
      await add(repo);
      await trustDialog.getByRole("button", { name: "信任并继续", exact: true }).click();
      await trustDialog.waitFor({ state: "hidden" });
      await input.fill("Run the offline background fixture."); await input.press("Enter");
      await p.getByRole("button", { name: "Allow once", exact: true }).click();
      await p.getByRole("button", { name: "会话信息", exact: true }).click();
      const panel = p.getByRole("region", { name: "后台作业" });
      await panel.getByText("检查后台结果").waitFor();
      await panel.getByText("已完成").waitFor();
      assert.doesNotMatch(await panel.innerText(), /PRIVATE/);
      await panel.getByText("查看输出").click();
      assert.equal(await panel.locator("pre").innerText(), "PRIVATE");
      await panel.getByText("收起输出").click();
      assert.doesNotMatch(await panel.innerText(), /PRIVATE/);
      const snapshot = await rpc<SessionSnapshot>((await latestSession(repo)).id, "session.snapshot");
      assert.equal(snapshot.background_jobs?.[0].status, "completed");
      assert.equal(snapshot.background_jobs?.[0]["source-call-id"], "e2e-write");
      assert.doesNotMatch(JSON.stringify(snapshot.background_jobs), /PRIVATE/);
      await p.getByRole("button", { name: "关闭详情" }).click();
      await p.keyboard.press("Alt+Shift+KeyF");
      await p.getByRole("button", { name: "提交对比" }).click();
      await p.locator(".git-file").click();
      assert.match(await p.locator(".git-review pre").innerText(), /-first\n\+second/);
    });
    await scenario("real workspace search reaches an early event without submitting a turn", async () => {
      const before = submitCount();
      const directory = join(initial, ".qi-agent", "sessions");
      await mkdir(directory, { recursive:true });
      await writeFile(join(directory, "interrupted.jsonl"), [
        { id: "first", type: "session/start", data: { session_id: "interrupted-e2e" } },
        { id: "start", type: "agent/run/start", data: { "run-id": "interrupted-run" } },
      ].map((event, index) => JSON.stringify({ ...event, seq: index + 1, at: "2026-10-02T00:00:00Z" })).join("\n") + "\n");
      const records = Array.from({ length: 455 }, (_, i) => JSON.stringify({
        id: "search-" + i, seq: i+1, at: "2026-10-02T00:00:00Z", type: i ? "message" : "session/start",
        data: i ? { message: {role: i%2 ? "user" : "assistant", content: i === 12 ? "接口决策 E_402" : "other"} }
          : {session_id:"search-e2e"},
      }));
      await writeFile(join(directory, "search.jsonl"), records.join("\n") + "\n");
      const initialWorkspace = host!.workspaces.list().find(w => w.path === initial)!;
      await p.locator(`[data-workspace-id="${initialWorkspace.id}"] .sidebar-project-heading`).click();
      await p.waitForURL(url => new URLSearchParams(url.hash.slice(1)).get("workspace") === initialWorkspace.id);
      await p.getByRole("button", {name:"待处理", exact:true}).click();
      await p.locator(".review-result").filter({hasText:"离线"}).click();
      await p.locator('[data-located] .interruption-card').filter({hasText:"interrupted-run"}).waitFor();
      await trustDialog.getByRole("button", { name: "保持受限", exact: true }).click();
      await trustDialog.waitFor({ state: "hidden" });
      await p.getByRole("button", {name:"正文搜索", exact:true}).click();
      await p.getByRole("textbox", {name:"搜索公开正文"}).fill("接口决策 E_402");
      await p.getByRole("button", {name:"查找", exact:true}).click();
      await p.locator(".review-result").filter({hasText:"接口决策 E_402"}).click();
      const selector = '[data-located][data-row-id="search-12"]';
      const hit = p.locator(selector);
      await hit.waitFor();
      // Virtual rows can mount outside the viewport before the history page is measured.
      await p.waitForFunction(({ selector, workspace }) => {
        const route = new URLSearchParams(location.hash.slice(1));
        if (route.get("workspace") !== workspace || route.get("session") !== "search-e2e") return false;
        const row = document.querySelector(selector);
        const viewport = row?.closest(".timeline")?.getBoundingClientRect();
        if (!row || !viewport) return false;
        const { top } = row.getBoundingClientRect();
        return top >= Math.max(0, viewport.top) && top < Math.min(innerHeight, viewport.bottom);
      }, { selector, workspace: initialWorkspace.id });
      assert.match(await hit.innerText(), /接口决策 E_402/);
      assert.ok(await hit.evaluate(el => el.getBoundingClientRect().top >= 0 && el.getBoundingClientRect().top < innerHeight));
      await rpc("search-e2e", "session.clear");
      await hit.waitFor({ state: "detached" });
      assert.equal(submitCount(), before);
    });
    await scenario("PTC reads two files and asks for approval before writing the program result", async () => {
      const path = join(root, "ptc-project");
      await mkdir(path);
      await writeFile(join(path, "a"), "3");
      await writeFile(join(path, "b"), "5");
      await p.locator(".new-session").click();
      await add(path, "web-ptc");
      await trustDialog.getByRole("button", { name: "信任并继续", exact: true }).click();
      await trustDialog.waitFor({ state: "hidden" });
      await input.fill("Sum the two files");
      await input.press("Enter");
      const approval = p.getByRole("region", { name: "待确认操作", exact: true });
      await approval.waitFor();
      assert.equal(existsSync(join(path, "sum")), false);
      await approval.getByRole("button", { name: "Allow once", exact: true }).click();
      await p.getByText("PTC summary saved.", { exact: true }).waitFor();
      assert.equal(await readFile(join(path, "sum"), "utf8"), "8");
      const session = await latestSession(path);
      const snapshot = await rpc<SessionSnapshot>(session.id, "session.snapshot");
      const subcalls = snapshot.events.filter(e => e.type === "tool/call" && e.data["parent-call-id"] === "sum-program");
      assert.deepEqual(subcalls.map(e => e.data.name), ["read", "read", "write"]);
      const replies = snapshot.events.flatMap(e => e.type === "message" ? [e.data.message as {role: string; content: string}] : [])
        .filter(m => m.role === "tool");
      assert.deepEqual(replies.map(m => m.content), ["8"]);
    });
    await scenario("lost two-tab acceptance survives two isolated daemon restarts", async () => {
      await browser!.close();
      page = undefined;
      await copyFile(join(repository, "test/fixtures/web-interaction-mock.edn"), join(preset, "agent.edn"));
      for (let attempt = 0; attempt < 2; attempt++) {
        await host!.close();
        if (!attempt) await until(async () => daemon!.exitCode !== null, "Original daemon did not exit");
        host = await startWebHost({ codexAuthFile: join(root, "fixture-only-missing-codex-auth.json"),
          port: 0, workspace: initial, stateDirectory: join(root, "web") });
        const { worker } = await host.sessions.open(accepted.session);
        const snapshot = await worker.call("session.snapshot") as SessionSnapshot;
        const records = snapshot.events.filter(e => (e.data.resend as { queue_id?: string })?.queue_id === accepted.queue);
        assert.deepEqual(records.map(e => [e.type, e.data["run-id"]]),
          [["queue/resend-pending", accepted.run], ["agent/run/start", accepted.run]]);
        assert.equal(snapshot.events.filter(e => e.type === "agent/run/start").at(-1)?.data["run-id"], accepted.run);
      }
    });
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ realWebE2E: "passed", externalModelCalls: 0, assertions: "browser + runtime snapshot + persisted trust + actual filesystem" }));
  } catch (error) {
    if (artifacts && page) { await mkdir(artifacts, { recursive: true }); await page.screenshot({ path: join(artifacts, "failure.png") }).catch(() => undefined); }
    throw error;
  } finally {
    await browser?.close();
    await host?.close();
    if (daemon?.pid && daemon.exitCode === null && daemon.signalCode === null) {
      const exited = once(daemon, "exit"), timer = setTimeout(() => daemon?.kill("SIGKILL"), 3000);
      await exited; clearTimeout(timer);
    }
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
