import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { suites } from '../../apps/web/tests/ui-cases.mjs';
import { checkUIEvidence } from './check-ui-evidence.mjs';

test('a runner marker, stale or partial success and missing child receipts cannot pass the browser job', async t => {
  const root = await mkdtemp(join(tmpdir(), 'qi-ci-receipts-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sha = 'a'.repeat(40), engine = 'webkit';
  const check = () => checkUIEvidence(root, engine, sha);
  await writeFile(join(root, 'runner.txt'), sha);
  await assert.rejects(check, /Missing or ambiguous/);
  const run = join(root, 'fixture');
  const groups = [];
  assert.deepEqual(Object.keys(suites), ['composer', 'transcript']);
  for (const [suite, { specs }] of Object.entries(suites)) {
    const folder = join(run, engine, suite);
    await mkdir(folder, { recursive: true });
    const cases = specs.map(spec => ({ id: spec.id, status: 'PASS', screenshot: 'image',
      assertions: Object.fromEntries(spec.assertions.map(name => [name, true])) }));
    await writeFile(join(folder, 'image'), 'fixture');
    await writeFile(join(folder, 'result.json'), JSON.stringify({ status: 'PASS', engine, cases, headless: true,
      browserVersion: 'fixture', interrupted: false, errors: [], cleanup: { browser: 'closed' } }));
    groups.push({ engine, suite, status: 'PASS', durationMs: 12, exit: { code: 0, signal: null },
      cleanup: { browser: 'exited', suite: 'exited' }, counts: { total: cases.length, passed: cases.length, failed: 0, notRun: 0 } });
  }
  assert.deepEqual(groups.map(group => group.counts.total), [19, 30]);
  const write = patch => writeFile(join(run, 'result.json'), JSON.stringify({ sourceSha: sha, dirty: false,
    build: 'CORE_PREVIEW_PRODUCTION', status: 'PASS', interrupted: false, cleanup: { server: 'closed' }, groups, ...patch }));
  for (const patch of [{ sourceSha: 'b'.repeat(40) }, { dirty: true }, { interrupted: true }, { status: 'RUNNING' },
    { groups: [groups[0]] }, { groups: [groups[0], groups[0]] }, { groups: [{ ...groups[0], engine: 'chromium' }, groups[1]] }]) {
    await write(patch);
    await assert.rejects(check);
  }
  await write({});
  await check();
  await rm(join(run, engine, 'transcript/result.json'));
  await assert.rejects(check, { code: 'ENOENT' });
});
