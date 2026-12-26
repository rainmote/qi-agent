import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodingCandidates, type CandidateWriter, type CodingCandidateConfig } from "./coding-candidates.js";
import { WorkspaceRegistry } from "./workspaces.js";

export const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
export async function fixture(runVerifier?: ConstructorParameters<typeof CodingCandidates>[3]) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "qi-coding-test-")));
  const source = join(root, "source"), controller = join(root, "controller"), verifier = join(root, "verifier");
  await mkdir(join(source, "src"), { recursive: true }); await mkdir(controller); await mkdir(verifier);
  await writeFile(join(source, "src/value.mjs"), "export const value=1;\n");
  git(source, "init", "-b", "main"); git(source, "add", ".");
  git(source, "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "base");
  const sha = git(source, "rev-parse", "HEAD");
  for (const file of ["maintenance/lib", "maintenance/checks.json", "maintenance/policy.json", "evals/lib"]) {
    await cp(file, join(controller, file), { recursive: true });
  }
  git(controller, "init", "-b", "main"); git(controller, "add", ".");
  git(controller, "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "trusted-fixture");
  const controllerSha = git(controller, "rev-parse", "HEAD");
  await writeFile(join(root, "profile.edn"), "{:plugins []}");
  await writeFile(join(verifier, "acceptance.mjs"), "import test from 'node:test';import assert from 'node:assert/strict';const {value}=await import('file://'+process.cwd()+'/src/value.mjs');test('value repaired',()=>assert.equal(value,2));");
  const workspaces = new WorkspaceRegistry(join(root, "web")); await workspaces.load(source);
  const workspace = workspaces.list()[0];
  const contract = join(root, "contract.json");
  await writeFile(contract, JSON.stringify({ schema_version: 1, task_id: "fixture", goal: "repair value", kind: "bug", base_sha: sha,
    image: "sha256:" + "a".repeat(64), profile_path: join(root, "profile.edn"), verifier_dir: verifier,
    allowed_files: ["src/value.mjs"], checks: [{ id: "parse", argv: ["node", "--check", "src/value.mjs"], timeout_seconds: 10 }],
    acceptance: { file: "acceptance.mjs", tests: ["value repaired"] } }));
  const config: CodingCandidateConfig = { schema_version: 1, controller_path: controller, controller_sha: controllerSha,
    directory: join(root, "candidates"), contracts: { [workspace.id]: contract } };
  let writers: CandidateWriter[] | Error = [];
  const inspect = async () => { if (writers instanceof Error) throw writers; return writers; };
  const manager = new CodingCandidates(config, workspaces, inspect, runVerifier); await manager.initialize();
  const input = { workspace_id: workspace.id, base_sha: sha, command_id: "coding-command-1" };
  return { root, source, controller, config, contract, manager, workspaces, inspect, input,
    setWriters: (value: CandidateWriter[] | Error) => { writers = value; },
    close: () => rm(root, { recursive: true, force: true }) };
}
