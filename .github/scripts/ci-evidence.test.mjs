import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { suites } from '../../apps/web/tests/ui-cases.mjs';
import { checkUIEvidence } from './check-ui-evidence.mjs';

const digest = data => createHash('sha256').update(data).digest('hex');
async function hashes(prefix, names) {
  const result = {};
  for (const name of names) result[name] = digest(await readFile(new URL(`../../${prefix}${name}`, import.meta.url)));
  return result;
}

test('CI evidence binds runner, attempt, clean source, fingerprints and complete child receipts', async t => {
  const root = await mkdtemp(join(tmpdir(), 'qi-ci-receipts-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sha = 'a'.repeat(40), engine = 'webkit';
  const env = { GITHUB_RUN_ID: '9012', GITHUB_RUN_ATTEMPT: '2' };
  const identity = { sourceSha: sha, runId: env.GITHUB_RUN_ID, runAttempt: env.GITHUB_RUN_ATTEMPT, invocationId: randomUUID() };
  const check = () => checkUIEvidence(root, engine, sha, env);
  const marker = (id = '9012', attempt = '2') => writeFile(join(root, 'runner.txt'), `${sha} ${id} ${attempt} 2026-12-30T12:00:00Z\n`);
  await marker();
  await assert.rejects(check, /Missing or ambiguous/);
  const run = join(root, 'fixture'), site = join(run, 'site');
  await mkdir(site, { recursive: true });
  await writeFile(join(site, 'index.html'), 'fixture');
  const groups = [];
  assert.deepEqual(Object.keys(suites), ['composer', 'transcript']);
  for (const [suite, { specs }] of Object.entries(suites)) {
    const folder = join(run, engine, suite);
    await mkdir(folder, { recursive: true });
    const cases = specs.map(spec => ({ id: spec.id, status: 'PASS', screenshot: 'image',
      assertions: Object.fromEntries(spec.assertions.map(name => [name, true])) }));
    await writeFile(join(folder, 'image'), 'fixture');
    const bytes = JSON.stringify({ ...identity, suite, status: 'PASS', engine, cases, headless: true,
      browserVersion: 'fixture', interrupted: false, errors: [], cleanup: { browser: 'closed' } });
    await writeFile(join(folder, 'result.json'), bytes);
    const log = `${engine}-${suite}.log`;
    await writeFile(join(run, log), 'fixture');
    groups.push({ engine, suite, log, logSha256: digest('fixture'), resultSha256: digest(bytes),
      browserVersion: 'fixture', result: `${engine}/${suite}/result.json`,
      status: 'PASS', durationMs: 12, exit: { code: 0, signal: null }, cleanup: { browser: 'exited', suite: 'exited' },
      counts: { total: cases.length, passed: cases.length, failed: 0, notRun: 0 } });
  }
  // Preserve the original floor and require every current spec, including App additions.
  assert.ok(groups[0].counts.total >= 19 && groups[1].counts.total >= 30);
  const good = { ...identity, dirty: false, staticErrors: [],
    targetSource: { sha, dirty: false, edition: 'core-preview' }, profile: 'offline-api-fixture; no real model/LCU calls',
    controllers: await hashes('apps/web/tests/', ['headless-e2e.mjs', 'composer-browser.mjs', 'transcript-browser.mjs',
      'browser-fixture.mjs', 'ui-cases.mjs', 'ui-results.mjs', 'fixtures/transcript.mjs']),
    inputHashes: await hashes('', ['package-lock.json', 'agent.edn', 'vite.config.ts']), uiAssets: { 'index.html': digest('fixture') },
    build: 'CORE_PREVIEW_PRODUCTION', status: 'PASS', interrupted: false, cleanup: { server: 'closed' }, groups };
  const write = report => writeFile(join(run, 'result.json'), JSON.stringify(report));
  await write(good);
  await check();
  await marker('9012', '1');
  await assert.rejects(check, undefined, 'same commit from a previous runner attempt');
  await marker('8000');
  await assert.rejects(check);
  await marker();
  await assert.rejects(checkUIEvidence(root, engine, sha, {}));
  for (const mutate of [r => r.sourceSha = 'b'.repeat(40), r => r.dirty = true, r => r.interrupted = true, r => r.status = 'RUNNING',
    r => r.groups.pop(), r => r.groups[1] = r.groups[0], r => r.groups[0].engine = 'chromium', r => r.runId = '8000',
    r => r.runAttempt = '1', r => delete r.runAttempt, r => r.staticErrors.push('error'), r => r.cleanup.errors = ['error'],
    r => r.failureKind = 'process', r => r.groups[0].timedOut = true, r => r.groups[0].exit.code = 2,
    r => r.groups[0].cleanup.browserForced = true, r => r.groups[1].logSha256 = digest('tampered'),
    r => delete r.controllers, r => delete r.profile, r => delete r.inputHashes['package-lock.json'], r => delete r.uiAssets,
    r => r.controllers['ui-cases.mjs'] = digest('old'), r => r.inputHashes['agent.edn'] = digest('old'),
    r => r.uiAssets['index.html'] = digest('old'), r => r.targetSource.sha = 'b'.repeat(40)]) {
    const report = structuredClone(good);
    mutate(report);
    await write(report);
    await assert.rejects(check, undefined, String(mutate));
  }
  await write(good);
  const child = join(run, engine, 'transcript/result.json');
  const receipt = JSON.parse(await readFile(child));
  // Same SHA, GitHub run, attempt and passing scenarios, but a different invocation.
  const previous = { ...receipt, invocationId: randomUUID() };
  await writeFile(child, JSON.stringify(previous));
  await assert.rejects(check, /receipt digest/);
  await writeFile(child, JSON.stringify(receipt) + '\n');
  await assert.rejects(check, /receipt digest/);
  for (const patch of [previous, { invocationId: undefined }, { runId: '8000' }, { runAttempt: '1' },
    { sourceSha: 'b'.repeat(40) }, { suite: 'composer' }]) {
    const bytes = JSON.stringify({ ...receipt, ...patch });
    await writeFile(child, bytes);
    groups[1].resultSha256 = digest(bytes);
    await write(good);
    await assert.rejects(check, /receipt identity/);
  }
  receipt.cases[0].cleanupError = 'page close failed';
  const failed = JSON.stringify(receipt);
  await writeFile(child, failed);
  groups[1].resultSha256 = digest(failed);
  await write(good);
  await assert.rejects(check, /cleanupError/);
  await rm(child);
  await assert.rejects(check, { code: 'ENOENT' });
});
