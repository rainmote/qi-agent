// One command builds Core Preview and runs the composer and transcript oracles in two
// headless engines. Existing full Host E2E remains a separate, real backend test.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { appendFileSync } from 'node:fs';
import { readFile, writeFile, mkdir, readdir, realpath, lstat, rename } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { platform, release, arch } from 'node:os';
import { suites } from './ui-cases.mjs';
import { validateUIResult } from './ui-results.mjs';

const { values } = parseArgs({ options: {
  suite: { type: 'string', default: 'all' },
  browser: { type: 'string', default: 'all' }, 'source-root': { type: 'string' },
  'ui-root': { type: 'string' }, artifacts: { type: 'string' },
  'timeout-ms': { type: 'string', default: '180000' },
} });
assert(['all', 'chromium', 'webkit'].includes(values.browser), 'browser must be all, chromium or webkit');
assert(['all', ...Object.keys(suites)].includes(values.suite), 'suite must be all, composer or transcript');
const selectedSuites = values.suite === 'all' ? Object.keys(suites) : [values.suite];
const timeout = Number(values['timeout-ms']);
assert(Number.isInteger(timeout) && timeout >= 1000 && timeout <= 180000, 'timeout-ms must be 1000..180000');
const source = await realpath(resolve(values['source-root'] || resolve(import.meta.dirname, '../../..')));
const invocationId = randomUUID();
const output = resolve(values.artifacts || resolve(source, 'out/web-headless'), new Date().toISOString().replaceAll(':', '-') + '-' + invocationId);
await mkdir(output, { recursive: true });
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const engines = values.browser === 'all' ? ['chromium', 'webkit'] : [values.browser];
const report = { status: 'RUNNING', startedAt: new Date().toISOString(), source,
  invocationId, runId: process.env.GITHUB_RUN_ID ?? null, runAttempt: process.env.GITHUB_RUN_ATTEMPT ?? null,
  platform: { os: platform(), release: release(), arch: arch(), node: process.version },
  profile: 'offline-api-fixture; no real model/LCU calls', output,
  phases: [], groups: engines.flatMap(engine => selectedSuites.map(suite => ({ engine, suite, status: 'NOT_RUN' }))), staticErrors: [], cleanup: {} };
async function save() {
  // A hard stop during a write must leave the previous complete checkpoint readable.
  const temporary = resolve(output, 'result.json.tmp');
  await writeFile(temporary, JSON.stringify(report, null, 2) + '\n');
  await rename(temporary, resolve(output, 'result.json'));
}
let phaseStart;
function finishPhase() {
  const phase = report.phases.at(-1);
  if (!phase || phase.finishedAt) return;
  phase.durationMs = Math.round(performance.now() - phaseStart);
  phase.finishedAt = new Date().toISOString();
  console.log(`[UI] ${phase.name} ${phase.durationMs} ms`);
}
function startPhase(name) {
  finishPhase();
  phaseStart = performance.now();
  report.phases.push({ name, startedAt: new Date().toISOString() });
  console.log(`[UI] starting ${name}`);
}
async function beginPhase(name) {
  startPhase(name);
  await save();
}
// Record cleanup before releasing resources. A broken evidence directory must
// fail the run without preventing either browser shutdown or server shutdown.
async function beginCleanup(name) {
  try { await beginPhase(name); return true; }
  catch (error) { (report.cleanup.errors ??= []).push(String(error)); return false; }
}
console.log(`Headless UI evidence: ${output}`);
let server, interrupted = false, currentChild, currentBrowser;

function stopChild(signal = 'SIGTERM') {
  if (!currentChild?.pid) return;
  // The suite group can outlive its leader. The separately detached browser is
  // owned by this parent via BrowserServer, never inferred from the suite PID.
  try { process.kill(process.platform === 'win32' ? currentChild.pid : -currentChild.pid, signal); }
  catch (error) { if (error.code !== 'ESRCH') (report.cleanup.errors ||= []).push(String(error)); }
}
const interrupt = () => {
  process.exitCode = 1;
  interrupted = true; stopChild();
  void currentBrowser?.kill().catch(error => (report.cleanup.errors ||= []).push(String(error)));
};
process.on('SIGINT', interrupt);
process.on('SIGTERM', interrupt);

async function inventory(root, relative = '') {
  const result = {};
  for (const item of await readdir(resolve(root, relative), { withFileTypes: true })) {
    const name = relative ? relative + '/' + item.name : item.name;
    assert(!item.isSymbolicLink(), 'UI assets must not contain symlinks');
    if (item.isDirectory()) Object.assign(result, await inventory(root, name));
    else { assert(item.isFile()); result[name] = sha(await readFile(resolve(root, name))); }
  }
  return result;
}

async function bounded(promise, milliseconds, message) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), milliseconds); })]); }
  finally { clearTimeout(timer); }
}

function childFailure(result) {
  const timeoutError = error => /TimeoutError|Timeout \d+ms exceeded/.test(error);
  const failed = result.cases.filter(row => row.status === 'FAIL');
  if (result.interrupted) return 'interrupted';
  if (result.timedOut || timeoutError(result.error) || failed.some(row => timeoutError(row.error))) return 'timeout';
  if (result.cases.some(row => row.cleanupError) || result.cleanup?.errors?.length ||
      (result.cleanup?.browser && !['closed', 'not-started'].includes(result.cleanup.browser))) return 'cleanup';
  if (failed.some(row => Object.values(row.assertions ?? {}).includes(false) || /^AssertionError/.test(row.error))) return 'assertion';
  if (failed.length || result.errors?.length) return 'browser';
  if (result.cleanup?.browser === 'not-started') return 'infrastructure';
  if (/^AssertionError/.test(result.error)) return 'assertion';
  if (result.error) return 'browser';
}

async function runGroup(group, url) {
  group.status = 'RUNNING';
  group.startedAt = new Date().toISOString();
  group.timeoutMs = timeout;
  const folder = resolve(output, group.engine, group.suite);
  const prefix = `${group.engine}/${group.suite}`;
  const started = performance.now();
  const logHash = createHash('sha256');
  group.cleanup = {};
  group.log = `${group.engine}-${group.suite}.log`;
  const log = resolve(output, group.log);
  const record = stream => bytes => {
    stream.write(bytes);
    try { appendFileSync(log, bytes); logHash.update(bytes); }
    catch (error) { group.logError ??= String(error); }
  };
  let owner, child, watchdog, forced;
  let failureKind = 'infrastructure';
  try {
    await beginPhase(`${prefix}/launch`);
    await mkdir(resolve(output, group.engine), { recursive: true });
    await writeFile(log, '');
    const playwrightPath = process.env.QI_AGENT_PLAYWRIGHT_MODULE || resolve(source, 'node_modules/playwright/index.mjs');
    const playwright = await import(pathToFileURL(playwrightPath).href);
    // Playwright launches browsers in separate process groups. Keep their real
    // owner here so a crashed or killed test suite cannot orphan its browser.
    owner = await playwright[group.engine].launchServer({ headless: true, host: '127.0.0.1', timeout: 30000,
      ...(group.engine === 'chromium' && process.env.QI_AGENT_BROWSER_CHANNEL ? { channel: process.env.QI_AGENT_BROWSER_CHANNEL } : {}) });
    currentBrowser = owner;
    group.browserPid = owner.process().pid;
    await beginPhase(`${prefix}/run`);
    assert(!interrupted, 'Run interrupted during browser startup');
    child = spawn(process.execPath, [resolve(import.meta.dirname, suites[group.suite].script)], {
      cwd: source, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, QI_AGENT_WEB_TEST_URL: url, QI_AGENT_BROWSER_ENGINE: group.engine,
        QI_AGENT_BROWSER_ARTIFACTS: folder, QI_AGENT_UI_SOURCE_SHA: report.sourceSha, QI_AGENT_UI_INVOCATION_ID: invocationId,
        QI_AGENT_PLAYWRIGHT_MODULE: playwrightPath, QI_AGENT_BROWSER_WS_ENDPOINT: owner.wsEndpoint() },
    });
    currentChild = child;
    group.pid = child.pid;
    group.command = [process.execPath, resolve(import.meta.dirname, suites[group.suite].script)];
    child.stdout.on('data', record(process.stdout));
    child.stderr.on('data', record(process.stderr));
    watchdog = setTimeout(() => {
      group.timedOut = true;
      stopChild();
      void owner.kill().catch(error => (report.cleanup.errors ||= []).push(String(error)));
      forced = setTimeout(() => { group.forcedKill = true; stopChild('SIGKILL'); }, 3000);
    }, timeout);
    const exit = await bounded(new Promise((done, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => done({ code, signal }));
    }), timeout + 5000, 'Suite did not close after bounded shutdown');
    clearTimeout(watchdog); clearTimeout(forced);
    group.exit = exit;
    await beginPhase(`${prefix}/receipt`);
    let bytes;
    try { bytes = await readFile(resolve(folder, 'result.json')); }
    catch (error) {
      if (error.code === 'ENOENT') failureKind = 'missing_receipt';
      throw error;
    }
    failureKind = 'invalid_receipt';
    group.result = `${group.engine}/${group.suite}/result.json`;
    group.resultSha256 = sha(bytes);
    const result = JSON.parse(bytes.toString('utf8'));
    for (const key of ['sourceSha', 'invocationId', 'runId', 'runAttempt']) {
      assert.equal(result[key], report[key], `Wrong child receipt identity: ${key}`);
    }
    assert.equal(result.suite, group.suite, 'Wrong child receipt identity: suite');
    group.browserVersion = result.browserVersion;
    group.counts = { total: result.cases.length, passed: result.cases.filter(row => row.status === 'PASS').length,
      failed: result.cases.filter(row => row.status === 'FAIL').length, notRun: result.cases.filter(row => row.status === 'NOT_RUN').length };
    const reason = childFailure(result);
    if (reason) {
      failureKind = reason;
      throw new Error(`Child reported ${reason}: ${result.error || result.cleanup?.browser || result.status}`);
    }
    if (exit.code !== 0 || exit.signal) failureKind = 'process';
    assert(!group.timedOut && !interrupted, 'Suite timed out or was interrupted');
    assert(exit.code === 0 && !exit.signal, 'Suite process did not succeed');
    group.counts = await validateUIResult(result, { suite: group.suite, engine: group.engine, folder });
    group.status = 'PASS';
  } catch (error) {
    group.status = 'FAIL';
    group.failureKind = interrupted ? 'interrupted' : group.timedOut || error.name === 'TimeoutError' ? 'timeout' : failureKind;
    group.error = String(error.stack || error);
  } finally {
    clearTimeout(watchdog); clearTimeout(forced);
    if (!await beginCleanup(`${prefix}/cleanup`)) {
      group.status = 'FAIL'; group.failureKind ??= 'infrastructure';
    }
    if (group.status !== 'PASS') stopChild('SIGKILL');
    if (child) {
      group.cleanup.suite = child.exitCode !== null || child.signalCode !== null ? 'exited' : 'UNCONFIRMED';
      child.stdout.destroy(); child.stderr.destroy(); child.unref();
      if (group.cleanup.suite === 'UNCONFIRMED') group.status = 'FAIL';
    } else group.cleanup.suite = 'not-started';
    if (owner) {
      try {
        try { await bounded(owner.close(), 3000, 'Browser close timed out'); }
        catch { group.status = 'FAIL'; group.cleanup.browserForced = true; await bounded(owner.kill(), 3000, 'Browser kill timed out'); }
        assert(owner.process().exitCode !== null || owner.process().signalCode !== null, 'Browser exit unconfirmed');
        group.cleanup.browser = 'exited';
      } catch (error) { group.status = 'FAIL'; group.cleanup.browser = String(error); }
    } else group.cleanup.browser = 'not-started';
    currentChild = undefined; currentBrowser = undefined;
    group.finishedAt = new Date().toISOString();
    group.durationMs = Math.round(performance.now() - started);
    group.logSha256 = logHash.digest('hex');
    if (group.logError) { group.status = 'FAIL'; group.failureKind ??= 'infrastructure'; }
    if (group.status !== 'PASS') group.failureKind ??= 'cleanup';
    finishPhase();
    await save();
  }
}

try {
  await beginPhase('fingerprints');
  report.sourceSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: source, encoding: 'utf8' }).trim();
  report.dirty = Boolean(execFileSync('git', ['status', '--porcelain'], { cwd: source, encoding: 'utf8' }).trim());
  report.controllers = {};
  for (const name of ['headless-e2e.mjs', 'composer-browser.mjs', 'transcript-browser.mjs', 'browser-fixture.mjs', 'ui-cases.mjs', 'ui-results.mjs', 'fixtures/transcript.mjs']) {
    report.controllers[name] = sha(await readFile(resolve(import.meta.dirname, name)));
  }
  report.inputHashes = {};
  for (const name of ['package-lock.json', 'agent.edn', 'vite.config.ts']) report.inputHashes[name] = sha(await readFile(resolve(source, name)));
  await beginPhase('build');
  let root;
  if (values['ui-root']) {
    root = await realpath(resolve(values['ui-root']));
    report.build = 'EXISTING_ASSETS';
    // A packaged app has its own source identity; the runner HEAD is not it.
    try {
      const manifest = JSON.parse(await readFile(resolve(root, '../../../runtime-manifest.json'), 'utf8'));
      report.targetSource = { sha: manifest.source_sha, fingerprint: manifest.source_fingerprint, edition: manifest.edition };
    } catch (error) { if (error.code !== 'ENOENT') throw error; report.targetSource = null; }
  } else {
    root = resolve(output, 'site');
    const require = createRequire(resolve(source, 'package.json'));
    const { build } = await import(pathToFileURL(require.resolve('vite')).href);
    await build({ configFile: resolve(source, 'vite.config.ts'), envDir: false,
      define: { __QI_DESKTOP_EDITION__: JSON.stringify('core-preview') },
      build: { outDir: root, sourcemap: false, emptyOutDir: true } });
    report.build = 'CORE_PREVIEW_PRODUCTION';
    report.targetSource = { sha: report.sourceSha, dirty: report.dirty, edition: 'core-preview' };
  }
  assert((await lstat(resolve(root, 'index.html'))).isFile(), 'Production index.html required');
  report.uiRoot = root;
  report.uiAssets = await inventory(root);
  await beginPhase('serve');
  server = createServer(async (request, response) => {
    try {
      assert.equal(request.method, 'GET');
      const pathname = decodeURIComponent(new URL(request.url, 'http://127.0.0.1').pathname);
      const path = await realpath(resolve(root, pathname === '/' ? 'index.html' : pathname.slice(1)));
      assert(path.startsWith(root + sep) && (await lstat(path)).isFile(), 'Static request escaped asset root');
      response.setHeader('Content-Type', ({ '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
        '.svg': 'image/svg+xml', '.woff2': 'font/woff2' })[extname(path)] || 'application/octet-stream');
      response.end(await readFile(path));
    } catch (error) { report.staticErrors.push(String(error)); response.writeHead(404).end(); }
  });
  await new Promise((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', done); });
  const url = `http://127.0.0.1:${server.address().port}`;
  for (const group of report.groups) { if (interrupted) break; await runGroup(group, url); }
  await beginPhase('verify');
  assert(!interrupted && report.groups.every(group => group.status === 'PASS'), 'All requested engines and suites must pass');
  assert(!report.cleanup.errors?.length, 'Process cleanup failed');
  assert.deepEqual(report.staticErrors, []);
  assert.deepEqual(await inventory(root), report.uiAssets, 'UI assets changed during acceptance');
} catch (error) {
  report.status = 'FAIL';
  report.failureKind = report.groups.find(group => group.failureKind)?.failureKind ??
    (report.cleanup.errors?.length ? 'cleanup' : report.phases.at(-1)?.name === 'build' ? 'build' : 'infrastructure');
  report.error = String(error.stack || error);
} finally {
  if (!await beginCleanup('close')) { report.status = 'FAIL'; report.failureKind ??= 'infrastructure'; }
  try {
    if (server?.listening) { server.closeAllConnections(); await new Promise((done, reject) => server.close(error => error ? reject(error) : done())); }
    report.cleanup.server = 'closed';
  } catch (error) { report.status = 'FAIL'; report.failureKind ??= 'cleanup'; report.cleanup.server = String(error); }
  finishPhase();
  if (report.cleanup.errors?.length) { report.status = 'FAIL'; report.failureKind ??= 'cleanup'; }
  if (report.status === 'RUNNING') report.status = 'PASS';
  // A signal can arrive while either the final write or rename is pending.
  // The latch only changes once. Persist that change before removing handlers.
  do {
    report.interrupted = interrupted;
    if (interrupted) { report.status = 'FAIL'; report.failureKind = 'interrupted'; }
    report.finishedAt = new Date().toISOString();
    await save();
  } while (report.interrupted !== interrupted);
  process.off('SIGINT', interrupt); process.off('SIGTERM', interrupt);
  console.log(JSON.stringify({ status: report.status, evidence: output, failureKind: report.failureKind,
    groups: report.groups.map(({ engine, suite, status, counts, failureKind, durationMs }) => ({ engine, suite, status, counts, failureKind, durationMs })) }));
  if (report.status !== 'PASS') process.exitCode = 1;
}
