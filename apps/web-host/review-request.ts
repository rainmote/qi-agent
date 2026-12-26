import type { ServerResponse } from "node:http";
import { join } from "node:path";
import type { ReviewWatches } from "./review-watch.js";
import { randomUUID } from "node:crypto";
import type { CodingCandidates } from "./coding-candidates.js";
import type { SessionManager } from "./sessions.js";
import type { WorkspaceRegistry } from "./workspaces.js";
import type { AgentWorker } from "./worker.js";
import { checkGrant, githubReview } from "./github-review.js";
import { gitReview, reviewRepository } from "./git-review.js";

// Workspace records are replaced on withdrawal/re-admission. A grant from
// a previous lease (or a previous host) cannot validate the new association.
const leases = new WeakMap<object, string>();
function leaseId(workspace: object) {
  const id = leases.get(workspace) ?? randomUUID();
  leases.set(workspace, id);
  return id;
}

async function trusted(worker: AgentWorker, path: string) {
  if (worker.workspaceRoot !== path) throw new Error("Wrong review workspace");
  const trust = await worker.call("trust.status") as Record<string, unknown>;
  if (trust?.configured !== true || trust.decision !== "allow" || trust.root !== path)
    throw new Error("Git review requires a trusted workspace");
  return trust;
}

export async function reviewRequest(params: URLSearchParams, workspaceId: string,
  workspaces: WorkspaceRegistry, sessions: SessionManager, candidates: CodingCandidates | undefined,
  options: { githubReviewFile?: string; githubTransport?: typeof fetch },
  watches?: ReviewWatches, stream?: ServerResponse) {
  const session = params.get("session");
  if (!session) throw new Error("Open a trusted session first");
  const probe = params.has("authorization");
  if (stream && (!probe || !watches)) throw new Error("Expected a local review grant");
  const remote = probe || params.has("pr") || params.has("repository");
  const allowed = remote ? ["session", "repository", probe ? "authorization" : "pr"] : ["session", "base", "head", "page", "file"];
  if (probe && !stream && watches) allowed.push("watch");
  if (stream) allowed.push("ticket");
  if (!probe && remote && watches && params.get("recheck") === "1") allowed.push("recheck");
  for (const key of params.keys()) if (!allowed.includes(key) || params.getAll(key).length !== 1)
    throw new Error("Invalid review parameters");
  const workspace = workspaces.get(workspaceId), check = workspaces.lease(workspaceId);
  const managed = await candidates?.review(workspaceId);
  const root = managed?.source.path ?? workspace.path;
  const authorize = async () => {
    check();
    await trusted(await sessions.worker(session, workspaceId), workspace.path);
    if (managed) {
      await trusted(await sessions.reviewSource(managed.source.id), managed.source.path);
      const tip = await managed.validate();
      check();
      return tip;
    }
    check();
  };
  const tip = await authorize();
  if (!remote) {
    const review = await gitReview(root, params, tip);
    if (managed && "commits" in review) review.candidate = managed.candidate;
    await authorize();
    return review;
  }
  const file = options.githubReviewFile;
  if (!managed || !file) throw new Error("GitHub review requires a managed candidate and a host grant");
  const repository = params.get("repository") || "";
  const validate = async () => {
    await authorize();
    if (workspaces.list().some(w => file.startsWith(w.path + "/"))) throw new Error("Keep GitHub grants outside workspaces");
    await reviewRepository(root);
    check(); managed.check();
  };
  await validate();
  const epochs = async () => {
    const workers = [await sessions.worker(session, workspaceId), await sessions.reviewSource(managed.source.id)];
    return JSON.stringify([watches?.platformEpoch, ...workers.map(worker => worker.eventCursor?.split(":")[0])]);
  };
  const generation = await epochs();
  const scope = JSON.stringify([leaseId(workspace), leaseId(managed.source), managed.candidate.id, session, generation]);
  if (probe) {
    const authorization = params.get("authorization") || "";
    const result = await checkGrant(file, root, repository, scope, authorization);
    if (stream && watches) {
      const workers = [await sessions.worker(session, workspaceId), await sessions.reviewSource(managed.source.id)];
      const trust = await Promise.all([trusted(workers[0], workspace.path), trusted(workers[1], root)]);
      const paths = [file, join(root, ".git", "config"), join(root, ".git", "qi-maintenance-admission", "active.json")];
      for (const status of trust) {
        if (status.mutable && typeof status["trust-file"] === "string") paths.push(status["trust-file"]);
      }
      const revision = params.has("ticket") ? watches.take(params.get("ticket")!, authorization) : undefined;
      await watches.subscribe(stream, authorization, paths, workspaces, [workspaceId, managed.source.id], workers, async () => {
        await validate();
        await checkGrant(file, root, repository, scope, authorization);
        if (await epochs() !== generation) throw new Error("Review session changed");
        check(); managed.check();
      }, { workspace: workspaceId, session, repository }, revision && (async () => {
        await githubReview(file, root, repository, String(revision.number), scope, options.githubTransport ?? fetch,
          validate, () => watches.deny(), revision);
      }));
      return result;
    }
    if (await epochs() !== generation) throw new Error("Review session changed");
    check(); managed.check();
    return params.has("watch") ? { ...result, nonce: watches!.confirm(params.get("watch")!, authorization) } : result;
  }
  const { discussion, verify } = await githubReview(file, root, repository, params.get("pr") || "",
    scope, options.githubTransport ?? fetch, validate, () => watches?.deny());
  const { base, head } = discussion;
  const result = await gitReview(root, new URLSearchParams({ base, head }), undefined, discussion);
  await verify().catch(() => { throw new Error("GitHub review authorization changed"); });
  if (await epochs() !== generation) throw new Error("Review session changed");
  check(); managed.check();
  if (params.has("recheck") && watches && "discussion" in result) result.discussion.ticket = watches.issue(discussion);
  return result;
}
