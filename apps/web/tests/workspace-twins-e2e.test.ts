// Run after web:build and cargo build. Two production Chromium tabs, one Host,
// one isolated daemon and two real offline workers. No trust-store edits.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { chromium, type Browser } from "playwright";
import { startWebHost } from "../../web-host/server.js";

const repository = resolve(import.meta.dirname, "../../..");
const commandId = "same-browser-command";
const markers = ["alpha-durable-message", "beta-durable-message"];
async function until(check: () => Promise<boolean>, description: string) {
  const end = Date.now() + 15_000;
  while (!await check()) {
    assert.ok(Date.now() < end, description);
    await new Promise(resolve => setTimeout(resolve, 40));
  }
}

test("two tabs keep simultaneous same-ID sends, streams and equal command IDs isolated", { timeout: 60000 }, async () => {
  const root = await realpath(await mkdtemp("/tmp/qi-twins-"));
  const preset = join(root, "presets", "offline"), config = join(preset, "agent.edn");
  const projects = [join(root, "alpha"), join(root, "beta")];
  const paths = projects.map(project => join(project, ".qi-agent", "sessions", "twin.jsonl"));
  let host: Awaited<ReturnType<typeof startWebHost>> | undefined, daemon: ChildProcess | undefined, browser: Browser | undefined;
  try {
    await mkdir(preset, { recursive: true });
    await mkdir(join(root, "home"));
    await copyFile(join(repository, "examples/tui-mock.edn"), config);
    await writeFile(join(preset, "preset.edn"), '{:name "Offline twins" :order 0}');
    for (const path of paths) {
      await mkdir(resolve(path, ".."), { recursive: true });
      await writeFile(path, JSON.stringify({ type: "session/start", seq: 1, id: "s1", at: "2026-12-28T00:00:00Z",
        data: { session_id: "same" } }) + "\n");
    }
    host = await startWebHost({ port: 0, workspace: projects[0], stateDirectory: join(root, "web"),
      codexAuthFile: join(root, "no-subscription.json") });
    const workspaces = [host.workspaces.list()[0], await host.workspaces.add(projects[1])];
    const env = host.sessions.daemonEnvironment;
    daemon = spawn(process.env.QI_AGENT_BIN || join(repository, "apps/tui-rs/target/debug/qi-agent"),
      ["daemon", "serve", "--repository-root", repository, "--config", config], {
        cwd: root, stdio: ["ignore", "ignore", "inherit"], env: { ...process.env, QI_AGENT_HOME: join(root, "home"),
          QI_AGENT_PRESET_USER_ROOT: join(root, "presets"), QI_AGENT_RUNTIME_DIR: env.runtimeDirectory,
          QI_AGENT_STATE_DIR: env.stateDirectory, QI_AGENT_ATTACHMENT_DIR: env.attachmentDirectory,
          QI_AGENT_PROVIDER_SETTINGS_FILE: env.providerSettingsPath, QI_AGENT_MAX_WORKERS: "2" },
      });
    await until(async () => {
      assert.equal(daemon!.exitCode, null);
      return existsSync(join(env.runtimeDirectory!, "daemon.sock"));
    }, "offline daemon did not start");
    browser = await chromium.launch();
    const context = await browser.newContext({ reducedMotion: "reduce" });
    const base = new URL(host.url).origin;
    const endpoint = `${base}/api/sessions/same`;
    const errors: string[] = [];
    await context.route("**/*", route => {
      if (new URL(route.request().url()).origin !== base) {
        errors.push("unexpected external request");
        return route.abort();
      }
      return route.continue();
    });
    await context.request.get(host.url);
    const tabs = await Promise.all(workspaces.map(() => context.newPage()));
    const submissions = [0, 0];
    const opens = await Promise.all(tabs.map(async (page, i) => {
      page.setDefaultTimeout(10000);
      page.on("pageerror", error => errors.push(error.message));
      await page.route("**/api/sessions/same/rpc*", route => {
        const request = route.request(), input = request.postDataJSON();
        if (input.method !== "turn.submit") return route.fallback();
        submissions[i]++;
        if (input.workspaceId !== workspaces[i].id || new URL(request.url()).searchParams.get("workspace") !== workspaces[i].id)
          errors.push("unscoped browser submit");
        // Force both tabs to use the same command ID. Only the journal namespace differs.
        return route.fallback({ postData: JSON.stringify({ ...input, commandId }) });
      });
      const opened = page.waitForResponse(response => response.url() === `${endpoint}/open?workspace=${workspaces[i].id}`);
      await page.goto(`${base}/#workspace=${workspaces[i].id}&session=same`);
      return (await opened).json();
    }));
    assert.deepEqual(opens.map(open => open.result?.session.workspaceId), workspaces.map(w => w.id),
      JSON.stringify(opens.map(open => open.error?.message)));
    const workers = await Promise.all(workspaces.map(w => host!.sessions.worker("same", w.id)));
    assert.notEqual(workers[0], workers[1]);
    await until(async () => workers.every(worker => worker.listenerCount("event") > 0), "both SSE subscriptions must be active");
    const admissions = await Promise.all(tabs.map(async (page, i) => {
      const input = page.getByRole("textbox", { name: "给代理发送消息", exact: true });
      const response = page.waitForResponse(r => r.url().startsWith(endpoint + "/rpc?") && r.request().postDataJSON().method === "turn.submit");
      await input.fill(markers[i]);
      await input.press("Enter");
      const reply = await (await response).json();
      assert.equal(reply.result?.accepted, true, JSON.stringify(reply.error));
      return reply.result.request_id;
    }));
    assert.ok(admissions.every(id => typeof id === "string" && id));
    assert.notEqual(admissions[0], admissions[1]);
    const receipts = async () => Promise.all(workspaces.map(async w => {
      const response = await context.request.get(`${endpoint}/operations/${commandId}?workspace=${w.id}`);
      const body = await response.json();
      assert.equal(body.result?.status, "completed", JSON.stringify(body.error));
      return body.result.result.request_id;
    }));
    assert.deepEqual(await receipts(), admissions);
    for (const action of ["snapshot", `operations/${commandId}`]) {
      const response = await context.request.get(`${endpoint}/${action}`);
      assert.equal(response.status(), 400);
      assert.match((await response.json()).error.message, /ambiguous/i);
    }
    for (const [i, page] of tabs.entries()) {
      const timeline = page.locator(".timeline");
      await timeline.getByText(markers[i], { exact: true }).waitFor();
      await timeline.getByText("The TUI groups discovery tools into one Qwen-style summary.", { exact: true }).waitFor();
      assert.equal(await timeline.getByText(markers[1 - i], { exact: true }).count(), 0);
    }
    const durable = await Promise.all(paths.map(async path => (await readFile(path, "utf8")).trim().split("\n").flatMap(line => {
      const event = JSON.parse(line);
      return event.type === "message" && event.data.message?.role === "user" ? [event.data.message.content] : [];
    })));
    assert.deepEqual(durable, markers.map(marker => [marker]));
    assert.deepEqual(submissions, [1, 1]);
    // Observe dispatch on the two real connections. Forward every RPC to the daemon.
    const reloads = [0, 0];
    workers.forEach((worker, i) => {
      const call = worker.call.bind(worker);
      worker.call = (...args) => {
        if (args[0] === "provider.settings.reload") reloads[i]++;
        return call(...args);
      };
    });
    const retry = async (sessionIds: unknown[]) => {
      const response = await context.request.post(`${base}/api/providers/reload`, { data: { sessionIds } });
      const body = await response.json();
      assert.equal(response.status(), 200, JSON.stringify(body.error));
      return body.result;
    };
    const targets = workspaces.map(w => ({ workspaceId: w.id, sessionId: "same" }));
    const bOnly = await retry([targets[1], targets[1]]);
    assert.deepEqual(reloads, [0, 1]);
    assert.deepEqual(bOnly.appliedTargets, [targets[1]]);
    assert.deepEqual(bOnly.failures, []);
    const ambiguous = await retry(["same"]);
    assert.deepEqual(ambiguous.applied, []);
    assert.equal(ambiguous.failures[0].code, "ambiguous_session");
    assert.deepEqual(reloads, [0, 1]);
    assert.deepEqual((await retry([targets[0]])).appliedTargets, [targets[0]]);
    assert.deepEqual(reloads, [1, 1]);
    await tabs[0].close();
    await until(async () => workers[0].idle, "closing one tab should release just its own client");
    assert.equal(workers[1].idle, false);
    await workers[0].close();
    const offline = await retry([targets[0]]);
    assert.deepEqual(offline.applied, []);
    assert.equal(offline.failures[0].workspaceId, workspaces[0].id);
    assert.equal((await retry(["same"])).failures[0].code, "ambiguous_session");
    assert.deepEqual(reloads, [1, 1]);
    console.log(JSON.stringify({ providerReloads: reloads, bOnly: bOnly.appliedTargets, unscoped: ambiguous.failures[0].code }));
    assert.deepEqual(await receipts(), admissions);
    const recovered = await host.sessions.worker("same", workspaces[0].id, true);
    assert.notEqual(recovered, workers[0]);
    assert.equal(await host.sessions.worker("same", workspaces[1].id), workers[1]);
    assert.deepEqual(await receipts(), admissions);
    await host.workspaces.remove(workspaces[0].id);
    await assert.rejects(host.sessions.worker("same", workspaces[0].id, true));
    assert.equal(await host.sessions.worker("same", workspaces[1].id), workers[1]);
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ browser: browser.version(), submissions, durable, admissions, sameCommand: true, isolated: true }));
  } finally {
    await browser?.close();
    try { await host?.close(); } finally {
      if (daemon?.pid && daemon.exitCode === null && daemon.signalCode === null) {
        const exit = once(daemon, "exit"), timer = setTimeout(() => daemon?.kill("SIGKILL"), 4000);
        await exit; clearTimeout(timer);
      }
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  }
});
