import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

// Exercise the real controller in isolation. No browser, network, or project files
// are needed by the child fixture. The production scenario oracle is unchanged.
test('headless controller checkpoints phases and distinguishes failed and absent evidence', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'qi-ci-headless-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (file, data = '') => writeFileSync(join(root, file), data);
  mkdirSync(join(root, 'fixtures'));
  mkdirSync(join(root, 'site'));
  for (const file of ['site/index.html', 'agent.edn', 'package-lock.json', 'vite.config.ts', 'transcript-browser.mjs',
    'browser-fixture.mjs', 'fixtures/transcript.mjs']) put(file);
  for (const file of ['headless-e2e.mjs', 'ui-cases.mjs', 'ui-results.mjs']) {
    copyFileSync(new URL(`../../apps/web/tests/${file}`, import.meta.url), join(root, file));
  }
  put('observe.mjs', `import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import { Server } from 'node:http';
    const rename = fs.rename, close = Server.prototype.close;
    fs.rename = async (from, to) => {
      const snapshot = JSON.parse(await fs.readFile(from));
      const phase = snapshot.phases.at(-1);
      if (process.env.MODE === 'final-interrupt' && snapshot.status === 'PASS') {
        const delivered = new Promise((done, reject) => {
          const timer = setTimeout(() => reject(Error('SIGTERM not delivered')), 2000);
          process.once('SIGTERM', () => { clearTimeout(timer); done(); });
        });
        process.kill(process.pid, 'SIGTERM');
        await delivered;
        console.log('SIGTERM delivered before final rename');
      }
      if (!phase.finishedAt && (phase.name.endsWith('/cleanup') || phase.name === 'close')) {
        await fs.appendFile('phases', phase.name + '\\n');
        if (process.env.MODE === 'save-failure') throw Error('checkpoint failure');
      }
      return rename(from, to);
    };
    Server.prototype.close = function(...args) {
      this.once('close', () => console.log('fixture server closed'));
      return close.apply(this, args);
    };
    syncBuiltinESMExports();`);
  put('playwright.mjs', `export const webkit = { async launchServer() {
    if (process.env.MODE === 'launch') throw new Error('fixture launch failure');
    return { process: () => ({ pid: process.pid, exitCode: 0 }), wsEndpoint: () => 'local',
      close: async () => { console.log('fixture browser closed'); }, kill: async () => {} };
  }};`);
  put('composer-browser.mjs', `import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
    import { join } from 'node:path';
    import { suites } from './ui-cases.mjs';
    const { MODE, QI_AGENT_BROWSER_ARTIFACTS: dir } = process.env;
    mkdirSync(dir, {recursive: true});
    console.log('fixture started');
    const checkpoint = JSON.parse(readFileSync(join(dir, '../../result.json')));
    writeFileSync('checkpoint.json', JSON.stringify(checkpoint));
    if (MODE === 'interrupt') {
      process.kill(process.ppid, 'SIGTERM');
      await new Promise(done => setTimeout(done, 10000));
    }
    if (MODE === 'timeout') await new Promise(done => setTimeout(done, 10000));
    if (MODE === 'missing') process.exit(0);
    if (MODE === 'unexpected-exit') process.exit(2);
    if (MODE === 'malformed') { writeFileSync(join(dir, 'result.json'), '{'); process.exit(0); }
    const cases = suites.composer.specs.map(spec => ({ id: spec.id, status: 'PASS', screenshot: 'one.png',
      assertions: Object.fromEntries(spec.assertions.map(name => [name, true])) }));
    if (MODE === 'assertion') { cases[0].status = 'FAIL'; cases[0].assertions[suites.composer.specs[0].assertions[0]] = false; process.exitCode = 1; }
    if (MODE === 'child-timeout') { cases[0].status = 'FAIL'; cases[0].error = 'TimeoutError: timed out'; process.exitCode = 1; }
    if (MODE === 'process') process.exitCode = 2;
    if (MODE === 'incomplete') cases.pop();
    writeFileSync(join(dir, 'one.png'), 'fixture');
    const receipt = { engine:'webkit', suite:'composer', headless:true, browserVersion:'fixture',
      sourceSha: process.env.QI_AGENT_UI_SOURCE_SHA, invocationId: process.env.QI_AGENT_UI_INVOCATION_ID,
      runId: process.env.GITHUB_RUN_ID, runAttempt: process.env.GITHUB_RUN_ATTEMPT,
      status: MODE === 'assertion' ? 'FAIL' : 'PASS', errors:[], interrupted:false, cleanup:{browser:'closed'}, cases };
    if (MODE === 'stale-child') receipt.invocationId = 'previous';
    if (MODE === 'suite-close') receipt.cleanup.browser = 'Error: failed to close';
    if (MODE === 'page-close') Object.assign(cases[0], { status: 'FAIL', cleanupError: 'Page close failed' });
    if (MODE === 'child-interrupt') receipt.interrupted = true;
    if (MODE === 'connect-timeout') {
      receipt.error = 'TimeoutError: browserType.connect: Timeout 30000ms exceeded';
      receipt.cleanup.browser = 'not-started';
    }
    if (MODE === 'browser-page-error') receipt.errors.push('page error');
    if (['suite-close', 'page-close', 'child-interrupt', 'connect-timeout', 'browser-page-error'].includes(MODE)) {
      receipt.status = 'FAIL'; process.exitCode = 1;
    }
    writeFileSync(join(dir, 'result.json'), JSON.stringify(receipt));`);
  const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1', GITHUB_RUN_ID: '7341', GITHUB_RUN_ATTEMPT: '2',
    QI_AGENT_PLAYWRIGHT_MODULE: join(root, 'playwright.mjs') };
  const git = (...args) => execFileSync('git', args, { cwd: root, env });
  git('init', '-q'); git('add', '.');
  git('-c', 'user.name=fixture', '-c', 'user.email=test@invalid.local', 'commit', '-qm', 'fixture');
  for (const [mode, kind] of Object.entries({ 'stale-child': 'invalid_receipt', ok: undefined, 'final-interrupt': 'interrupted',
    launch: 'infrastructure', missing: 'missing_receipt',
    malformed: 'invalid_receipt', incomplete: 'invalid_receipt', assertion: 'assertion', timeout: 'timeout',
    'child-timeout': 'timeout', process: 'process', interrupt: 'interrupted', 'suite-close': 'cleanup', 'page-close': 'cleanup',
    'child-interrupt': 'interrupted', 'connect-timeout': 'timeout', 'browser-page-error': 'browser',
    'unexpected-exit': 'missing_receipt', 'save-failure': 'infrastructure' })) {
    const artifacts = join(root, mode);
    put('phases');
    const child = spawnSync(process.execPath, ['--import', './observe.mjs', 'headless-e2e.mjs', '--source-root', root, '--ui-root', join(root, 'site'),
      '--browser', 'webkit', '--suite', 'composer', '--artifacts', artifacts, '--timeout-ms', '1000'],
    { cwd: root, env: { ...env, MODE: mode }, encoding: 'utf8', timeout: 10000 });
    assert.equal(child.status, kind ? 1 : 0, `${mode} ${child.stderr} ${child.stdout}`);
    const folder = join(artifacts, readdirSync(artifacts)[0]);
    const report = JSON.parse(readFileSync(join(folder, 'result.json')));
    const [group] = report.groups;
    assert.equal(report.status, kind ? 'FAIL' : 'PASS');
    if (mode === 'final-interrupt') {
      assert.match(child.stdout, /SIGTERM delivered before final rename/);
      assert.equal(group.status, 'PASS', 'the suite completed before the signal');
      assert.equal(report.interrupted, true);
      assert.equal(JSON.parse(child.stdout.trim().split('\n').at(-1)).status, 'FAIL');
    } else assert.equal(group.failureKind, kind, mode);
    assert.equal(report.failureKind, kind, mode);
    assert.ok(report.phases?.length, 'expected phase timings in the aggregate receipt');
    assert.ok(report.phases.every(phase => phase.durationMs >= 0 && phase.finishedAt));
    assert.ok(group.durationMs >= 0);
    if (mode !== 'launch') {
      const checkpoint = JSON.parse(readFileSync(join(root, 'checkpoint.json')));
      assert.equal(checkpoint.groups[0].status, 'RUNNING');
      assert.equal(checkpoint.phases.at(-1).name, 'webkit/composer/run');
      assert.match(readFileSync(join(folder, group.log), 'utf8'), /fixture started/);
    }
    if (mode === 'ok') {
      const bytes = readFileSync(join(folder, group.result));
      assert.equal(group.resultSha256, createHash('sha256').update(bytes).digest('hex'));
      const result = JSON.parse(bytes);
      assert.ok(report.invocationId);
      for (const field of ['sourceSha', 'invocationId', 'runId', 'runAttempt']) assert.equal(result[field], report[field]);
    }
    if (mode === 'timeout') assert.equal(group.timedOut, true);
    if (mode === 'save-failure' || mode === 'ok') {
      assert.equal(readFileSync(join(root, 'phases'), 'utf8'), 'webkit/composer/cleanup\nclose\n');
      assert.match(child.stdout, /fixture browser closed/);
      assert.match(child.stdout, /fixture server closed/);
    }
  }
});
