import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, opendir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Discussion } from "./github-review.js";
import { allowedPath } from "./workspace-files.js";

const execute = promisify(execFile);
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const pageSize = 20, blobLimit = 256 * 1024, patchLimit = 128 * 1024;
let active = 0;

export interface ReviewFile { index: number; path: string; from?: string; status: string }
export interface ReviewPage {
  base: string; head: string; page: number; pages: number; total: number; omitted: number;
  files: ReviewFile[];
  detail?: { index: number; binary: boolean; truncated: boolean; diff: string };
}
export type ReviewResult = ReviewHistory | ReviewPage | { discussion: Discussion } | { authorized: true; authorization: string; nonce?: string };
export interface ReviewHistory { candidate?: { id: string; base: string }; commits: { id: string; subject: string }[] }

function number(value: string | null) {
  if (value === null || !/^(0|[1-9]\d{0,4})$/.test(value)) throw new Error("Invalid review index");
  return Number(value);
}

export async function reviewRepository(root: string) {
  const git = join(root, ".git"), objects = join(git, "objects");
  for (const dir of [root, git, objects]) {
    if (await realpath(dir) !== dir || !(await lstat(dir)).isDirectory()) throw new Error("Open a standalone repository root");
  }
  let buckets = 0;
  for await (const entry of await opendir(objects)) {
    if (++buckets > 512 || entry.isSymbolicLink()) throw new Error("Unsupported Git object directory");
  }
  for (const path of [join(git, "commondir"), join(objects, "info", "alternates"), join(objects, "info", "http-alternates")]) {
    try { await lstat(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
    throw new Error("External Git object stores are unsupported");
  }
  return { git, objects };
}

function entries(raw: Buffer) {
  const parts = new TextDecoder("utf-8", { fatal: true }).decode(raw).split("\0");
  const files: (ReviewFile & { old: string; next: string; before: string; after: string })[] = [];
  let omitted = 0;
  const safe = (path: string) => path.length <= 2048 && !/[\\\x00-\x1f\x7f]/.test(path) && allowedPath(path);
  for (let i = 0; i < parts.length - 1;) {
    const [before, after, old, next, status] = parts[i++].slice(1).split(" ");
    const from = status.startsWith("R") ? parts[i++] : undefined;
    const path = parts[i++];
    if (!oid.test(old) || !oid.test(next) || !path) throw new Error("Invalid Git diff");
    if (!safe(path) || (from && !safe(from)) || ![before, after].every(mode => /^(000000|100644|100755)$/.test(mode))) {
      omitted++; continue;
    }
    files.push({ index: files.length, path, from, status, old, next, before, after });
  }
  return { files, omitted };
}

// The only command using repository configuration resolves HEAD. All object reads
// run with private metadata, no worktree, refs, local drivers or remote settings.
export async function gitReview(root: string, query: URLSearchParams, detachedTip?: string, discussion?: Discussion): Promise<ReviewResult> {
  if (active >= 3) throw new Error("Git review busy");
  active++;
  let scratch: string | undefined;
  try {
    const { git, objects } = await reviewRepository(root);
    const dir = scratch = await mkdtemp(join(tmpdir(), "qi-review-"));
    const deadline = Date.now() + 6000;
    async function run(args: string[], source = false, patch = false): Promise<Buffer> {
      const timeout = deadline - Date.now();
      if (timeout <= 0) throw new Error("Git review timed out");
      try {
        const { stdout } = await execute("git", ["--no-pager", "--no-replace-objects", ...args], {
          cwd: dir, timeout, killSignal: "SIGKILL", maxBuffer: 2 * 1024 * 1024, encoding: "buffer",
          env: { PATH: process.env.PATH, HOME: dir, LC_ALL: "C", GIT_DIR: source ? git : dir,
            GIT_OBJECT_DIRECTORY: objects, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_ATTR_NOSYSTEM: "1", GIT_OPTIONAL_LOCKS: "0", GIT_ALLOW_PROTOCOL: "",
            GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
        });
        return stdout;
      } catch (error) {
        const failure = error as { code?: number; stdout?: Buffer };
        if (patch && failure.code === 1 && failure.stdout?.length) return failure.stdout;
        throw new Error("Git review unavailable, missing local objects or limit exceeded");
      }
    }
    const base = query.get("base"), head = query.get("head");
    const history = base === null && head === null;
    const tip = history ? detachedTip ?? (await run(["rev-parse", "--verify", "HEAD"], true)).toString().trim() : head;
    if (!tip || !oid.test(tip)) throw new Error("Expected a full commit ID");
    await mkdir(join(dir, "refs"));
    await writeFile(join(dir, "HEAD"), "ref: refs/heads/unused\n");
    await writeFile(join(dir, "config"), "[core]\n bare = true\n" +
      (tip.length === 64 ? " repositoryformatversion = 1\n[extensions]\n objectformat = sha256\n" : ""));
    if (history) {
      const log = await run(["log", "-60", "--no-show-signature", "--format=%H%x00%s", tip, "--"]);
      return { commits: log.toString().trimEnd().split("\n").map(line => {
        const [id, subject] = line.split("\0"); return { id, subject: subject.slice(0, 120) };
      }) };
    }
    if (!base || !head || !oid.test(base) || base.length !== head.length) throw new Error("Select two full commit IDs");
    for (const id of [base, head]) {
      const type = await run(["cat-file", "-t", id]).catch(error => {
        if (!discussion) throw error;
        return null;
      });
      if (!type) return { discussion: { ...discussion!, unavailable: true, comments: [] } };
      if (type.toString().trim() !== "commit") throw new Error("Expected a commit");
    }
    const raw = await run(["diff-tree", "-r", "--raw", "-z", "--no-abbrev", "--no-ext-diff", "--no-textconv",
      "--ignore-submodules=none", "-M", "-l200", base, head, "--"]);
    const { files, omitted } = entries(raw);
    const page = number(query.get("page") ?? "0"), pages = Math.max(1, Math.ceil(files.length / pageSize));
    if (page >= pages) throw new Error("Page out of range");
    const visible = files.slice(page * pageSize, (page + 1) * pageSize);
    const result: ReviewPage = { base, head, page, pages, total: files.length, omitted,
      files: visible.map(({ index, path, from, status }) => ({ index, path, from, status })) };
    if (discussion) {
      const paths = new Set(files.map(f => f.path));
      // GitHub's old side is the merge base. Only align it when it is
      // provably the same object as the selected base.
      const sameLeft = !discussion.comments.some(c => !c.stale && c.side === "LEFT") ||
        await run(["merge-base", base, head]).then(bytes => bytes.toString().trim() === base, () => false);
      const comments = discussion.comments.map(comment =>
        paths.has(comment.path) && (comment.side === "RIGHT" || sameLeft) ? comment : { ...comment, stale: true });
      return { discussion: { ...discussion, comments } };
    }
    if (!query.has("file")) return result;
    const index = number(query.get("file")), file = visible.find(item => item.index === index);
    if (!file) throw new Error("File outside this page");
    const detail: NonNullable<ReviewPage["detail"]> = { index, binary: false, truncated: false, diff: "" };
    result.detail = detail;
    for (const [name, id] of [["before", file.old], ["after", file.next]]) {
      if (/^0+$/.test(id)) continue;
      if (Number(await run(["cat-file", "-s", id])) > blobLimit) { detail.truncated = true; return result; }
      const blob = await run(["cat-file", "blob", id]);
      if (blob.includes(0)) { detail.binary = true; return result; }
      const mode = name === "before" ? file.before : file.after;
      await writeFile(join(dir, name), blob, { mode: mode === "100755" ? 0o700 : 0o600 });
    }
    const patch = await run(["diff", "--no-index", "--no-ext-diff", "--no-textconv", "--no-color", "--",
      file.status === "A" ? "/dev/null" : "before", file.status === "D" ? "/dev/null" : "after"], false, true);
    detail.truncated = patch.length > patchLimit;
    detail.diff = patch.subarray(0, patchLimit).toString();
    return result;
  } finally {
    active--;
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }
}
