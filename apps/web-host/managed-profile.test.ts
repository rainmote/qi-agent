import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { copyFile, cp, mkdir, mkdtemp, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { promisify } from "node:util";
import { waitForDaemonShutdown } from "./shutdown.js";
import { AgentWorker } from "./worker.js";

const exec = promisify(execFile);
const repo = resolve(import.meta.dirname, "../..");
const binary = process.env.QI_AGENT_BIN || join(repo, "apps/tui-rs/target/debug/qi-agent");

for (const { first, directory = ".qi-agent", explicit, webConfig = explicit, reject } of [
  { first: "web" },
  { first: "terminal" },
  { first: "web", directory: "custom data" },
  { first: "web", explicit: "selected.edn" },
  { first: "terminal", webConfig: "alias.edn" },
  { first: "terminal", webConfig: "selected.edn", reject: true },
  { first: "terminal", explicit: "selected.edn", webConfig: null, reject: true },
]) {
  const name = reject ? `managed Web rejects ${webConfig ?? "default"} against ${explicit ?? "default"}`
    : `managed ${first} first shares one daemon with ${webConfig ?? directory}`;
  test(name, { timeout: 60_000 }, async t => {
    const home = await realpath(await mkdtemp("/tmp/qi-profile-"));
    const data = join(home, directory), launcher = join(home, "bin/qi-agent");
    const app = join(home, "app"), bin = join(home, "bin"), workspace = join(home, "project");
    const profile = explicit ? join(workspace, explicit) : join(data, "agent.edn");
    const args = explicit ? ["--config", explicit] : [];
    const runtime = join(home, "runtime"), socket = join(runtime, "daemon.sock");
    const env = { HOME: home, PATH: `${bin}:${process.env.PATH}`, QI_AGENT_RUNTIME_DIR: runtime,
      QI_AGENT_STATE_DIR: join(home, "state"), QI_AGENT_PRESET_USER_ROOT: join(home, "presets") };
    const control = new AgentWorker(workspace, join(home, "probe"), app, { runtimeDirectory: runtime, allowLaunch: false });
    let web: ChildProcess | undefined;
    t.after(async () => {
      if (web?.pid && web.exitCode === null && web.signalCode === null) {
        const exit = once(web, "exit");
        web.kill();
        await exit;
      }
      try {
        if (existsSync(socket)) {
          const ack = await control.callDaemon("daemon.shutdown", { preserve_sessions: true });
          await waitForDaemonShutdown(runtime, ack);
        }
      } finally { await control.close(); }
      await rm(home, { recursive: true, force: true });
    });

    // Exercise both real launchers and the Web Host API without a front-end build.
    const release = join(app, "apps/tui-rs/target/release");
    for (const dir of [release, data, bin, workspace]) await mkdir(dir, { recursive: true });
    await mkdir(join(app, "scripts"));
    for (const path of ["bb.edn", "src", "plugins", "presets", "scripts/web.sh", "apps/shared", "node_modules"]) {
      await symlink(join(repo, path), join(app, path));
    }
    await cp(join(repo, "apps/web-host"), join(app, "apps/web-host"), { recursive: true });
    await symlink(binary, join(release, "qi-agent"));
    await writeFile(join(app, "package.json"), JSON.stringify({ type: "module", scripts: { "web:build": "true" } }));
    await copyFile(join(repo, "agent.edn"), join(app, "agent.edn"));
    await copyFile(join(repo, "examples/tui-mock.edn"), join(data, "agent.edn"));
    await copyFile(join(repo, "examples/tui-mock.edn"), join(workspace, "selected.edn"));
    await symlink(profile, join(workspace, "alias.edn"));
    const { stdout } = await exec("bb", [`-Duser.home=${home}`, "-cp", "src:plugins", "-e",
      "(require 'qi.install) (print (apply qi.install/launcher-script *command-line-args*))", app, data, bin], { cwd: repo, env });
    await writeFile(launcher, stdout, { mode: 0o700 });
    const options = { cwd: workspace, env, timeout: 20_000 };
    const terminal = () => exec(launcher, [...args, "run", "--detach", "offline"], options);
    async function startWeb() {
      const webArgs = webConfig ? ["--config", webConfig] : [];
      web = spawn(launcher, ["web", "--port", "0", ...webArgs], { ...options, stdio: ["ignore", "pipe", "inherit"] });
      for await (const line of createInterface({ input: web.stdout! })) {
        if (!line.startsWith("qì agent Web is ready: ")) continue;
        const url = new URL(line.split(" ").at(-1)!);
        const request = async (resource: string, body?: object) => {
          const response = await fetch(`${url.origin}/api/${resource}`, {
            method: body ? "POST" : "GET", body: JSON.stringify(body), signal: AbortSignal.timeout(15_000),
            headers: { Authorization: `Bearer ${url.searchParams.get("token")}`, Origin: url.origin, "Content-Type": "application/json" },
          });
          const result = await response.json();
          if (reject && resource === "sessions") {
            assert.equal(response.status, 400);
            assert.match(result.error.message, /different --config/);
          } else assert.ok(response.ok, JSON.stringify(result.error));
          return result.result;
        };
        // Start the daemon without taking control of the terminal's session.
        if (!reject) await request("presets");
        return request;
      }
      assert.fail("Web Host exited before startup");
    }
    const identity = async () => {
      const hello = await control.callDaemon("daemon.hello") as { default_config_path: string };
      return { inode: (await stat(socket)).ino, profile: hello.default_config_path };
    };
    let request;
    if (first === "web") request = await startWeb(); else await terminal();
    const started = await identity();
    assert.equal(started.profile, profile);
    if (request) await terminal(); else request = await startWeb();
    const { activeWorkspaceId } = await request("bootstrap?progressive=1");
    const sessions = async () => {
      const agents = await control.callDaemon("agent.list") as { agent_id: string; config_path: string }[];
      return { agents: agents.map(a => [a.agent_id, a.config_path]).sort(),
        files: (await readdir(join(workspace, ".qi-agent/sessions"))).filter(f => f.endsWith(".jsonl")).sort() };
    };
    const before = await sessions();
    await request("sessions", { workspaceId: activeWorkspaceId });
    assert.deepEqual(await identity(), started);
    const after = await sessions();
    if (reject) {
      assert.deepEqual(after, before);
      return;
    }
    assert.deepEqual(after.agents.map(([, path]) => path), [profile, profile]);
    await assert.rejects(exec(launcher, ["--config", join(app, "agent.edn"), "run", "--detach", "reject"], options),
      /different --config/);
    assert.deepEqual(await identity(), started);
    assert.deepEqual(await sessions(), after);
  });
}
