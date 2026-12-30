import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const reporter = new URL('./web-e2e-report.mjs', import.meta.url).href;
const source = readFileSync(new URL('../../apps/web/tests/interaction-e2e.test.ts', import.meta.url), 'utf8');
const titles = [...source.matchAll(/await scenario\("([^"]+)"/g)].map(match => match[1]);
const parent = 'production Web trust, cancellation, recovery and composer E2E';
const review = 'offline browser → trusted workers → managed Git review → loopback GitHub ';
const twins = 'two tabs keep simultaneous same-ID sends, streams and equal command IDs isolated';

// Drive the actual Node reporter. Keep the file paths and names realistic, but
// require no browser or Host source for an offline test of the CI-only branch.
test('production reporter binds each required case to one file and parent', async t => {
  assert.equal(titles.length, 21);
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'qi-e2e-report-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'apps/web/tests');
  mkdirSync(dir, { recursive: true });
  const child = (name, body = '') => `await t.test(${JSON.stringify(name)}, t => {${body}});`;
  const run = ({ children = titles.map(name => child(name)), original = '', twin = '', omitTwins, wrongFile, duplicate, empty } = {}) => {
    const files = {
      interaction: `test('${parent}', async t => {${children.join('\n')}});`,
      review: ['original', 'ordered display', 'bilingual consent'].map((name, i) =>
        `test('${review}${name}', async t => {${i === 0 ? original : ''}});`).join('\n'),
      'workspace-twins': omitTwins ? '' : `test('${twins}', t => {${twin}});`,
    };
    if (duplicate) files.review += `test('${review}original', () => {});`;
    if (wrongFile) [files.review, files['workspace-twins']] = [files['workspace-twins'], files.review];
    const paths = Object.entries(files).map(([name, body]) => {
      const path = join(dir, name + '-e2e.test.ts');
      writeFileSync(path, `const test = require('node:test');\n${empty ? '' : body}`);
      return path;
    });
    return spawnSync(process.execPath, ['--test', '--test-concurrency=1', `--test-reporter=${reporter}`, ...paths],
      { cwd: root, encoding: 'utf8', timeout: 15000, env: { PATH: process.env.PATH } });
  };
  const subset = titles.slice(1).map(name => child(name));
  for (const [name, options] of Object.entries({
    complete: {}, empty: { empty: true }, omitted: { children: subset }, substitute: { children: [...subset, child('UNRELATED')] },
    wrongParent: { children: subset, original: child(titles[0]) }, wrongFile: { wrongFile: true }, duplicate: { duplicate: true },
    emptySkip: { original: 't.skip("")' }, emptyTodo: { original: 't.todo("")' }, skippedChild: { children: [...subset, child(titles[0], 't.skip("")')] },
    missingTwins: { omitTwins: true }, todoTwins: { twin: 't.todo("")' }, failed: { original: 'throw Error("fixture")' },
  })) await t.test(name, () => {
    const result = run(options);
    assert.equal(result.status, name === 'complete' ? 0 : 1, result.stdout + result.stderr);
    if (name !== 'complete') assert.match(result.stdout, /Incomplete Web E2E/);
  });
});
