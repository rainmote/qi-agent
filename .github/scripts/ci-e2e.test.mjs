import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const reporter = new URL('./web-e2e-report.mjs', import.meta.url).href;
const interaction = 'production Web trust, cancellation, recovery and composer E2E';
const review = 'offline browser → trusted workers → managed Git review → loopback GitHub ';

test('the actual Node reporter rejects incomplete, skipped, duplicate and failed offline E2E runs', t => {
  const dir = mkdtempSync(join(tmpdir(), 'qi-e2e-report-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'fixture.mjs');
  const run = (body, expected) => {
    writeFileSync(path, `import test from 'node:test';\n${body}`);
    const result = spawnSync(process.execPath, ['--test', `--test-reporter=${reporter}`, path],
      { encoding: 'utf8', timeout: 10000, env: { PATH: process.env.PATH } });
    assert.equal(result.status, expected, result.stdout + result.stderr);
    if (expected) assert.match(result.stdout, /Incomplete Web E2E/);
  };
  const original = `test('${interaction}', async t => { for (let i=0; i<21; i++) await t.test('case '+i, () => {}); });`;
  const reviews = ['original', 'ordered display', 'bilingual consent'].map(name => `test('${review}${name}', () => {});`);
  const complete = [original, ...reviews].join('\n');
  run(complete, 0);
  run('', 1);
  run(original, 1);
  run(complete.replace('i<21', 'i<20'), 1);
  run(complete + reviews[0], 1);
  run(complete.replace('t.test(', 't.test.skip('), 1);
  run(complete.replace(reviews[1], reviews[1].replace('test(', 'test.todo(')), 1);
  run(complete.replace(reviews[2], reviews[2].replace('{}', '{throw Error("fixture")}')), 1);
});
