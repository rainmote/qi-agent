// Operator-only, from a reviewed checkout. No Actions trigger, PR inputs, code
// imports from the target, log parsing, polling, or automatic HTTP retries.
import assert from 'node:assert/strict';
import { lstat, mkdir, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const repo = 'rainmote/qi-agent';
const base = `https://api.github.com/repos/${repo}`;
const workflowPath = '.github/workflows/ci.yml';
const macTest = 'Test (macos-15)', webkit = 'Headless UI (macos-15, webkit)';
const macDependency = 'Dependency actions (macos-15, no publish)';
const targets = [macTest, webkit, 'MSRV 1.89 (macos-15)', macDependency];
const skipped = ['Artifact transport producer (no publish)', 'Artifact transport consumer v4 (no publish)',
  'Artifact transport consumer v8 (no publish)'];
const expected = [...targets, ...skipped, 'UI Gate', 'Test (ubuntu-24.04)', 'Headless UI (ubuntu-24.04, chromium)',
  'MSRV 1.89 (ubuntu-24.04)', 'Dependency audit', ...['ubuntu-24.04', 'ubuntu-24.04-arm', 'macos-15-intel']
    .map(os => `Dependency actions (${os}, no publish)`)];
const unassigned = 'The job was not acquired by Runner of type hosted even after multiple attempts';
const capacity = 'Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times.';
const positiveId = id => Number.isSafeInteger(id) && id > 0;

async function inspect(get, { runId, jobId, sha }) {
  const workflow = await get('/actions/workflows/ci.yml');
  assert(positiveId(workflow.id) && workflow.path === workflowPath && workflow.state === 'active', 'Inactive or wrong workflow');
  const runs = await get(`/actions/workflows/${workflow.id}/runs?head_sha=${sha}&branch=main&per_page=100`);
  assert(runs.total_count === runs.workflow_runs.length && runs.total_count <= 100, 'Incomplete runs');
  const ids = runs.workflow_runs.map(run => run.id);
  assert(ids.every(positiveId) && new Set(ids).size === ids.length, 'Invalid or duplicated runs');
  assert.equal(Math.max(...ids), runId, 'Superseded or missing run');
  const run = runs.workflow_runs.find(item => item.id === runId);
  assert(run.workflow_id === workflow.id && run.path === workflowPath && run.repository?.full_name === repo &&
    run.head_repository?.full_name === repo && run.head_branch === 'main' && run.event === 'push' && run.head_sha === sha &&
    run.run_attempt === 1 && run.status === 'completed' && run.conclusion === 'failure' && positiveId(run.check_suite_id),
  'Expected a failed first push attempt on the exact repository and main SHA');
  const { jobs, total_count } = await get(`/actions/runs/${runId}/attempts/1/jobs?per_page=100`);
  assert.equal(total_count, expected.length);
  assert.deepEqual(jobs.map(job => job.name).sort(), [...expected].sort(), 'Incomplete or unexpected job matrix');
  assert.equal(new Set(jobs.map(job => job.id)).size, expected.length);
  assert(jobs.every(job => positiveId(job.id) && job.run_id === runId && job.run_attempt === 1 &&
    job.head_sha === sha && job.status === 'completed'), 'Job identity or completion mismatch');
  const target = jobs.find(job => job.id === jobId);
  assert(targets.includes(target?.name) && ['cancelled', 'failure'].includes(target.conclusion), 'Unexpected target');
  assert.deepEqual(target.labels, ['macos-15']);
  assert(target.runner_id === 0 && ['', null].includes(target.runner_name), 'Runner acquired or unknown');
  assert.deepEqual(target.steps, [], 'Target already started or steps unavailable');
  for (const job of jobs) {
    if (job === target) continue;
    if (job.name === 'UI Gate' && [macTest, webkit].includes(target.name)) {
      assert.equal(job.conclusion, 'failure');
      assert.deepEqual(job.steps.filter(step => step.conclusion !== 'success').map(step => [step.name, step.conclusion]),
        [['Require all UI and integration checks to succeed', 'failure']], 'Unexpected UI Gate failure');
    } else assert.equal(job.conclusion, skipped.includes(job.name) ? 'skipped' : 'success', `Unexpected result for ${job.name}`);
  }
  const check = `/check-runs/${jobId}`;
  assert.equal(target.check_run_url, base + check);
  const record = await get(check);
  assert(record.id === jobId && record.app?.slug === 'github-actions' && record.check_suite?.id === run.check_suite_id &&
    record.head_sha === sha && record.name === target.name && record.status === 'completed' &&
    record.conclusion === target.conclusion && record.output?.annotations_count === 2, 'Check-run identity or evidence mismatch');
  const annotations = await get(check + '/annotations?per_page=100');
  assert(annotations.length === 2 && annotations.some(a => a.annotation_level === 'failure' && a.message === unassigned) &&
    annotations.some(a => a.annotation_level === 'notice' && a.message === capacity), 'No explicit hosted macOS capacity failure');
  assert.equal((await get('/git/ref/heads/main')).object.sha, sha, 'main moved');
  const current = await get(`/actions/runs/${runId}`);
  for (const key of ['id', 'workflow_id', 'path', 'head_sha', 'head_branch', 'event', 'check_suite_id', 'run_attempt', 'status', 'conclusion']) {
    assert.equal(current[key], run[key], `Run changed during verification (${key})`);
  }
  return { repo, sha, runId, jobId, job: target.name, workflowId: workflow.id, checkSuiteId: run.check_suite_id, attempt: 1 };
}

export async function retryCapacity({ runId, jobId, sha, apply = false }, { request, directory }) {
  assert(positiveId(runId) && positiveId(jobId) && typeof sha === 'string' && /^[a-f0-9]{40}$/.test(sha), 'Exact run, job and SHA required');
  const get = path => request('GET', base + path);
  const evidence = await inspect(get, { runId, jobId, sha });
  const path = join(directory, `${runId}.jsonl`);
  if (!apply) {
    const existing = await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
    assert(!existing, 'Existing reservation. Reconcile before any further action.');
    return { status: 'ELIGIBLE', ...evidence };
  }
  // A second invocation (even after a lost response or crash) must reconcile
  // the first one, never submit another POST from the same operator directory.
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = await open(path, 'wx', 0o600);
  async function record(status) {
    const entry = { status, ...evidence, at: new Date().toISOString() };
    await file.appendFile(JSON.stringify(entry) + '\n');
    await file.sync();
    return entry;
  }
  try {
    await record('RESERVED');
    assert.deepEqual(await inspect(get, { runId, jobId, sha }), evidence, 'Evidence changed');
    await record('DISPATCHING');
    try {
      // Rebuild one complete attempt. Partial reruns cannot satisfy the release gate.
      await request('POST', `${base}/actions/runs/${runId}/rerun`);
    } catch (error) {
      await record('UNKNOWN');
      throw new Error('Unknown outcome. Reconcile the run before any further action.', { cause: error });
    }
    return await record('REQUESTED');
  } finally { await file.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  assert(!process.env.GITHUB_ACTIONS && !process.env.CI, 'Use a trusted operator host outside CI');
  const { values } = parseArgs({ options: { run: { type: 'string' }, job: { type: 'string' },
    sha: { type: 'string' }, apply: { type: 'boolean' } } });
  assert(/^\d+$/.test(values.run) && /^\d+$/.test(values.job), 'Decimal run and job IDs required');
  const token = process.env.GH_TOKEN;
  assert(token, 'Existing operator GH_TOKEN required');
  const request = async (method, url) => {
    const response = await fetch(url, { method, redirect: 'error', signal: AbortSignal.timeout(20000),
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' } });
    assert.equal(response.status, method === 'GET' ? 200 : 201, 'Unexpected GitHub response');
    if (method === 'GET') return response.json();
  };
  console.log(JSON.stringify(await retryCapacity({ runId: Number(values.run), jobId: Number(values.job), sha: values.sha,
    apply: values.apply }, { request, directory: join(homedir(), '.local/state/qi-agent/ci-capacity') })));
}
