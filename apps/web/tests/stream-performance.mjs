// node apps/web/tests/stream-performance.mjs [base SHA]
// Production Core Preview + the UI suite's offline API. Only the three renderer
// modules differ. Instrument both builds in memory, never the shipping bundle.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve, relative } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { build } from 'vite';

const root = resolve(import.meta.dirname, '../../..');
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const baseline = git('rev-parse', '--verify', '--end-of-options', (process.argv[2] || 'a299c217e430337191f635cf822a219d6f926690') + '^{commit}');
const renderer = ['Timeline.tsx', 'transcript-display.ts', 'virtual-timeline.ts'].map(file => 'apps/web/src/' + file);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const sizes = [200, 2000, 10000];
const origin = 'http://127.0.0.1:4179';
assert.equal(process.env.QI_AGENT_BROWSER_ENGINE || 'chromium', 'chromium', 'Long Tasks API requires Chromium');

async function assetsFor(variant) {
  const files = new Map(renderer.map(path => [path, variant === 'base'
    ? execFileSync('git', ['show', baseline + ':' + path], { cwd: root, encoding: 'utf8' })
    : readFileSync(resolve(root, path), 'utf8')]));
  const result = await build({ configFile: resolve(root, 'vite.config.ts'), envDir: false, logLevel: 'error',
    define: { __QI_DESKTOP_EDITION__: JSON.stringify('core-preview') },
    build: { write: false, sourcemap: false },
    plugins: [{ name: 'count-transcript-work', enforce: 'pre', load(id) {
      let code = files.get(relative(root, id));
      if (!code) return;
      if (id.endsWith('/Timeline.tsx')) code = 'import { useLayoutEffect as trackCommit } from "react";\n' + code;
      for (const [marker, statement] of [
        ['const inner = useRef<HTMLDivElement>(null);', 'trackCommit(() => { window.metrics.timelineCommits++; });'],
        ['const rows: Array<TimelineRow | TurnControl> = [];', 'window.metrics.groups++;'],
        ['const offsets = [0];', 'if (rows.length >= 100) window.metrics.layouts++;'],
      ]) code = code.replace(marker, marker + statement);
      return code;
    } }],
  });
  const assets = new Map(result.output.map(asset => ['/' + asset.fileName, asset.code ?? asset.source]));
  console.log(JSON.stringify({ variant, renderer: Object.fromEntries([...files].map(([name, code]) => [name, sha(code)])),
    assets: Object.fromEntries([...assets].map(([name, bytes]) => [name, sha(bytes)])) }));
  return assets;
}

function instrument() {
  window.metrics = { commits: 0, timelineCommits: 0, groups: 0, layouts: 0 };
  window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    supportsFiber: true, inject: () => 1, onCommitFiberRoot: () => window.metrics.commits++,
  };
}

function startStream() {
  const source = window.sources.findLast(s => !s.closed && s.url.includes('/events?'));
  const editor = document.querySelector('.composer-editor textarea');
  const list = document.querySelector('.timeline');
  const m = window.metrics;
  if (!source || !m.groups || !m.timelineCommits || !m.commits || !m.layouts) throw Error('Missing stream or inactive instrumentation');
  Object.assign(m, { commits: 0, timelineCommits: 0, groups: 0, layouts: 0, deltas: 0, visibleUpdates: 0, drift: 0, inputs: [], longTasks: [] });
  if (!PerformanceObserver.supportedEntryTypes.includes('longtask')) throw Error('Long Tasks API unavailable');
  const observer = new PerformanceObserver(batch => m.longTasks.push(...batch.getEntries().map(entry => entry.duration)));
  observer.observe({ entryTypes: ['longtask'] });
  let keyTime, anchor, y, lastText, lastMutation;
  m.previewChanges = 0;
  const preview = new MutationObserver(() => {
    const text = list.querySelector('[data-row-id="__live-stream__"]')?.textContent;
    if (text && text !== lastMutation) { m.previewChanges++; lastMutation = text; }
  });
  preview.observe(list, { childList: true, subtree: true, characterData: true });
  editor.addEventListener('keydown', e => { if (e.isTrusted) keyTime = e.timeStamp; });
  editor.addEventListener('input', () => {
    const start = keyTime, value = editor.value;
    requestAnimationFrame(() => {
      if (!editor.value.startsWith(value)) m.lostInput = true;
      m.inputs.push(performance.now() - start);
    });
  });
  const tick = () => {
    if (document.activeElement !== editor) m.lostFocus = true;
    if (anchor) {
      if (!anchor.isConnected) m.lostAnchor = true;
      m.drift = Math.max(m.drift, Math.abs(anchor.getBoundingClientRect().top - y));
    } else {
      const text = list.querySelector('[data-row-id="__live-stream__"]')?.textContent;
      if (text && text !== lastText) { m.visibleUpdates++; lastText = text; }
    }
    if (!m.done) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  const started = performance.now();
  let content = '';
  // Each notification gets its own task. A tight loop would only test React batching.
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
  const pump = async () => {
    content += ++m.deltas % 41 ? '字' : '。\n';
    source.dispatchEvent(new MessageEvent('worker', { data: JSON.stringify({ type: 'event', event: 'agent/state',
      data: { phase: 'model', 'run-id': 'perf', revision: m.deltas + 2, 'partial-assistant': content } }) }));
    if (m.deltas === 500) {
      // Let the last following render finish before deliberately scrolling up.
      await frame(); await frame();
      preview.disconnect();
      m.followGap = Math.abs(list.scrollHeight - list.scrollTop - list.clientHeight);
      list.scrollTop = Math.floor(list.scrollHeight / 2);
      await frame(); await frame(); await frame();
      const top = list.getBoundingClientRect().top;
      anchor = [...list.querySelectorAll('.timeline-row')].find(row => row.getBoundingClientRect().top >= top);
      y = anchor.getBoundingClientRect().top;
      if (y >= top + list.clientHeight) throw Error('Anchor outside viewport');
      m.anchor = anchor.dataset.rowId;
      setTimeout(pump, 4);
    } else if (m.deltas < 1000) setTimeout(pump, 4);
    else requestAnimationFrame(() => requestAnimationFrame(() => {
      m.done = true;
      m.elapsedMs = performance.now() - started;
      m.longTasks.push(...observer.takeRecords().map(entry => entry.duration));
      observer.disconnect();
      window.expectedTail = content;
    }));
  };
  pump();
}

async function measure(assets, size) {
  const { page, controls } = await fixture(size, { viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  try {
    controls.snapshotOverride = { ...snapshot('A', size), state: { phase: 'model', 'run-id': 'perf', revision: 2 } };
    await page.addInitScript(instrument);
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname.startsWith('/api/')) return route.fallback();
      const path = url.pathname === '/' ? '/index.html' : url.pathname;
      const body = assets.get(path);
      if (!body) return route.abort();
      await route.fulfill({ body, contentType: path.endsWith('.js') ? 'application/javascript'
        : path.endsWith('.css') ? 'text/css' : path.endsWith('.woff2') ? 'font/woff2' : 'text/html' });
    });
    await page.goto(origin);
    await page.locator('[data-row-id="A-' + (size - 1) + '"]').waitFor();
    assert.equal(await page.locator('.virtualized-timeline').getAttribute('data-total-rows'), String(size));
    await page.evaluate(() => document.fonts.ready);
    await page.locator('.composer-editor textarea').focus();
    await settle(page);
    await page.evaluate(startStream);
    const timeout = Date.now() + 90000;
    let sent = 0;
    do {
      assert(Date.now() < timeout, 'Stream timed out');
      await page.keyboard.press('a');
      sent++;
      await delay(40);
    } while (!await page.evaluate(() => window.metrics.done));
    await settle(page);
    const { inputs, longTasks, ...metrics } = await page.evaluate(() => window.metrics);
    assert.equal(metrics.deltas, 1000);
    assert(!metrics.lostAnchor && metrics.anchor && !metrics.lostFocus && !metrics.lostInput);
    assert.equal(inputs.length, sent);
    assert.equal(await page.locator('.composer-editor textarea').inputValue(), 'a'.repeat(sent));
    assert(inputs.length >= 30 && metrics.visibleUpdates > 1 && metrics.previewChanges > 1 && metrics.commits > 0);
    assert(Math.abs(Number(metrics.anchor.split('-')[1]) - size / 2) < size / 5, 'Must read mid-history');
    await page.locator('.timeline-jump button').click();
    await page.waitForFunction(() => document.querySelector('[data-row-id="__live-stream__"]')?.textContent === window.expectedTail);
    const p95 = inputs.sort((a, b) => a - b)[Math.ceil(inputs.length * .95) - 1];
    return { size, ...metrics, inputs: inputs.length, p95, longTasks: longTasks.length, longestMs: Math.max(0, ...longTasks) };
  } finally { await page.close(); }
}

const { browser, errors, fixture, snapshot, settle } = await import('./browser-fixture.mjs');
try {
  console.log(JSON.stringify({ baseline, head: git('rev-parse', 'HEAD'), dirty: !!git('status', '--porcelain'),
    browser: browser.version(), node: process.version, script: sha(readFileSync(import.meta.filename)),
    fixture: sha(readFileSync(resolve(import.meta.dirname, 'browser-fixture.mjs'))),
    latency: 'trusted keydown.timeStamp to first rAF after textarea input (ms), nearest-rank p95',
    drift: 'max absolute top movement of first fully visible history row per frame during second half (CSS px)',
    commits: 'React root commits including App, composer and measurement updates',
    timelineCommits: 'commits rendering the virtual list, counted by layout effect',
    previewChanges: 'distinct DOM text mutations during the first 500 updates', longTasks: 'PerformanceObserver longtask >=50ms' }));
  const results = [];
  for (const variant of ['base', 'candidate']) {
    const assets = await assetsFor(variant);
    for (const size of sizes) {
      const result = { variant, ...await measure(assets, size) };
      results.push(result);
      console.log(JSON.stringify(result));
    }
  }
  assert.deepEqual(errors, []);
  for (const row of results.filter(result => result.variant === 'candidate')) {
    assert(row.p95 <= 100 && row.drift <= 8, 'Input latency or scroll regression at ' + row.size);
    assert(row.followGap <= 8, 'Lost bottom-follow before scrolling up at ' + row.size);
    assert(row.previewChanges < 500, 'Visible text must coalesce at ' + row.size);
    assert(row.timelineCommits < row.deltas, 'Timeline updates must coalesce at ' + row.size);
    assert.equal(row.groups, 0, 'Streaming must not regroup history at ' + row.size);
    assert(row.layouts < 10, 'Repeated full layouts at ' + row.size);
  }
} finally { await browser.close(); }
