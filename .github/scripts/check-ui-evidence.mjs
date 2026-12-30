// This check runs even when the controller exits early. A log or a partial
// checkpoint can be uploaded for diagnosis but cannot satisfy the browser job.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { suites } from '../../apps/web/tests/ui-cases.mjs';
import { validateUIResult } from '../../apps/web/tests/ui-results.mjs';

const read = async file => JSON.parse(await readFile(file, 'utf8'));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const digest = async file => sha256(await readFile(file));
const checkout = resolve(import.meta.dirname, '../..');
async function fingerprints(root, files) {
  const result = {};
  for (const file of files) result[file] = await digest(resolve(root, file));
  return result;
}

// Enumerate the actual CI build, never use receipt-provided paths to read files.
async function assets(root, prefix = '') {
  assert((await lstat(root)).isDirectory());
  const result = {};
  for (const item of await readdir(root, { withFileTypes: true })) {
    const key = prefix + item.name, file = resolve(root, item.name);
    if (item.isDirectory()) Object.assign(result, await assets(file, key + '/'));
    else { assert(item.isFile()); result[key] = await digest(file); }
  }
  return result;
}

function rejectFailures(row) {
  for (const key of ['failureKind', 'error', 'logError', 'cleanupError', 'traceError', 'screenshotError']) {
    assert.equal(row[key], undefined, `Unexpected ${key} on successful evidence`);
  }
  for (const flag of ['timedOut', 'interrupted', 'forcedKill']) assert([false, undefined].includes(row[flag]), flag);
  assert.deepEqual(row.cleanup?.errors ?? [], []);
  assert(!row.cleanup?.browserForced);
}

export async function checkUIEvidence(root, engine, sha, env = process.env) {
  assert(['chromium', 'webkit'].includes(engine));
  assert.match(sha, /^[a-f0-9]{40}$/);
  const runs = (await readdir(root, { withFileTypes: true })).filter(entry => entry.isDirectory());
  assert.equal(runs.length, 1, 'Missing or ambiguous UI evidence directory');
  const { GITHUB_RUN_ID: runId, GITHUB_RUN_ATTEMPT: attempt } = env;
  assert.match(runId, /^[1-9]\d*$/);
  assert.match(attempt, /^[1-9]\d*$/);
  const marker = (await readFile(resolve(root, 'runner.txt'), 'utf8')).trim().split(' ');
  assert.equal(marker.length, 4);
  assert.deepEqual(marker.slice(0, 3), [sha, runId, attempt], 'Wrong runner or attempt');
  assert.match(marker[3], /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  const output = resolve(root, runs[0].name);
  const report = await read(resolve(output, 'result.json'));
  assert.equal(report.sourceSha, sha, 'Wrong UI source');
  assert.equal(report.runId, runId, 'Wrong UI run');
  assert.equal(report.runAttempt, attempt, 'Wrong UI attempt');
  assert.match(report.invocationId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, 'Missing UI invocation ID');
  assert.equal(report.dirty, false, 'Dirty UI source');
  assert.equal(report.build, 'CORE_PREVIEW_PRODUCTION');
  assert.deepEqual(report.targetSource, { sha, dirty: false, edition: 'core-preview' });
  assert.equal(report.status, 'PASS', `UI ${report.failureKind ?? 'incomplete'}`);
  rejectFailures(report);
  assert.equal(report.interrupted, false);
  assert.equal(report.cleanup.server, 'closed');
  assert.deepEqual(report.staticErrors, []);
  assert.equal(report.profile, 'offline-api-fixture; no real model/LCU calls');
  assert.deepEqual(report.inputHashes, await fingerprints(checkout, ['package-lock.json', 'agent.edn', 'vite.config.ts']));
  assert.deepEqual(report.controllers, await fingerprints(resolve(checkout, 'apps/web/tests'), ['headless-e2e.mjs',
    'composer-browser.mjs', 'transcript-browser.mjs', 'browser-fixture.mjs', 'ui-cases.mjs', 'ui-results.mjs', 'fixtures/transcript.mjs']));
  assert.ok(report.uiAssets?.['index.html']);
  assert.deepEqual(report.uiAssets, await assets(resolve(output, 'site')));
  assert.equal(report.groups.length, Object.keys(suites).length);
  for (const suite of Object.keys(suites)) {
    const group = report.groups.find(row => row.engine === engine && row.suite === suite);
    assert.equal(group?.status, 'PASS', `Missing ${engine}/${suite} success`);
    rejectFailures(group);
    assert.deepEqual(group.exit, { code: 0, signal: null });
    assert.equal(group.cleanup.browser, 'exited');
    assert.equal(group.cleanup.suite, 'exited');
    assert(Number.isFinite(group.durationMs) && group.durationMs >= 0);
    assert.equal(group.log, `${engine}-${suite}.log`);
    assert.equal(group.logSha256, await digest(resolve(output, group.log)));
    assert.equal(group.result, `${engine}/${suite}/result.json`);
    const folder = resolve(output, engine, suite);
    // Hash and validate a single read so replacing the file between reads cannot
    // pair the digest from one invocation with the results from another.
    const bytes = await readFile(resolve(folder, 'result.json'));
    assert.equal(group.resultSha256, sha256(bytes), 'Wrong child receipt digest');
    const receipt = JSON.parse(bytes.toString('utf8'));
    for (const key of ['sourceSha', 'invocationId', 'runId', 'runAttempt']) {
      assert.equal(receipt[key], report[key], `Wrong child receipt identity: ${key}`);
    }
    assert.equal(receipt.suite, suite, 'Wrong child receipt identity: suite');
    rejectFailures(receipt);
    assert.equal(group.browserVersion, receipt.browserVersion);
    const counts = await validateUIResult(receipt, { engine, suite, folder });
    receipt.cases.forEach(rejectFailures);
    assert.deepEqual(group.counts, counts);
    console.log(`${engine}/${suite} passed ${counts.passed} in ${group.durationMs} ms`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await checkUIEvidence(process.argv[2], process.argv[3], process.env.GITHUB_SHA); }
  catch (error) {
    console.error(error.code === 'ENOENT' ? 'Missing UI evidence' : 'Invalid or failed UI evidence', error.message);
    process.exitCode = 1;
  }
}
