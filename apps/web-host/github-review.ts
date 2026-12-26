import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { allowedPath } from "./workspace-files.js";

export interface Discussion {
  ticket?: string; authorization: string; repository: string; number: number; title: string; base: string; head: string;
  comments: { path: string; body: string; side: "LEFT" | "RIGHT"; line: number | null; stale: boolean }[];
  unavailable?: boolean;
}

const sha = (id: unknown) => typeof id === "string" && /^[a-f0-9]{40}$/.test(id);
const execute = promisify(execFile);

async function grant(file: string, root: string, repository: string, scope: string) {
  if (!isAbsolute(file) || await realpath(file) !== file || file.startsWith(root + "/")) throw new Error();
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 8192 || stat.mode & 0o077 || stat.uid !== process.getuid?.()) throw new Error();
    const value = JSON.parse(await handle.readFile("utf8"));
    if (value.access !== "pull_requests:read" || value.root !== root || value.repository !== repository
      || !Number.isSafeInteger(value.id) || value.id < 1 || typeof value.token !== "string"
      || !/^[A-Za-z0-9_-]{1,512}$/.test(value.token)) throw new Error();
    const config = join(root, ".git", "config");
    if (await realpath(config) !== config) throw new Error();
    const { stdout } = await execute("git", ["config", "--file", config, "--no-includes", "--get-all", "remote.origin.url"],
      { cwd: root, timeout: 1000, maxBuffer: 4096, env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
    if (!["https://github.com/", "git@github.com:", "ssh://git@github.com/"].some(prefix =>
      stdout === prefix + repository + "\n" || stdout === prefix + repository + ".git\n")) throw new Error();
    const authorization = createHash("sha256").update(JSON.stringify([scope, root, repository, value.id,
      stat.dev, stat.ino, stat.ctimeMs])).digest("hex");
    return { authorization, id: value.id as number, token: value.token as string };
  } finally { await handle.close(); }
}

// A displayed snapshot can check its local grant without any further GitHub requests.
export async function checkGrant(file: string, root: string, repository: string, scope: string, authorization: string) {
  const current = await grant(file, root, repository, scope).catch(() => null);
  if (!current || current.authorization !== authorization) throw new Error("GitHub review authorization changed");
  return { authorized: true, authorization: current.authorization };
}

let active = 0;
export async function githubReview(file: string | undefined, root: string, repository: string, pr: string,
  scope: string, transport: typeof fetch, authorize: () => Promise<void>,
  denied: () => void, expected?: Pick<Discussion, "authorization" | "base" | "head">) {
  if (!file || !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,99}$/.test(repository)
    || !/^[1-9]\d{0,8}$/.test(pr)) throw new Error("Select one authorized GitHub repository and PR number");
  if (active >= 3) throw new Error("GitHub review busy");
  active++;
  try {
    const initial = await grant(file, root, repository, scope);
    if (expected && initial.authorization !== expected.authorization) throw new Error();
    const signal = AbortSignal.timeout(expected ? 1500 : 12000);
    const verify = async () => {
      await authorize();
      const current = await grant(file, root, repository, scope);
      if (current.token !== initial.token || current.authorization !== initial.authorization) throw new Error();
    };
    const path = `https://api.github.com/repos/${repository}/pulls/${pr}`;
    let remaining = 4 * 1024 * 1024;
    async function get(suffix = "") {
      await verify();
      const response = await transport(path + suffix, { method: "GET", redirect: "error", cache: "no-store", signal,
        headers: { Accept: "application/vnd.github+json", Authorization: "Bearer " + initial.token, "User-Agent": "qi-agent-review" } });
      if ([401, 403, 404].includes(response.status)) denied();
      if (!response.ok || !response.body) { await response.body?.cancel(); throw new Error(); }
      const chunks: Buffer[] = [];
      for await (const bytes of response.body) {
        remaining -= bytes.length;
        if (remaining < 0) throw new Error();
        chunks.push(Buffer.from(bytes));
      }
      return { data: JSON.parse(Buffer.concat(chunks).toString()), next: /rel="next"/.test(response.headers.get("link") || "") };
    }
    async function metadata() {
      const { data } = await get();
      if (data.number !== Number(pr) || typeof data.title !== "string" || ![data.base, data.head].every(end =>
        end?.repo?.id === initial.id && end.repo.full_name === repository && sha(end.sha))) throw new Error();
      return { authorization: initial.authorization, repository, number: data.number, title: data.title.slice(0, 512), base: data.base.sha, head: data.head.sha };
    }
    const start = await metadata();
    const comments: Discussion["comments"] = [];
    if (expected) {
      if (start.base !== expected.base || start.head !== expected.head) throw new Error();
      return { discussion: { ...start, comments }, verify };
    }
    const seen = new Set<number>();
    for (let page = 1; ; page++) {
      if (page > 10) throw new Error();
      // Never follow server-supplied URLs with the bearer credential.
      const { data, next } = await get(`/comments?per_page=100&page=${page}`);
      if (!Array.isArray(data) || data.length > 100) throw new Error();
      for (const row of data) {
        if (row.pull_request_url !== path || !Number.isSafeInteger(row.id) || seen.has(row.id)
          || typeof row.path !== "string" || typeof row.body !== "string") throw new Error();
        seen.add(row.id);
        if (!allowedPath(row.path) || row.path.length > 2048 || /[\\\x00-\x1f\x7f]/.test(row.path)) continue;
        const line = Number.isSafeInteger(row.line) && row.line > 0 ? row.line : null;
        const stale = row.commit_id !== start.head || row.original_commit_id !== start.head || !line
          || !["LEFT", "RIGHT"].includes(row.side) || row.subject_type === "file";
        comments.push({ path: row.path, body: row.body.slice(0, 4096), side: row.side === "LEFT" ? "LEFT" : "RIGHT", line, stale });
      }
      if (!next) break;
    }
    const end = await metadata();
    if (start.base !== end.base || start.head !== end.head) throw new Error();
    return { discussion: { ...end, comments } satisfies Discussion, verify };
  } catch {
    throw new Error("GitHub review unavailable. Check authorization, repository, PR and revision, then retry.");
  } finally { active--; }
}
