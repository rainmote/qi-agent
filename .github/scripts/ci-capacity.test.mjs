import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { retryCapacity } from './retry-capacity.mjs';

const repo = 'rainmote/qi-agent', base = `https://api.github.com/repos/${repo}`;
const sha = 'a'.repeat(40), runId = 52739137224, jobId = 163227670272;
const input = { sha, runId, jobId, apply: true };
const failure = 'The job was not acquired by Runner of type hosted even after multiple attempts';
const notice = 'Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times.';

// Closed transport: no network implementation or credentials, even for --apply.
function fixture(directory) {
  const workflow = { id: 3, path: '.github/workflows/ci.yml', state: 'active' };
  const run = { id: runId, workflow_id: 3, check_suite_id: 4, path: workflow.path, repository: { full_name: repo },
    head_repository: { full_name: repo }, event: 'push', head_branch: 'main', head_sha: sha, run_attempt: 1, status: 'completed', conclusion: 'failure' };
  const common = { head_sha: sha, run_id: runId, run_attempt: 1, status: 'completed' };
  const target = { ...common, id: jobId, name: 'Headless UI (macos-15, webkit)', runner_id: 0, runner_name: '',
    conclusion: 'cancelled', steps: [], labels: ['macos-15'], check_run_url: `${base}/check-runs/${jobId}` };
  const gate = { ...common, name: 'UI Gate', id: 5, conclusion: 'failure', steps: [
    { name: 'Set up job', conclusion: 'success' }, { name: 'Require all UI and integration checks to succeed', conclusion: 'failure' }] };
  const jobs = [target, gate, ...['Test (ubuntu-24.04)', 'Test (macos-15)', 'Headless UI (ubuntu-24.04, chromium)',
    'MSRV 1.89 (ubuntu-24.04)', 'MSRV 1.89 (macos-15)', 'Dependency audit',
    ...['ubuntu-24.04', 'ubuntu-24.04-arm', 'macos-15', 'macos-15-intel'].map(os => `Dependency actions (${os}, no publish)`),
    ...['producer', 'consumer v4', 'consumer v8'].map(role => `Artifact transport ${role} (no publish)`)]
    .map((name, i) => ({ ...common, id: 10 + i, name, conclusion: name.startsWith('Artifact') ? 'skipped' : 'success' }))];
  const check = { id: jobId, app: { slug: 'github-actions' }, check_suite: { id: 4 }, head_sha: sha, name: target.name,
    status: 'completed', conclusion: 'cancelled', output: { annotations_count: 2 } };
  const annotations = [{ annotation_level: 'failure', message: failure }, { annotation_level: 'notice', message: notice }];
  const listing = { total_count: 1, workflow_runs: [run] }, head = { object: { sha } };
  const routes = new Map([['/actions/workflows/ci.yml', workflow], [`/actions/workflows/3/runs?head_sha=${sha}&branch=main&per_page=100`, listing],
    [`/actions/runs/${runId}/attempts/1/jobs?per_page=100`, { total_count: jobs.length, jobs }], [`/check-runs/${jobId}`, check],
    [`/check-runs/${jobId}/annotations?per_page=100`, annotations], ['/git/ref/heads/main', head], [`/actions/runs/${runId}`, run]]);
  const posts = [];
  const request = async (method, url) => {
    if (method === 'POST') { posts.push(url); return; }
    assert.equal(method, 'GET');
    assert.ok(url.startsWith(base) && routes.has(url.slice(base.length)), url);
    return structuredClone(routes.get(url.slice(base.length)));
  };
  return { workflow, run, target, jobs, gate, check, annotations, listing, head, posts, request, directory, routes };
}

const baseSha = 'b'.repeat(40), mergeSha = 'c'.repeat(40);
function pullFixture(directory, pr = 80) {
  const f = fixture(directory);
  const repository = () => ({ id: 9, full_name: repo, fork: false });
  const ref = 'opt2/ci';
  const binding = { id: 111, number: pr, head: { ref, sha, repo: { id: 9 } }, base: { ref: 'main', sha: baseSha, repo: { id: 9 } } };
  const pull = { ...structuredClone(binding), state: 'open', merged: false, mergeable: true, merge_commit_sha: mergeSha };
  pull.head.repo = repository(); pull.base.repo = repository();
  Object.assign(f.run, { event: 'pull_request', head_branch: ref, repository: repository(), head_repository: repository(), pull_requests: [binding] });
  for (const job of f.jobs) if (job.name.startsWith('Artifact') && (pr === 13 || !job.name.includes('v4'))) job.conclusion = 'success';
  f.head.object.sha = baseSha;
  const merge = { sha: mergeSha, parents: [{ sha: baseSha }, { sha }] };
  const mergeRef = { object: { sha: mergeSha } }, branch = { object: { sha } };
  f.routes.delete(`/actions/workflows/3/runs?head_sha=${sha}&branch=main&per_page=100`);
  f.routes.set(`/actions/workflows/3/runs?head_sha=${sha}&event=pull_request&per_page=100`, f.listing);
  f.routes.set(`/pulls/${pr}`, pull);
  f.routes.set(`/git/ref/heads/${ref}`, branch);
  f.routes.set(`/git/ref/pull/${pr}/merge`, mergeRef);
  f.routes.set(`/git/commits/${mergeSha}`, merge);
  return { ...f, pull, binding, merge, mergeRef, branch, args: { ...input, pr, baseSha } };
}

test('same-repository PRs bind current refs, merge parents, the event and the exact transport matrix', async t => {
  for (const number of [80, 13]) {
    const f = pullFixture(await scratch(t), number);
    const dry = await retryCapacity({ ...f.args, apply: false }, f);
    assert.equal(dry.status, 'ELIGIBLE');
    assert.equal(dry.mergeSha, mergeSha);
    assert.equal(dry.pr, number);
    assert.equal(dry.sha, sha);
    assert.equal(dry.baseSha, baseSha);
    assert.deepEqual(f.posts, []);
    assert.equal((await retryCapacity(f.args, f)).status, 'REQUESTED');
    await assert.rejects(retryCapacity(f.args, f), { code: 'EEXIST' });
    assert.deepEqual(f.posts, [`${base}/actions/runs/${runId}/rerun`]);
  }
});

test('non-boolean apply and incomplete explicit PR options never dispatch', async t => {
  const dir = await scratch(t);
  for (const patch of [{ apply: 'false' }, { apply: 'true' }, { apply: 1 }, { apply: null }, { pr: 80 }, { baseSha }, { pr: 0, baseSha }]) {
    const f = fixture(dir);
    await assert.rejects(retryCapacity({ ...input, ...patch }, f));
    assert.deepEqual(f.posts, []);
  }
});

test('reject ambiguous PR provenance, stale refs, missing pages, mixed failures and fork events', async t => {
  const dir = await scratch(t);
  for (const mutate of [f => f.run.event = 'pull_request_target', f => f.pull.state = 'closed', f => f.pull.merged = true,
    f => f.pull.mergeable = null, f => f.pull.number++, f => f.pull.head.repo.fork = true, f => f.pull.base.repo.id++,
    f => f.pull.head.repo.full_name = 'other/qi-agent', f => f.run.head_repository.id++, f => f.run.repository.id++,
    f => f.binding.head.repo.id++, f => f.binding.base.repo.id++, f => f.binding.base.sha = mergeSha, f => f.pull.head.sha = mergeSha,
    f => f.pull.base.ref = 'other', f => f.branch.object.sha = mergeSha, f => f.head.object.sha = mergeSha,
    f => f.mergeRef.object.sha = sha, f => f.merge.parents.reverse(), f => f.merge.parents.push({ sha }),
    f => f.binding.head.ref = 'wrong', f => f.run.head_sha = mergeSha, f => f.run.pull_requests.push(f.binding),
    f => f.run.pull_requests = [], f => f.listing.total_count++, f => f.run.run_attempt++, f => f.target.steps.push({}),
    f => { f.listing.total_count++; f.listing.workflow_runs.push({ ...f.run, id: runId + 1 }); },
    f => f.jobs.at(-3).conclusion = 'skipped', f => f.jobs.at(-2).conclusion = 'success', f => f.jobs.at(-1).conclusion = 'failure',
    f => f.jobs[2].conclusion = 'cancelled', f => f.annotations.pop()]) {
    const f = pullFixture(dir);
    mutate(f);
    await assert.rejects(retryCapacity(f.args, f), undefined, String(mutate));
    assert.deepEqual(f.posts, []);
  }
  const special = pullFixture(dir, 13);
  special.jobs.at(-2).conclusion = 'skipped';
  await assert.rejects(retryCapacity(special.args, special));
  assert.deepEqual(await readdir(dir), []);
});

test('a changed PR at recheck aborts, an unknown PR response cannot be replayed', async t => {
  for (const lost of [false, true]) {
    const f = pullFixture(await scratch(t));
    const request = async (method, url) => {
      const response = await f.request(method, url);
      if (!lost && url.endsWith('/pulls/80')) f.pull.head.sha = mergeSha;
      if (method === 'POST') throw Error('response lost');
      return response;
    };
    await assert.rejects(retryCapacity(f.args, { ...f, request }));
    f.pull.head.sha = sha;
    await assert.rejects(retryCapacity(f.args, f), { code: 'EEXIST' });
    assert.equal(f.posts.length, lost ? 1 : 0);
  }
});

async function scratch(t) {
  const folder = await mkdtemp(join(tmpdir(), 'qi-ci-operator-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  return folder;
}

test('explicit hosted capacity evidence allows only one full attempt, never a partial rerun', async t => {
  const f = fixture(await scratch(t));
  assert.equal((await retryCapacity({ sha, runId, jobId }, f)).status, 'ELIGIBLE');
  assert.deepEqual(f.posts, []);
  assert.deepEqual(await readdir(f.directory), []);
  const results = await Promise.allSettled([retryCapacity(input, f), retryCapacity(input, f)]);
  assert.deepEqual(results.map(r => r.value?.status ?? r.reason.code).sort(), ['EEXIST', 'REQUESTED']);
  assert.deepEqual(f.posts, [`${base}/actions/runs/${runId}/rerun`]);
  await assert.rejects(retryCapacity({ sha, runId, jobId }, f), /reservation/);
});

test('no write for forks, stale attempts, executed tests, missing or mixed failure evidence', async t => {
  const dir = await scratch(t);
  for (const mutate of [f => f.run.event = 'pull_request', f => f.run.head_repository.full_name = 'other/qi-agent',
    f => f.run.run_attempt = 2, f => f.run.status = 'in_progress', f => f.run.head_sha = 'b'.repeat(40),
    f => f.workflow.path = '.github/workflows/other.yml', f => f.head.object.sha = 'b'.repeat(40),
    f => f.listing.total_count++, f => { f.listing.total_count++; f.listing.workflow_runs.push({ ...f.run, id: runId + 1 }); },
    f => f.target.runner_id = 1, f => f.target.runner_name = 'runner', f => delete f.target.runner_id,
    f => f.target.labels = ['self-hosted'], f => delete f.target.steps, f => f.target.steps.push({ conclusion: 'failure' }),
    f => f.target.conclusion = 'timed_out', f => f.target.run_attempt = 2, f => f.target.check_run_url = 'https://invalid.example/',
    f => f.jobs.pop(), f => f.jobs[3] = f.jobs[2], f => f.jobs[2].conclusion = 'failure', f => f.jobs[2].conclusion = 'skipped',
    f => f.gate.steps[1].name = 'Unrelated error', f => f.check.app.slug = 'untrusted', f => f.check.check_suite.id++,
    f => f.check.output.annotations_count++, f => f.annotations.pop(), f => f.annotations[0].message = 'AssertionError',
    f => f.annotations[1].message = 'Timeout', f => f.annotations[0].annotation_level = 'notice']) {
    const f = fixture(dir);
    mutate(f);
    await assert.rejects(retryCapacity(input, f), undefined, String(mutate));
    assert.deepEqual(f.posts, []);
  }
  assert.deepEqual(await readdir(dir), []);
});

test('recheck races and lost POST responses cannot trigger another dispatch', async t => {
  for (const lost of [false, true]) {
    const f = fixture(await scratch(t));
    const request = async (method, url) => {
      const result = await f.request(method, url);
      if (!lost && url.endsWith(`/actions/runs/${runId}`)) f.run.run_attempt++;
      if (method === 'POST') throw Error('lost');
      return result;
    };
    await assert.rejects(retryCapacity(input, { ...f, request }), lost ? /Unknown outcome/ : /first push attempt/);
    const ledger = await readFile(join(f.directory, `${runId}.jsonl`), 'utf8');
    assert.match(ledger, lost ? /UNKNOWN/ : /RESERVED/);
    f.run.run_attempt = 1;
    await assert.rejects(retryCapacity(input, f), { code: 'EEXIST' });
    assert.equal(f.posts.length, lost ? 1 : 0);
  }
});
