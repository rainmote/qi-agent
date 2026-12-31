import { reviewSessions, type LiveAgent } from "./session-review.js";
import { randomUUID } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { ProviderReloadResult, ProviderReloadSelector, ProviderReloadTarget, SessionSummary, Workspace, WorkerMessage } from "./types.js";
import type { WorkspaceRegistry } from "./workspaces.js";
import { AgentWorker, type DaemonEnvironment } from "./worker.js";
import { ensurePrivateDirectory, writePrivateFileAtomically } from "./storage.js";
import { SessionCatalog, sessionKey } from "./session-catalog.js";
import { SessionOwners } from "./session-owners.js";
import { readSessionReference } from "./workspace-references.js";
import { waitForDaemonShutdown } from "./shutdown.js";

interface OpenSession {
  summary: SessionSummary;
  worker: AgentWorker;
}

type ArchiveTarget = Pick<SessionSummary, "id" | "workspaceId" | "path"> & { identity?: string };

type WorkerFactory = (workspace: string, sessionPath: string, repositoryRoot: string,
  daemonEnvironment: DaemonEnvironment, presetId?: string) => unknown;

function defaultSessionName(path: string): string {
  return basename(path, ".jsonl").replace(/^\d{8}T\d{6}-/, "");
}

async function existingPathInfo(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function assertRealArchiveDirectory(path: string): Promise<void> {
  const info = await existingPathInfo(path);
  if (info && (!info.isDirectory() || await realpath(path) !== path)) {
    throw new Error("Session archive directory must be a real allowlisted directory");
  }
}

export class SessionManager {
  readonly workspaces: WorkspaceRegistry;
  readonly repositoryRoot: string;
  readonly daemonEnvironment: DaemonEnvironment;
  readonly workerFactory: WorkerFactory;
  readonly #owners: SessionOwners;
  readonly catalog = new SessionCatalog(undefined, rows => this.#owners.observe(rows));
  #closed = false;
  #unsubscribeWorkspace: () => void;
  #open = new Map<string, OpenSession & { identity: string }>();
  #detached = new Map<string, { id: string; workspaceId: string; path: string; identity: string }>();
  #workspaceEpochs = new Map<string, number>();
  #starting = new Map<AgentWorker, string>();
  #sessionOperations = new Map<string, Promise<unknown>>();
  #archiveTargets = new Map<string, ArchiveTarget>();
  #archiveTargetsLoaded: Promise<void> | null = null;
  #archiveTargetWrites = Promise.resolve();
  #daemonWorkspace: Workspace | null = null;
  #profiles = new Map<string, string>();
  #profilesLoaded: Promise<void> | null = null;
  #profileWrites = Promise.resolve();

  constructor(workspaces: WorkspaceRegistry, repositoryRoot: string,
    daemonEnvironment: DaemonEnvironment = {},
    workerFactory: WorkerFactory = (workspace, sessionPath, root, environment, presetId) =>
      new AgentWorker(workspace, sessionPath, root, environment, presetId)) {
    this.workspaces = workspaces;
    this.#owners = new SessionOwners(workspaces.stateDirectory);
    this.repositoryRoot = repositoryRoot;
    this.daemonEnvironment = { ...daemonEnvironment, clientNamespace: workspaces.stateDirectory };
    this.workerFactory = workerFactory;
    this.#unsubscribeWorkspace = workspaces.onRevoke((id) => this.closeWorkspace(id));
  }

  private lease(id: string): () => void {
    if (this.#closed) throw new Error("Session manager is closed");
    const validate = this.workspaces.lease(id);
    const epoch = this.#workspaceEpochs.get(id) || 0;
    return () => {
      if (this.#closed) throw new Error("Session manager is closed");
      validate();
      if ((this.#workspaceEpochs.get(id) || 0) !== epoch) throw new Error("Workspace access was revoked");
    };
  }

  private prepare(worker: AgentWorker, workspace: Workspace, valid: () => void): void {
    valid();
    worker.authorize = valid;
    worker.releaseIdle = async () => {
      const unused = [...this.#open.values()].filter((entry) => entry.worker !== worker && entry.worker.idle);
      await Promise.allSettled(unused.map((entry) => entry.worker.close()));
    };
    this.#starting.set(worker, workspace.id);
  }

  private async snapshot(worker: AgentWorker, paged = false): Promise<{ snapshot: unknown; eventCursor?: string }> {
    return typeof worker.snapshot === "function" ? worker.snapshot(paged)
      : { snapshot: await worker.call("session.snapshot", paged ? { limit: 200 } : {}) };
  }

  private async loadProfiles(): Promise<void> {
    if (!this.#profilesLoaded) {
      this.#profilesLoaded = (async () => {
        const loaded = new Map<string, string>();
        try {
          const parsed = JSON.parse(await readFile(
            join(this.workspaces.stateDirectory, "session-profiles.json"), "utf8",
          )) as { profiles?: Record<string, string> };
          for (const [path, presetId] of Object.entries(parsed.profiles || {})) {
            if (typeof presetId !== "string" || presetId.length > 128
              || !/^[a-z0-9][a-z0-9_-]*$/.test(presetId)) {
              throw new Error("Session profile state contains an invalid preset id");
            }
            loaded.set(path, presetId);
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        this.#profiles = loaded;
      })().catch((error) => {
        this.#profilesLoaded = null;
        throw error;
      });
    }
    await this.#profilesLoaded;
  }

  private async saveProfiles(): Promise<void> {
    this.#profileWrites = this.#profileWrites.catch(() => undefined).then(async () => {
      const path = join(this.workspaces.stateDirectory, "session-profiles.json");
      await writePrivateFileAtomically(path, `${JSON.stringify({
        profiles: Object.fromEntries(this.#profiles),
      }, null, 2)}\n`);
    });
    await this.#profileWrites;
  }

  private async loadArchiveTargets(): Promise<void> {
    if (!this.#archiveTargetsLoaded) {
      this.#archiveTargetsLoaded = (async () => {
        const loaded = new Map<string, ArchiveTarget>();
        try {
          type Target = Omit<ArchiveTarget, "id">;
          const parsed = JSON.parse(await readFile(
            join(this.workspaces.stateDirectory, "session-archive-targets.json"), "utf8",
          )) as { targets?: Record<string, Target | Target[]> };
          for (const [id, value] of Object.entries(parsed.targets || {})) {
            // Older hosts stored one object per id. Only collisions need a list.
            const targets = Array.isArray(value) ? value : [value];
            if (!targets.length) throw new Error("Session archive state contains an invalid target");
            for (const target of targets) {
              if (!target || typeof target.workspaceId !== "string" || typeof target.path !== "string"
                || (target.identity !== undefined && typeof target.identity !== "string")
                || loaded.has(sessionKey(target.workspaceId, id))) throw new Error("Session archive state contains an invalid target");
              loaded.set(sessionKey(target.workspaceId, id), {
                id, workspaceId: target.workspaceId, path: target.path, identity: target.identity,
              });
            }
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        await this.#owners.observe(loaded.values());
        this.#archiveTargets = loaded;
      })().catch((error) => {
        this.#archiveTargetsLoaded = null;
        throw error;
      });
    }
    await this.#archiveTargetsLoaded;
  }

  private async saveArchiveTargets(): Promise<void> {
    this.#archiveTargetWrites = this.#archiveTargetWrites.catch(() => undefined).then(async () => {
      const byId = new Map<string, Omit<ArchiveTarget, "id">[]>();
      for (const { id, ...target } of this.#archiveTargets.values()) {
        const rows = byId.get(id) || [];
        rows.push(target);
        byId.set(id, rows);
      }
      const targets = Object.fromEntries([...byId].map(([id, rows]) => [id, rows.length === 1 ? rows[0] : rows]));
      await writePrivateFileAtomically(join(this.workspaces.stateDirectory, "session-archive-targets.json"),
        `${JSON.stringify({ targets }, null, 2)}\n`);
    });
    await this.#archiveTargetWrites;
  }

  async review(workspaceId: string, query?: string, offset = 0) {
    const workspace = this.workspaces.get(workspaceId);
    const valid = this.lease(workspaceId);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 100000
      || (query !== undefined && (typeof query !== "string" || !query.trim() || query.length > 128)))
      throw new Error("Invalid session review request");
    let agents: LiveAgent[] | null = [];
    if (!query) {
      const control = this.workerFactory(workspace.path, join(workspace.path, ".qi-agent", ".review"),
        this.repositoryRoot, { ...this.daemonEnvironment, allowLaunch: false }) as AgentWorker;
      try { agents = await control.callDaemon("agent.list") as LiveAgent[]; }
      catch { agents = null; }
      finally { await control.close(); }
    }
    valid();
    return reviewSessions(workspace, await this.list(workspace), agents, query?.trim().toLowerCase(), offset, valid);
  }

  async list(workspace: Workspace): Promise<SessionSummary[]> {
    const valid = this.lease(workspace.id);
    await this.loadProfiles();
    valid();
    const rows = await this.catalog.list(workspace);
    valid();
    return rows.map((summary) => this.withProfile(summary))
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  }

  private withProfile(summary: SessionSummary): SessionSummary {
    return {
      ...summary,
      name: summary.name || defaultSessionName(summary.path),
      ...(this.#profiles.has(summary.path) ? { presetId: this.#profiles.get(summary.path) } : {}),
    };
  }

  private withSessionOperation<T>(workspaceId: string, id: string, operation: (key: string) => Promise<T>): Promise<T> {
    const key = sessionKey(workspaceId, id);
    const valid = this.lease(workspaceId);
    const previous = this.#sessionOperations.get(key) || Promise.resolve();
    const next = previous.catch(() => undefined).then(() => { valid(); return operation(key); });
    this.#sessionOperations.set(key, next);
    void next.finally(() => {
      if (this.#sessionOperations.get(key) === next) this.#sessionOperations.delete(key);
    }).catch(() => undefined);
    return next;
  }

  private track(open: OpenSession): void {
    const { workspaceId, id, path } = open.summary;
    const key = sessionKey(workspaceId, id), identity = this.catalog.fileIdentity(path);
    open.worker.authorize?.();
    if (this.#open.has(key)) throw new Error("Session already open in this workspace");
    this.#starting.delete(open.worker);
    this.#detached.delete(key);
    this.#open.set(key, { ...open, identity });
    open.worker.once("exit", () => {
      if (this.#open.get(key)?.worker !== open.worker) return;
      this.#open.delete(key);
      if (!this.#closed) this.#detached.set(key, { id, workspaceId, path, identity });
    });
  }

  // Only an explicit open may add another project to a live collision. A
  // reconnect can recover its own prior binding, never borrow the other one.
  private checkImplicitTarget(key: string, id: string) {
    if (!this.#open.has(key) && !this.#detached.has(key)
      && [...this.#open.values()].some(open => open.summary.id === id))
      throw new Error("Open the session in this workspace first");
  }

  async listAll(): Promise<SessionSummary[]> {
    return (await Promise.all(this.workspaces.list().map((workspace) => this.list(workspace)))).flat();
  }

  async candidateWriters(cwd: string): Promise<Array<{ agent_id: string; resident: boolean }>> {
    this.#daemonWorkspace = this.workspaces.list().find(workspace => workspace.path === cwd) || null;
    const control = this.workerFactory(cwd, join(cwd, ".qi-agent", ".candidate-discovery"),
      this.repositoryRoot, this.daemonEnvironment) as AgentWorker;
    try {
      const agents = await control.callDaemon("agent.list") as Array<{ agent_id: string; workspace_path: string; is_child?: boolean; residency?: string; status?: string }>;
      return agents.filter(agent => !agent.is_child && agent.workspace_path === cwd).map(agent => {
        if (!agent.residency || !["resident", "inactive", "stopped"].includes(agent.residency)) throw new Error("Writer residency is unknown");
        return { agent_id: agent.agent_id, resident: agent.residency === "resident" };
      });
    } finally { await control.close(); }
  }

  async listPresets(): Promise<unknown> {
    const active = this.#open.values().next().value as OpenSession | undefined;
    if (active) return active.worker.callDaemon("preset.list");
    const workspace = this.workspaces.list()[0];
    if (!workspace) throw new Error("No workspace is allowlisted");
    this.#daemonWorkspace = workspace;
    const control = this.workerFactory(
      workspace.path,
      join(workspace.path, ".qi-agent", ".preset-discovery"),
      this.repositoryRoot,
      this.daemonEnvironment,
    ) as AgentWorker;
    try {
      return await control.callDaemon("preset.list");
    } finally {
      await control.close();
    }
  }

  async create(workspaceId: string, name?: string,
    presetId?: string): Promise<OpenSession & { snapshot: unknown; eventCursor?: string }> {
    await this.loadProfiles();
    const workspace = this.workspaces.get(workspaceId);
    const valid = this.lease(workspaceId);
    const directory = join(workspace.path, ".qi-agent", "sessions");
    await ensurePrivateDirectory(directory);
    const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
    const path = join(directory, `${stamp}-${randomUUID().slice(0, 8)}.jsonl`);
    if (presetId) {
      this.#profiles.set(path, presetId);
      try {
        await this.saveProfiles();
      } catch (error) {
        this.#profiles.delete(path);
        throw error;
      }
    }
    const worker = this.workerFactory(workspace.path, path, this.repositoryRoot,
      this.daemonEnvironment, presetId) as AgentWorker;
    this.#daemonWorkspace = workspace;
    try {
      this.prepare(worker, workspace, valid);
      const ready = await worker.start() as WorkerMessage;
      valid();
      const id = String(ready.session_id);
      if (name?.trim()) await worker.call("session.rename", { name: name.trim() });
      const snapshot = await this.snapshot(worker);
      const summary = await this.catalog.describe(path, workspace.id);
      if (!summary) throw new Error("New session did not initialize");
      const open = { summary: { ...summary, id, ...(presetId ? { presetId } : {}) }, worker };
      await this.#owners.observe([open.summary]);
      valid();
      this.track(open);
      return { ...open, ...snapshot };
    } catch (error) {
      this.#starting.delete(worker);
      await worker.close();
      if (presetId) {
        this.#profiles.delete(path);
        await this.saveProfiles();
      }
      throw error;
    }
  }

  // Legacy clients can omit the project. Neither catalog order nor the most
  // recently connected worker proves ownership of a duplicate ID.
  async resolveWorkspace(id: string): Promise<string> {
    await this.loadArchiveTargets();
    const workspaces = this.workspaces.list();
    this.#owners.check(id, workspaces.length === 1 ? workspaces[0].id : undefined);
    if (workspaces.length === 1) return workspaces[0].id;
    const matches = (await this.listAll()).filter(row => row.id === id);
    if (!matches.length) throw new Error("Session was not found in an allowlisted workspace");
    if (matches.length > 1) throw new Error("Ambiguous session ID, specify a workspace");
    this.#owners.check(id, matches[0].workspaceId);
    return matches[0].workspaceId;
  }

  private async scopedSession(id: string, workspaceId: string, explicitOpen = false, fresh = false) {
    const valid = this.lease(workspaceId);
    const workspace = this.workspaces.get(workspaceId);
    await this.loadProfiles();
    valid();
    const row = await this.catalog.find(id, [workspace], fresh);
    valid();
    const key = sessionKey(workspaceId, id);
    const live = this.#open.get(key), prior = this.#detached.get(key);
    // Only an explicit open can select a moved transcript after disconnect.
    // Reusing an old path with a new inode would also reuse its daemon journal.
    const bound = live ? { path: live.summary.path, identity: live.identity } : prior;
    if (bound && (live || !explicitOpen || bound.path === row?.path)
      && (row?.path !== bound.path || this.catalog.fileIdentity(row.path) !== bound.identity))
      throw new Error("Session transcript identity changed");
    if (!row) throw new Error("Session was not found in this workspace");
    return this.withProfile(row);
  }

  async reference(id: string, workspaceId: string) {
    const valid = this.lease(workspaceId);
    const summary = await this.catalog.find(id, [this.workspaces.get(workspaceId)], true);
    valid();
    if (!summary) throw new Error("Referenced session does not belong to this workspace");
    const identity = this.catalog.fileIdentity(summary.path);
    const result = await readSessionReference(this.workspaces, summary);
    valid();
    await this.refreshBoundSession(summary, identity, true);
    valid();
    return result;
  }

  private async refreshBoundSession(summary: SessionSummary, identity: string, fresh = false) {
    // A second file can appear while the worker is starting or answering a request.
    const current = await this.catalog.find(summary.id, [this.workspaces.get(summary.workspaceId)], fresh);
    if (!current || current.path !== summary.path || this.catalog.fileIdentity(current.path) !== identity)
      throw new Error("Session transcript identity changed");
    return this.withProfile(current);
  }

  async open(id: string, paged = false, workspaceId?: string): Promise<OpenSession & { snapshot: unknown; eventCursor?: string }> {
    const target = workspaceId ?? await this.resolveWorkspace(id);
    return this.withSessionOperation(target, id, key => this.openUnlocked(id, paged, target, key));
  }

  private async openUnlocked(id: string, paged: boolean, workspaceId: string, key: string, reconnect = false): Promise<OpenSession & { snapshot: unknown; eventCursor?: string }> {
    const valid = this.lease(workspaceId);
    const summary = await this.scopedSession(id, workspaceId, !reconnect);
    valid();
    const existing = this.#open.get(key);
    if (existing) {
      existing.worker.authorize?.();
      const snapshot = await this.snapshot(existing.worker, paged);
      // A resident worker can append a title or label after it was opened.
      const refreshed = await this.refreshBoundSession(summary, existing.identity);
      valid();
      if (this.#open.get(key) !== existing) throw new Error("Session disconnected during open");
      existing.summary = refreshed;
      return { summary: existing.summary, worker: existing.worker, ...snapshot };
    }
    const identity = this.catalog.fileIdentity(summary.path);
    const workspace = this.workspaces.get(workspaceId);
    const worker = this.workerFactory(workspace.path, summary.path, this.repositoryRoot,
      this.daemonEnvironment, summary.presetId) as AgentWorker;
    this.#daemonWorkspace = workspace;
    try {
      this.prepare(worker, workspace, valid);
      const ready = await worker.start(paged) as WorkerMessage;
      valid();
      if (ready.session_id && ready.session_id !== id) throw new Error("Session transcript identity changed");
      const snapshot = await this.snapshot(worker, paged);
      // Startup plugins may append metadata while recovering an older
      // session (for example, an automatic title). Return that current
      // metadata instead of the catalog snapshot captured before startup.
      const open = { summary: await this.refreshBoundSession(summary, identity), worker };
      valid();
      this.track(open);
      return { ...open, ...snapshot };
    } catch (error) {
      this.#starting.delete(worker);
      await worker.close();
      throw error;
    }
  }

  async fork(id: string, name?: string, paged = false, at?: unknown, workspaceId?: string): Promise<OpenSession & { snapshot: unknown; eventCursor?: string }> {
    if (at !== undefined && (!at || typeof at !== "object" || !("session_id" in at) || at.session_id !== id))
      throw new Error("Invalid fork source");
    const target = workspaceId ?? await this.resolveWorkspace(id);
    const source = await this.withSessionOperation(target, id, key => {
      this.checkImplicitTarget(key, id);
      return this.openUnlocked(id, paged, target, key, true);
    });
    const valid = this.lease(source.summary.workspaceId);
    const destination = join(dirname(source.summary.path),
      `${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}-${randomUUID().slice(0, 8)}.jsonl`);
    await this.worker(id, workspaceId, false, source.worker);
    valid();
    const result = await source.worker.call("session.fork", { destination, ...(at === undefined ? {} : { at }) }) as {
      path: string;
      "session-id": string;
    };
    valid();
    const workspace = this.workspaces.get(source.summary.workspaceId);
    if (source.summary.presetId) {
      this.#profiles.set(result.path, source.summary.presetId);
      await this.saveProfiles();
    }
    const worker = this.workerFactory(workspace.path, result.path, this.repositoryRoot,
      this.daemonEnvironment, source.summary.presetId) as AgentWorker;
    this.#daemonWorkspace = workspace;
    try {
      this.prepare(worker, workspace, valid);
      await worker.start(paged);
      valid();
      if (name?.trim()) await worker.call("session.rename", { name: name.trim() });
      const snapshot = await this.snapshot(worker, paged);
      const summary = await this.catalog.describe(result.path, workspace.id);
      if (!summary) throw new Error("Forked session did not initialize");
      const open = { summary: {
        ...summary,
        id: result["session-id"],
        ...(source.summary.presetId ? { presetId: source.summary.presetId } : {}),
      }, worker };
      await this.#owners.observe([open.summary]);
      valid();
      this.track(open);
      return { ...open, ...snapshot };
    } catch (error) {
      this.#starting.delete(worker);
      await worker.close();
      if (source.summary.presetId) {
        this.#profiles.delete(result.path);
        await this.saveProfiles();
      }
      throw error;
    }
  }

  async reviewSource(workspaceId: string): Promise<AgentWorker> {
    const entry = [...this.#open.values()].find(open => open.summary.workspaceId === workspaceId);
    if (!entry) throw new Error("Open a trusted source session before reviewing its candidate");
    return this.worker(entry.summary.id, workspaceId);
  }

  // After an asynchronous preflight, require the original connection and a new
  // scan. Never hydrate a replacement or reuse a listing from before the wait.
  async worker(id: string, workspaceId?: string, allowScopedOpen = false, expected?: AgentWorker): Promise<AgentWorker> {
    const target = workspaceId ?? await this.resolveWorkspace(id);
    return this.withSessionOperation(target, id, async key => {
      const existing = this.#open.get(key);
      if (expected && existing?.worker !== expected) throw new Error("Session disconnected during preflight");
      if (!existing) {
        if (workspaceId !== undefined && !allowScopedOpen) throw new Error("Review requires an open session in this workspace");
        this.checkImplicitTarget(key, id);
        return (await this.openUnlocked(id, true, target, key, true)).worker;
      }
      await this.scopedSession(id, target, false, !!expected);
      if (workspaceId === undefined) this.#owners.check(id, target);
      existing.worker.authorize?.();
      if (this.#open.get(key) !== existing) throw new Error("Session disconnected during lookup");
      return existing.worker;
    });
  }

  async commandStatus(id: string, commandId: string, workspaceId?: string): Promise<unknown> {
    const target = workspaceId ?? await this.resolveWorkspace(id);
    const valid = this.lease(target);
    const summary = await this.scopedSession(id, target, false, true);
    valid();
    const identity = this.catalog.fileIdentity(summary.path);
    const workspace = this.workspaces.get(target);
    const control = this.workerFactory(workspace.path, summary.path, this.repositoryRoot,
      this.daemonEnvironment, summary.presetId) as AgentWorker;
    control.authorize = valid;
    try {
      const result = await control.callDaemon("command.status", { command_id: commandId });
      valid();
      await this.refreshBoundSession(summary, identity, true);
      valid();
      if (workspaceId === undefined) this.#owners.check(id, target);
      return result;
    } finally { await control.close(); }
  }

  async archive(id: string, workspaceId?: string): Promise<{ archived: boolean }> {
    const legacy = workspaceId === undefined;
    if (workspaceId === undefined) {
      // Even a removed project's receipt can be the intended retry. Never
      // redirect it to the last allowlisted workspace just because it is alone.
      await this.loadArchiveTargets();
      const choices = new Set([...this.#archiveTargets.values()].filter(entry => entry.id === id).map(entry => entry.workspaceId));
      const roots = this.workspaces.list();
      if (roots.length === 1) choices.add(roots[0].id);
      else for (const row of await this.listAll()) if (row.id === id) choices.add(row.workspaceId);
      if (choices.size > 1) throw new Error("Ambiguous session ID, specify a workspace");
      workspaceId = choices.values().next().value;
      this.#owners.check(id, workspaceId);
      if (!workspaceId) throw new Error("Session was not found in an allowlisted workspace");
    }
    const target = workspaceId;
    return this.withSessionOperation(target, id, key => this.archiveUnlocked(id, target, key, legacy));
  }

  private async archiveUnlocked(id: string, workspaceId: string, key: string, legacy: boolean): Promise<{ archived: boolean }> {
    const valid = this.lease(workspaceId);
    await Promise.all([this.loadProfiles(), this.loadArchiveTargets()]);
    valid();
    const open = this.#open.get(key);
    const known = this.#archiveTargets.get(key);
    if (!known) this.checkImplicitTarget(key, id);
    const summary = known || await this.scopedSession(id, workspaceId);
    if (open && open.summary.path !== summary.path) throw new Error("Session transcript identity changed");
    const workspace = this.workspaces.get(summary.workspaceId);
    valid();
    if (![".qi-agent", ".bb-agent"].some((root) =>
      dirname(summary.path) === join(workspace.path, root, "sessions"))
      || !summary.path.endsWith(".jsonl")) {
      throw new Error("Session archive source is outside the allowlisted session directories");
    }
    const archiveDirectory = join(dirname(dirname(summary.path)), "archive", "sessions");
    const archivePath = join(archiveDirectory, basename(summary.path));
    await Promise.all([
      assertRealArchiveDirectory(dirname(dirname(summary.path))),
      assertRealArchiveDirectory(dirname(summary.path)),
      assertRealArchiveDirectory(dirname(archiveDirectory)),
      assertRealArchiveDirectory(archiveDirectory),
    ]);
    const sourceInfo = await existingPathInfo(summary.path);
    const identity = known ? known.identity : this.catalog.fileIdentity(summary.path);
    if (sourceInfo) {
      if (!sourceInfo.isFile() || await realpath(summary.path) !== summary.path) {
        throw new Error("Session archive source must be a real allowlisted file");
      }
      const current = await this.catalog.find(id, [workspace]);
      const attached = open || this.#detached.get(key);
      if (current?.path !== summary.path
        || (identity !== undefined && identity !== this.catalog.fileIdentity(summary.path))
        || (attached && attached.identity !== this.catalog.fileIdentity(summary.path))) {
        throw new Error("Session archive source was replaced by a different or invalid session");
      }
    } else if (!known) throw new Error("Session archive source disappeared");
    const destinationInfo = await existingPathInfo(archivePath);
    if (destinationInfo && (!destinationInfo.isFile() || await realpath(archivePath) !== archivePath)) {
      throw new Error("Session archive destination must be a real allowlisted file");
    }
    const presetId = this.#profiles.get(summary.path);
    if (presetId && this.#profiles.get(archivePath) !== presetId) {
      const previous = this.#profiles.get(archivePath);
      if (previous) throw new Error("Session archive destination already has a different profile");
      this.#profiles.set(archivePath, presetId);
      try {
        // Keep both keys until the daemon confirms completion. If the host
        // exits or the response is lost, either transcript location retains
        // its preset; no profile write can strand an already moved transcript.
        await this.saveProfiles();
      } catch (error) {
        if (previous) this.#profiles.set(archivePath, previous);
        else this.#profiles.delete(archivePath);
        throw error;
      }
    }
    valid();
    if (!known) {
      this.#archiveTargets.set(key, { id, workspaceId: summary.workspaceId, path: summary.path, identity });
      try {
        // This stores retry identity only. The daemon remains the authority
        // for archived state, writer shutdown and recovering the file move.
        await this.saveArchiveTargets();
      } catch (error) {
        this.#archiveTargets.delete(key);
        throw error;
      }
    }
    valid();
    const current = await this.catalog.find(id, [workspace], true);
    valid();
    if (legacy) this.#owners.check(id, workspaceId);
    if (sourceInfo ? current?.path !== summary.path || (identity !== undefined && this.catalog.fileIdentity(summary.path) !== identity)
      : current !== null) throw new Error("Session archive source was replaced by a different or invalid session");
    const control = open?.worker || this.workerFactory(workspace.path, summary.path,
      this.repositoryRoot, this.daemonEnvironment, presetId) as AgentWorker;
    control.authorize = valid;
    this.#daemonWorkspace = workspace;
    try {
      const result = await control.callDaemon("session.archive", {
        session_path: summary.path, archive_path: archivePath,
      }, 30_000) as { archived?: boolean; session_path?: string };
      if (result.archived !== true || result.session_path !== archivePath) {
        throw new Error("Daemon did not confirm the session archive destination");
      }
      this.catalog.invalidate(summary.path);
      this.#detached.delete(key);
      if (open) {
        this.#open.delete(key);
        await open.worker.close();
      }
      if (this.#profiles.delete(summary.path)) {
        try {
          await this.saveProfiles();
        } catch {
          // The preflight write already durably saved both keys. Retaining a
          // redundant old-path key is safe; reporting archive failure here
          // would misleadingly imply the daemon had not stopped/moved it.
          if (presetId) this.#profiles.set(summary.path, presetId);
        }
      }
      return { archived: true };
    } finally {
      // callDaemon deliberately skips start(): archiving a historical file
      // must not create a worker or append startup events to its transcript.
      if (!open) await control.close();
    }
  }

  async closeAll(): Promise<void> {
    this.#closed = true;
    this.#unsubscribeWorkspace();
    this.catalog.release();
    const workers = new Set([...this.#open.values()].map(({ worker }) => worker));
    for (const worker of this.#starting.keys()) workers.add(worker);
    for (const worker of workers) worker.revoke?.();
    await Promise.allSettled([...workers].map((worker) => worker.close()));
    this.#open.clear();
    this.#detached.clear();
    this.#starting.clear();
  }

  async shutdownDaemon(): Promise<void> {
    const active = this.#open.values().next().value?.worker as AgentWorker | undefined;
    const workspace = this.#daemonWorkspace;
    if (!active && !workspace) return;
    const worker = active || this.workerFactory(workspace!.path,
      join(workspace!.path, ".qi-agent", ".daemon-control"),
      this.repositoryRoot, this.daemonEnvironment) as AgentWorker;
    try {
      // The final session may already be archived or detached. Shutdown is
      // daemon-level control and must never hydrate that session to work.
      const hello = await worker.callDaemon("daemon.hello") as { capabilities?: string[] };
      const runtime = this.daemonEnvironment.runtimeDirectory;
      if (!runtime || !hello.capabilities?.includes("daemon.shutdown-preserve.v1")) {
        throw new Error("Daemon does not support preserving sessions on close; runtime retained");
      }
      const accepted = await worker.callDaemon("daemon.shutdown", { preserve_sessions: true }, 2_000);
      await waitForDaemonShutdown(runtime, accepted);
      this.#daemonWorkspace = null;
    } finally {
      if (!active) await worker.close();
    }
  }

  async closeWorkspace(workspaceId: string): Promise<void> {
    this.#workspaceEpochs.set(workspaceId, (this.#workspaceEpochs.get(workspaceId) || 0) + 1);
    this.catalog.release(workspaceId);
    const entries = [...this.#open.entries()]
      .filter(([, open]) => open.summary.workspaceId === workspaceId);
    const workers = new Set([...entries.map(([, open]) => open.worker),
      ...[...this.#starting].filter(([, id]) => id === workspaceId).map(([worker]) => worker)]);
    for (const [key] of entries) this.#open.delete(key);
    for (const [key, prior] of this.#detached) if (prior.workspaceId === workspaceId) this.#detached.delete(key);
    for (const worker of workers) {
      worker.revoke?.();
      this.#starting.delete(worker);
    }
    await Promise.allSettled([...workers].map((worker) => worker.close()));
  }

  private async reloadTargets(selectors: readonly ProviderReloadSelector[], failures: ProviderReloadResult["failures"]) {
    const byId = new Map<string, string | null>();
    if (selectors.some(item => typeof item === "string")) {
      await this.loadArchiveTargets();
      if (this.workspaces.list().length > 1) await this.listAll();
      for (const { summary } of this.#open.values()) byId.set(summary.id, summary.workspaceId);
      for (const item of selectors) {
        if (typeof item === "string" && this.#owners.ambiguous(item)) byId.set(item, null);
      }
    }
    const selected: (OpenSession & { legacy?: boolean })[] = [];
    const seen = new Set<string>();
    for (const item of selectors) {
      const sessionId = typeof item === "string" ? item : item.sessionId;
      const workspaceId = typeof item === "string" ? byId.get(item) : item.workspaceId;
      const key = sessionKey(workspaceId ?? "", sessionId);
      if (seen.has(key)) continue;
      seen.add(key);
      const entry = this.#open.get(key);
      if (entry) selected.push({ ...entry, legacy: typeof item === "string" });
      else if (workspaceId === null) failures.push({ sessionId, sessionName: sessionId,
        code: "ambiguous_session", message: "多个工作区存在同一会话编号，请指定工作区" });
      else failures.push({ workspaceId, sessionId, sessionName: sessionId,
        code: "session_not_open", message: "会话已断开，请重新打开后重试" });
    }
    return selected;
  }

  async reloadProviderSettings(selectors?: readonly ProviderReloadSelector[]): Promise<ProviderReloadResult> {
    const appliedTargets: ProviderReloadTarget[] = [];
    const report: ProviderReloadResult = { scope: "open-web-sessions", applied: [], appliedTargets, failures: [] };
    const entries: (OpenSession & { legacy?: boolean })[] = selectors
      ? await this.reloadTargets(selectors, report.failures) : [...this.#open.values()];
    const results = await Promise.allSettled(entries.map(async ({ worker, summary, legacy }) => {
      // A retry may use only the worker that was selected. Never start or
      // reconnect a worker to satisfy an old configuration failure.
      if (selectors) await this.worker(summary.id, summary.workspaceId, false, worker);
      if (legacy) this.#owners.check(summary.id, summary.workspaceId);
      const result = await worker.call("provider.settings.reload", {}, 10_000);
      worker.authorize?.();
      if (this.#open.get(sessionKey(summary.workspaceId, summary.id))?.worker !== worker)
        throw new Error("会话连接已更换，请重新打开后重试");
      return result;
    }));
    results.forEach((result, index) => {
      const { id: sessionId, workspaceId, name } = entries[index].summary;
      const target = { sessionId, workspaceId }, sessionName = name || sessionId;
      if (result.status === "fulfilled") {
        report.applied.push(sessionId);
        appliedTargets.push(target);
        const warnings = (result.value as { warnings?: unknown } | null)?.warnings;
        if (Array.isArray(warnings)) for (const message of warnings) {
          if (typeof message === "string") (report.warnings ||= []).push({ ...target, sessionName, message });
        }
      } else report.failures.push({ ...target, sessionName,
        message: result.reason instanceof Error ? result.reason.message : "会话配置加载失败" });
    });
    return report;
  }
}
