import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { CodingCandidate } from "./coding-candidates.js";

async function directory(path: string) {
  const info = await lstat(path, { bigint: true });
  if (!info.isDirectory() || await realpath(path) !== path) throw new Error("Invalid review directory");
  return [path, String(info.dev), String(info.ino), String(info.birthtimeNs)];
}

async function metadata(path: string) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > 16384) throw new Error("Invalid review metadata");
    return await handle.readFile("utf8");
  } finally { await handle.close(); }
}

export async function reviewSourceIdentity(source: string) {
  const git = join(source, ".git");
  return JSON.stringify(await Promise.all([source, git, join(git, "objects")].map(directory)));
}

// Only the host's prepare operation may create this pin. Never enroll an existing
// checkout from a browser request, an unconfirmed prepare or a recovered pointer.
export async function reviewBinding(source: string, record: CodingCandidate) {
  const git = join(source, ".git"), admin = join(git, "worktrees", record.candidate_id);
  const admission = join(git, "qi-maintenance-admission");
  const identity = await reviewSourceIdentity(source);
  const dirs = await Promise.all([admission, record.cwd, admin].map(directory));
  const pointer = join(record.cwd, ".git");
  if (await metadata(pointer) !== `gitdir: ${admin}\n` || await metadata(join(admin, "gitdir")) !== pointer + "\n"
    || await metadata(join(admin, "commondir")) !== "../..\n") throw new Error("Candidate worktree link changed");
  const active = await metadata(join(admission, "active.json"));
  const lease = JSON.parse(active);
  if (lease.task_id !== record.candidate_id || lease.base_sha !== record.base_sha || lease.common_dir !== git
    || lease.state_root !== record.state_root || !lease.owner_token) throw new Error("Invalid review admission");
  const head = await metadata(join(admin, "HEAD"));
  if (!/^[a-f0-9]{40}\n$/.test(head)) throw new Error("Review requires a detached candidate HEAD");
  const pin = createHash("sha256").update(JSON.stringify([identity, dirs, active, record.intent_sha256])).digest("hex");
  return { pin, tip: head.trim(), identity, owner: lease.owner_token };
}
