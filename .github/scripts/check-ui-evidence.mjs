// This check runs even when the controller exits early. A log or a partial
// checkpoint can be uploaded for diagnosis but cannot satisfy the browser job.
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { suites } from '../../apps/web/tests/ui-cases.mjs';
import { validateUIResult } from '../../apps/web/tests/ui-results.mjs';

const read = async file => JSON.parse(await readFile(file, 'utf8'));
export async function checkUIEvidence(root, engine, sha) {
  assert(['chromium', 'webkit'].includes(engine));
  assert.match(sha, /^[a-f0-9]{40}$/);
  const runs = (await readdir(root, { withFileTypes: true })).filter(entry => entry.isDirectory());
  assert.equal(runs.length, 1, 'Missing or ambiguous UI evidence directory');
  const output = resolve(root, runs[0].name);
  const report = await read(resolve(output, 'result.json'));
  assert.equal(report.sourceSha, sha, 'Wrong UI source');
  assert.equal(report.dirty, false, 'Dirty UI source');
  assert.equal(report.build, 'CORE_PREVIEW_PRODUCTION');
  assert.equal(report.status, 'PASS', `UI ${report.failureKind ?? 'incomplete'}`);
  assert.equal(report.interrupted, false);
  assert.equal(report.cleanup.server, 'closed');
  assert.equal(report.groups.length, Object.keys(suites).length);
  for (const suite of Object.keys(suites)) {
    const group = report.groups.find(row => row.engine === engine && row.suite === suite);
    assert.equal(group?.status, 'PASS', `Missing ${engine}/${suite} success`);
    assert.deepEqual(group.exit, { code: 0, signal: null });
    assert.equal(group.cleanup.browser, 'exited');
    assert.equal(group.cleanup.suite, 'exited');
    const folder = resolve(output, engine, suite);
    const receipt = await read(resolve(folder, 'result.json'));
    const counts = await validateUIResult(receipt, { engine, suite, folder });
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
