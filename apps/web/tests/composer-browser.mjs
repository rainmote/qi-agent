// Real production DOM, isolated API fixture. No model or desktop operation.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const output = resolve(process.env.QI_AGENT_BROWSER_ARTIFACTS);
await mkdir(output, { recursive: false });
import { composerSpecs as specs } from './ui-cases.mjs';

const report = { status: 'RUNNING', engine: process.env.QI_AGENT_BROWSER_ENGINE || 'chromium', suite: 'composer',
  sourceSha: process.env.QI_AGENT_UI_SOURCE_SHA, invocationId: process.env.QI_AGENT_UI_INVOCATION_ID,
  runId: process.env.GITHUB_RUN_ID ?? null, runAttempt: process.env.GITHUB_RUN_ATTEMPT ?? null,
  headless: true, scope: 'Core Preview production UI with offline API fixture',
  startedAt: new Date().toISOString(), cases: specs.map(spec => ({ ...spec, status: 'NOT_RUN' })), errors: [], cleanup: {} };
const save = () => writeFile(resolve(output, 'result.json'), JSON.stringify(report, null, 2) + '\n');
await save();
let browser, interrupted = false;
const interrupt = () => { interrupted = true; void browser?.close().catch(error => report.errors.push(String(error))); };
process.on('SIGTERM', interrupt);
process.on('SIGINT', interrupt);

// Wait for React, fonts and ResizeObserver without requiring the layout to pass
// the oracle. The broken baseline must settle and fail a geometry assertion.
async function settleLayout(page) {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForFunction(() => {
    const nodes = ['.composer', '.composer textarea', '.session-run-summary', '.run-overview'];
    const sample = JSON.stringify(nodes.map(selector => {
      const element = document.querySelector(selector);
      if (!element) return null;
      const box = element.getBoundingClientRect();
      return [box.x, box.y, box.width, box.height, getComputedStyle(element).overflowY];
    }));
    const old = window.__qiComposerLayout;
    const stable = old?.sample === sample ? old.stable + 1 : 0;
    const frames = (old?.frames || 0) + 1;
    window.__qiComposerLayout = { sample, stable, frames };
    return stable >= 4 && frames >= 6;
  }, undefined, { polling: 'raf', timeout: 7000 });
  await page.evaluate(() => { delete window.__qiComposerLayout; });
}

async function measure(page) {
  return page.evaluate(() => {
    const selectors = ['.main-panel', '.desktop-preview-notice', '.session-view', '.session-header', '.timeline',
      '.composer-wrap', '.composer-trust', '.composer', '.composer textarea', '.composer-footer', '.session-run-summary', '.approval-panel'];
    const boxes = {};
    for (const selector of selectors) {
      const element = document.querySelector(selector);
      if (!element) continue;
      const rect = element.getBoundingClientRect();
      boxes[selector] = { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right,
        width: rect.width, height: rect.height, clientHeight: element.clientHeight,
        scrollHeight: element.scrollHeight, overflowY: getComputedStyle(element).overflowY };
    }
    const buttons = [...document.querySelectorAll('.composer-footer button')]
      .filter(element => getComputedStyle(element).display !== 'none' && element.getBoundingClientRect().height > 0)
      .map(element => { const box = element.getBoundingClientRect(); return {
        label: element.getAttribute('aria-label') || element.textContent,
        top: box.top, bottom: box.bottom, left: box.left, right: box.right,
      }; });
    return { width: innerWidth, height: innerHeight, documentWidth: document.documentElement.scrollWidth, boxes, buttons };
  });
}

// Simulate only the metadata/list boundary owned by the progressive Host. All
// opens and mutations still use the common production browser fixture.
async function progressiveFixture(page, controls, { workspaceId, sessions }, count = 4) {
  const ids = Array.from({ length: count }, (_, i) => i ? i.toString(16).padStart(16, 'a') : workspaceId);
  const workspaces = ids.map((id, i) => ({ id, path: '/mock/' + i, name: '项目' + i }));
  controls.sessions = ids.map((id, index) => ({ ...sessions[0], workspaceId: id,
    id: String.fromCharCode(65 + index), name: '会话' + String.fromCharCode(65 + index), label: '集成搜索' }));
  controls.preferenceEvents = Object.fromEntries(controls.sessions.map(session => [session.id, []]));
  const state = { ids, metadata: [], lists: [], opens: [], creates: 0, presets: 0, errors: new Set(), gates: new Map() };
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname === '/api/sessions' && request.method() === 'POST') state.creates++;
    if (url.pathname.endsWith('/open')) state.opens.push(url.searchParams.get('workspace'));
  });
  const fail = route => route.fulfill({ status: 503, json: { ok: false, error: { message: 'fixture offline' } } });
  await page.route(/\/api\/bootstrap(?:\?.*)?$/, async route => {
    state.metadata.push([route.request().method(), new URL(route.request().url()).search]);
    if (state.errors.has('metadata')) return fail(route);
    return route.fulfill({ json: { ok: true, result: { workspaces, activeWorkspaceId: workspaceId,
      catalogs: ids.map(workspaceId => ({ workspaceId, sessions: [] })) } } });
  });
  await page.route(/\/api\/sessions\?workspace=/, async route => {
    const id = new URL(route.request().url()).searchParams.get('workspace');
    state.lists.push(id);
    if (state.gates.has(id)) await state.gates.get(id).promise;
    if (state.errors.has(id)) return fail(route);
    return route.fallback();
  });
  await page.route('**/api/presets', async route => {
    state.presets++;
    if (state.gates.has('presets')) await state.gates.get('presets').promise;
    return state.errors.has('presets') ? fail(route) : route.fallback();
  });
  await page.route('**/api/sessions/*/open*', route => state.errors.has('open') ? fail(route) : route.fallback());
  return state;
}

async function checkDraftMode(page, controls, { base, workspaceId, deferred, settle }) {
  const draft = page.locator('.new-session-view textarea');
  const trigger = page.locator('.preset-trigger:enabled');
  const send = page.getByRole('button', { name: '发送消息', exact: true });
  const preset = { id: 'standard', name: 'Standard', trust: 'system' };
  const requests = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/sessions' && request.method() === 'POST') requests.push(request);
  });
  for (const order of ['draft-first', 'preset-first', 'together']) {
    const gate = deferred();
    const presets = page.waitForResponse(r => new URL(r.url()).pathname === '/api/presets');
    await page.route('**/api/presets', async route => {
      if (order === 'draft-first') await gate.promise;
      await route.fulfill({ json: { ok: true, result: [preset] } });
    }, { times: 1 });
    await page.route('**/api/bootstrap*', async route => {
      if (order === 'preset-first') await gate.promise;
      await route.fallback();
    }, { times: 1 });
    const text = 'draft ' + order;
    try {
      await page.goto(`${base}/?order=${order}#workspace=${workspaceId}`, { waitUntil: 'domcontentloaded' });
      if (order === 'draft-first') {
        await draft.fill(text);
        assert.ok(await send.isDisabled());
      } else if (order === 'preset-first') { await (await presets).finished(); await settle(page); }
    } finally { gate.resolve(); }
    assert.deepEqual((await (await presets).json()).result, [preset]);
    await trigger.waitFor();
    if (order !== 'draft-first') await draft.fill(text);
    await settle(page);
    assert.equal(await trigger.getAttribute('data-preset-id'), 'standard', order);
    assert.equal(await draft.inputValue(), text);
    assert.ok(await send.isEnabled(), order);
  }
  assert.deepEqual(requests, []);
  assert.deepEqual(controls.submissions, []);
}

async function checkProgressiveRouting(page, controls, module) {
  const state = await progressiveFixture(page, controls, module);
  const { base, deferred, settle } = module;
  const [first, selected, late, failed] = state.ids;
  const group = id => page.locator(`[data-workspace-id="${id}"]`);
  const heading = name => page.locator('.session-header-title button').filter({ hasText: name });
  const input = page.locator('.session-view textarea');
  const url = `${base}/#workspace=${selected}&session=B`;
  for (const id of [selected, late, 'presets']) state.gates.set(id, deferred());
  state.errors.add(failed);
  try {
    await page.goto(url);
    await settle(page);
    assert.deepEqual(state.metadata, [['GET', '?progressive=1']], 'request metadata only');
    await page.locator('.startup-skeleton').waitFor();
    assert.equal(state.lists[0], selected, 'deep link must have first priority');
    assert.equal(await page.locator('textarea:enabled, .draft-session-row').count(), 0);
    assert.equal(page.url(), url);
    state.gates.get(selected).resolve();
    await heading('会话B').waitFor();
    await input.fill('保留草稿');
    assert.deepEqual(state.opens, [selected]);
    assert.equal(state.presets, 1);
    await page.locator('.workspace-heading [aria-label="搜索会话"]').click();
    await page.locator('.session-search').fill('集成搜索');
    await group(first).locator('.session-link').waitFor();
    await group(late).locator('.catalog-skeleton').waitFor();
    const retry = group(failed).getByRole('button', { name: '重试', exact: true });
    await retry.waitFor();
    assert.equal(await page.locator('.session-link').count(), 2);
    state.errors.delete(failed);
    await retry.click();
    await group(failed).locator('.session-link').waitFor();
    assert.equal(await input.inputValue(), '保留草稿');
    assert.equal(state.lists.length, 5);
    assert.equal(state.lists.filter(id => id === failed).length, 2);
    await group(first).locator('.session-link').click();
    await heading('会话A').waitFor();
    await page.goBack();
    await heading('会话B').waitFor();
    await page.goForward();
    await heading('会话A').waitFor();
    await page.evaluate(id => { location.hash = `workspace=${id}&session=C`; }, late);
    await page.locator('.startup-skeleton').waitFor();
    await page.goBack();
    await heading('会话A').waitFor();
    state.gates.get(late).resolve();
    await group(late).locator('.session-link').waitFor();
    await settle(page);
    assert.equal(await page.locator('.session-link').count(), 4);
    assert.ok(await heading('会话A').isVisible());
    assert.ok(!state.opens.includes(late), 'late list cannot navigate after Back');
    await page.goForward();
    await heading('会话C').waitFor();
    assert.equal(state.opens.at(-1), late);
    assert.equal(state.creates, 0);
    assert.deepEqual(controls.submissions, []);
  } finally { for (const gate of state.gates.values()) gate.resolve(); }
}

async function checkProgressiveRetry(page, controls, module) {
  const state = await progressiveFixture(page, controls, module, 2);
  const selected = state.ids[1];
  for (const id of ['metadata', selected, 'open', 'presets']) state.errors.add(id);
  const url = `${module.base}/#workspace=${selected}&session=B`;
  const retry = step => page.locator(`main [data-retry="${step}"] button`);
  await page.goto(url);
  await module.settle(page);
  assert.deepEqual(state.metadata, [['GET', '?progressive=1']]);
  await retry('metadata').waitFor();
  await page.waitForTimeout(5300); // outlive the transient operation error toast
  assert.ok(await retry('metadata').isVisible());
  state.errors.delete('metadata');
  await retry('metadata').click();
  await retry('catalog').waitFor();
  assert.equal(page.url(), url);
  assert.equal(await page.locator('textarea:enabled').count(), 0);
  state.errors.delete(selected);
  await retry('catalog').click();
  await retry('open').waitFor();
  state.errors.delete('open');
  await retry('open').click();
  await page.locator('.session-view textarea').fill('已有会话');
  assert.ok(await page.getByRole('button', { name: '发送消息', exact: true }).isEnabled());
  assert.ok(await retry('presets').isVisible());
  await page.getByRole('button', { name: '打开导航' }).click();
  await page.locator('.new-session').click();
  const draft = page.locator('.new-session-view textarea');
  await draft.fill('不要提前创建');
  await draft.press('Enter');
  assert.ok(await page.getByRole('button', { name: '发送消息', exact: true }).isDisabled());
  state.errors.delete('presets');
  await retry('presets').click();
  await page.locator('.preset-trigger:enabled').waitFor();
  assert.equal(await draft.inputValue(), '不要提前创建');
  assert.ok(await page.getByRole('button', { name: '发送消息', exact: true }).isEnabled());
  assert.equal(state.metadata.length, 2);
  assert.equal(state.lists.filter(id => id === selected).length, 2);
  assert.equal(state.lists.filter(id => id !== selected).length, 1);
  assert.deepEqual(state.opens, [selected, selected]);
  assert.equal(state.presets, 2);
  assert.equal(state.creates, 0);
  assert.deepEqual(controls.submissions, []);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
}

async function checkStartupTiming(page, controls, module, row) {
  const state = await progressiveFixture(page, controls, module, 10);
  const [slow, failed, selected] = state.ids;
  const samples = Number(process.env.QI_AGENT_STARTUP_SAMPLES || 1);
  assert(Number.isInteger(samples) && samples > 0);
  const raw = [];
  await page.addInitScript(() => document.addEventListener('input', event => {
    if (event.isTrusted && event.target.matches('.session-view textarea:enabled')) window.firstInput = performance.now();
  }, { capture: true, once: true }));
  const run = async (degraded, index) => {
    state.lists.length = 0;
    state.errors.clear(); state.gates.clear();
    if (degraded) {
      state.errors.add(failed);
      const delay = module.deferred();
      state.gates.set(slow, delay);
      const request = page.waitForRequest(req => new URL(req.url()).pathname === '/api/sessions' && new URL(req.url()).searchParams.get('workspace') === slow);
      void request.then(() => setTimeout(delay.resolve, 3000), () => delay.resolve());
    }
    await page.goto(`${module.base}/?load=${index}-${Number(degraded)}#workspace=${selected}&session=C`, { waitUntil: 'domcontentloaded' });
    const input = page.locator('.session-view textarea');
    await module.settle(page);
    assert.deepEqual(state.metadata.at(-1), ['GET', '?progressive=1']);
    await input.fill('ready');
    const ready = await page.evaluate(() => window.firstInput);
    assert(Number.isFinite(ready));
    assert.equal(await input.inputValue(), 'ready');
    assert.equal(state.lists[0], selected);
    const group = id => page.locator(`[data-workspace-id="${id}"]`);
    if (degraded) {
      assert.ok(ready < 3000 && !await group(slow).locator('.session-link').count());
      await group(failed).getByRole('button', { name: '重试', exact: true }).waitFor();
    }
    await group(slow).locator('.session-link').waitFor();
    await page.waitForFunction(n => document.querySelectorAll('.session-link').length === n, degraded ? 9 : 10);
    assert.deepEqual([...state.lists].sort(), [...state.ids].sort());
    assert.equal(await input.inputValue(), 'ready');
    assert.equal(state.creates, 0);
    assert.deepEqual(controls.submissions, []);
    return ready;
  };
  for (let index = 0; index < samples; index++) {
    const pair = {};
    for (const degraded of index % 2 ? [true, false] : [false, true]) pair[degraded ? 'degraded' : 'control'] = await run(degraded, index);
    raw.push({ ...pair, extra: pair.degraded - pair.control });
  }
  const percentiles = key => {
    const sorted = raw.map(pair => pair[key]).sort((a, b) => a - b);
    const at = p => sorted[Math.ceil(p * sorted.length) - 1];
    return { p50: at(0.5), p95: at(0.95) };
  };
  row.inputMilliseconds = { raw, control: percentiles('control'), degraded: percentiles('degraded'), extra: percentiles('extra') };
  if (samples >= 20) assert.ok(row.inputMilliseconds.extra.p95 < 200, 'paired p95 input overhead must stay below 200 ms');
}

const emitWorker = (page, event, data, seq) => page.evaluate(envelope => {
  window.sources.findLast(source => !source.closed && source.url.includes('/events')).dispatchEvent(
    new MessageEvent('worker', { data: JSON.stringify(envelope) }));
}, { type: 'event', event, data, ...(seq && { durable: true, seq, event_id: `live-${seq}` }) });
const readJournal = (page, workspace, id) => page.evaluate(key => JSON.parse(sessionStorage.getItem(key)),
  `qi-agent.pending-operation:${workspace}:${id}`);
async function attach(page, name) {
  await page.getByLabel('选择附件').setInputFiles({ name, mimeType: 'text/plain', buffer: Buffer.from('file') });
  await page.getByRole('button', { name: `移除 ${name}`, exact: true }).waitFor();
}

async function firstModelFixture(page, controls, { snapshot }, setup) {
  const provider = (id, name, configured) => ({ id, name, protocol: 'openai-completions', baseUrl: 'http://127.0.0.1:1/v1',
    builtin: id !== 'local', apiKeyConfigured: configured, authType: 'api-key', authStatus: configured ? 'configured' : 'missing',
    models: [{ id: 'deepseek-flash', name: 'Flash' }] });
  const deepseek = provider('deepseek', 'DeepSeek', ['deepseek', 'changed', 'repair'].includes(setup));
  const providers = [deepseek, provider('openai', 'OpenAI API', false)];
  if (setup === 'other') providers.push(provider('local', 'Local', true));
  const entry = p => ({ id: p.id + '--worker', 'settings-provider-id': p.id, 'provider-name': p.name,
    model: p.models[0].id, 'display-name': 'Flash' });
  const target = entry(setup === 'other' ? providers.at(-1) : deepseek);
  const fallback = entry(providers[1]);
  controls.modelCatalog = { current: setup === 'repair' ? target : fallback,
    providers: setup === 'changed' ? [fallback] : [fallback, target] };
  const respond = (route, result) => route.fulfill({ json: { ok: true, result } });
  await page.route('**/api/providers', route => {
    if (route.request().method() === 'GET') return respond(route, { providers, presets: [] });
    controls.providerSaves++;
    const { id, apiKey } = route.request().postDataJSON();
    assert.equal(id, 'deepseek'); assert.equal(apiKey, 'fixture-only');
    Object.assign(deepseek, { apiKeyConfigured: true, authStatus: 'configured' });
    return respond(route, { ...deepseek, reload: { scope: 'open-web-sessions', applied: setup === 'repair' ? ['A'] : [], failures: [] } });
  });
  const workerSnapshot = () => ({ ...snapshot('A', 0), models: controls.modelCatalog });
  const selections = [];
  await page.route('**/api/sessions/A/rpc*', route => {
    const { method, params } = route.request().postDataJSON();
    if (method === 'session.snapshot') return respond(route, workerSnapshot());
    if (method !== 'model.select') return route.fallback();
    selections.push(params.provider);
    controls.modelCatalog.current = controls.modelCatalog.providers.find(model => model.id === params.provider);
    return respond(route, controls.modelCatalog.current);
  });
  return { workerSnapshot, selections, target };
}

async function checkFirstModel(page, controls, module, { setup }) {
  const { base, sessions, workspaceId, settle } = module;
  const { workerSnapshot, selections, target } = await firstModelFixture(page, controls, module, setup);
  controls.sessions = [];
  controls.dropSubmit = true;
  const creates = [], receipts = [];
  await page.route('**/api/sessions', route => {
    creates.push(route.request().postDataJSON()); controls.sessions = [sessions[0]];
    return route.fulfill({ json: { ok: true, result: { session: sessions[0], snapshot: workerSnapshot() } } });
  });
  page.on('request', request => { if (request.url().includes('/operations/')) receipts.push(new URL(request.url()).pathname); });
  const input = page.locator('.composer textarea');
  const button = name => page.getByRole('button', { name, exact: true });
  const trigger = page.locator('.model-trigger').filter({ hasText: `${target['provider-name']} / Flash` });
  await page.goto(base);
  await input.fill('首条任务'); await attach(page, 'task.txt');
  await page.locator('.preset-trigger:enabled').waitFor(); await settle(page);
  assert.equal(await page.getByRole('dialog').count(), 0);
  if (setup === 'empty') {
    assert.ok(await button('配置模型').isVisible(), 'Unconfigured draft must expose setup next to send');
    await button('配置模型').click();
    await button('编辑 DeepSeek (deepseek)').waitFor(); await button('关闭设置').click();
    assert.equal(await input.inputValue(), '首条任务');
    await input.press('Enter'); await button('编辑 DeepSeek (deepseek)').click();
    await page.getByLabel('API 密钥', { exact: true }).fill('fixture-only'); await button('保存').click();
    await page.getByText(/配置已保存/).waitFor();
  } else {
    assert.ok(await trigger.isVisible(), `Draft must identify ${target['provider-name']} before first send`);
    await trigger.click();
    await page.getByRole('menuitem', { name: '管理模型' }).click();
    await page.locator('.provider-settings-panel').waitFor();
  }
  await button('关闭设置').click(); await trigger.waitFor(); await settle(page);
  assert.ok(await trigger.locator('.model-trigger-name').isVisible(), 'Show the configured provider on narrow drafts too');
  assert.ok(await page.evaluate(() => {
    const buttons = [...document.querySelectorAll('.composer-footer button')].map(b => b.getBoundingClientRect());
    return buttons.every((b, i) => b.right <= innerWidth && b.left >= (i ? buttons[i - 1].right : 0));
  }), 'Draft controls must not overlap');
  assert.equal(controls.providerSaves, setup === 'empty' ? 1 : 0);
  assert.deepEqual([creates.length, selections.length, controls.submissions.length], [0, 0, 0]);
  assert.equal(await input.inputValue(), '首条任务'); assert.ok(await button('移除 task.txt').isVisible());
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  if (setup === 'other') await button('发送消息').evaluate(node => { node.click(); node.click(); });
  else await input.press('Enter');
  if (setup === 'changed') {
    await page.getByText(/所选模型已不可用/).waitFor();
    assert.deepEqual([creates.length, selections.length, controls.submissions.length], [1, 0, 0]);
    assert.equal(await input.inputValue(), '首条任务'); assert.ok(await button('移除 task.txt').isVisible());
    return;
  }
  await button('核对结果').waitFor();
  assert.deepEqual(creates, [{ workspaceId, presetId: 'standard' }]);
  assert.deepEqual(selections, [target.id]); assert.equal(controls.submissions.length, 1);
  const first = controls.submissions[0];
  assert.equal(first.params.message[0].text, '首条任务'); assert.equal(first.params.message[1].id, 'fixture-upload-1');
  assert.deepEqual(await readJournal(page, workspaceId, 'A'), first);
  await input.fill('接下来'); await input.press('Enter'); await button('核对结果').click();
  await button('核对结果').waitFor({ state: 'hidden' }); await settle(page);
  assert.deepEqual(receipts, [`/api/sessions/A/operations/${first.commandId}`]);
  assert.equal(await input.inputValue(), '接下来'); assert.equal(controls.uploads.length, 1); assert.equal(controls.submissions.length, 1);
}

async function checkProviderOffline(page, controls, { base, settle }) {
  controls.sessions = [];
  let online = false, creates = 0;
  const providers = ['deepseek', 'local'].map(id => ({ id, name: id, authStatus: 'configured', apiKeyConfigured: true,
    authType: 'api-key', models: [{ id: 'shared', name: 'Shared' }], protocol: 'openai-completions', baseUrl: 'http://127.0.0.1:1/v1' }));
  await page.route('**/api/providers', route => online ? route.fulfill({ json: { ok: true, result: { providers, presets: [] } } }) : route.abort());
  await page.route('**/api/sessions', route => { creates++; return route.abort(); });
  const button = name => page.getByRole('button', { name, exact: true });
  await page.goto(base);
  const input = page.locator('.composer textarea'); await input.fill('待发送'); await attach(page, 'offline.txt');
  await page.locator('.preset-trigger:enabled').waitFor(); await settle(page);
  assert.ok(await button('重新读取').isVisible(), 'retry the failed directory read without a reload');
  online = true; await button('重新读取').click();
  const trigger = page.locator('.model-trigger');
  await trigger.filter({ hasText: 'deepseek / Shared' }).click(); await page.locator('[data-pane=model]').click();
  await page.getByRole('menuitemradio', { name: 'local / Shared' }).click();
  await trigger.filter({ hasText: 'local / Shared' }).click(); online = false;
  await page.getByRole('menuitem', { name: '管理模型' }).click(); await page.locator('.provider-settings-panel .form-error').waitFor();
  online = true; await button('重新读取').click(); await button('编辑 local (local)').waitFor();
  await button('关闭设置').click(); await settle(page);
  assert.match(await trigger.getAttribute('aria-label'), /local \/ Shared/);
  assert.equal(await input.inputValue(), '待发送'); assert.ok(await button('移除 offline.txt').isVisible());
  assert.deepEqual([creates, controls.uploads.length, controls.submissions.length], [0, 1, 0]);
}

async function checkProviderRepair(page, controls, module) {
  const { workerSnapshot } = await firstModelFixture(page, controls, module, 'repair');
  controls.snapshotOverride = { ...workerSnapshot(), events: [
    { type: 'agent/run/start', data: { 'run-id': 'failed-first' } },
    { type: 'message', data: { message: { role: 'user', content: '首条任务' } } },
    { type: 'agent/run/end', data: { 'run-id': 'failed-first', status: 'failed', reason: 'provider-error', error: 'HTTP 401' } },
  ].map((e, i) => ({ ...e, id: 'event-' + i, seq: i + 1, at: '2026-11-01T01:00:00Z' })) };
  const button = name => page.getByRole('button', { name, exact: true });
  await page.goto(module.base);
  const input = page.locator('.composer textarea'); await input.fill('后续草稿'); await attach(page, 'later.txt');
  await button('继续生成').waitFor();
  assert.ok(await button('检查模型设置').isVisible(), 'Provider failure must offer model settings before retry');
  await button('检查模型设置').click();
  await button('编辑 DeepSeek (deepseek)').click(); await page.getByLabel('API 密钥', { exact: true }).fill('fixture-only');
  await button('保存').click(); await page.getByText(/配置已保存/).waitFor(); await button('关闭设置').click();
  assert.equal(controls.providerSaves, 1); assert.equal(controls.submissions.length, 0);
  assert.equal(await input.inputValue(), '后续草稿');
  await button('继续生成').evaluate(node => { node.click(); node.click(); });
  await page.getByText('已请求继续生成', { exact: true }).waitFor(); await module.settle(page);
  assert.deepEqual(controls.submissions.map(s => s.params), [{ message: '继续生成', options: { 'continuation-of': 'failed-first' } }]);
  assert.equal(await input.inputValue(), '后续草稿'); assert.ok(await button('移除 later.txt').isVisible());
  assert.equal(controls.uploads.length, 1);
}

async function checkFirstRejection(page, controls, { base, workspaceId, open, gate, settle }) {
  const input = page.locator('.session-view .composer textarea');
  const button = name => page.getByRole('button', { name, exact: true });
  const original = '  原始正文 @file:"note.md"  ';
  let held;
  await page.route('**/api/sessions/A/rpc*', async route => {
    const request = route.request().postDataJSON();
    if (request.method !== 'turn.submit') return route.fallback();
    const pending = held;
    controls.submissions.push(request);
    pending.seen.resolve(); await pending.release.promise;
    await route.fulfill({ status: 400, json: { ok: false, error: { message: 'first attempt rejected' } } });
    pending.done.resolve();
  });
  await page.goto(base);
  await input.fill(original); await attach(page, 'review.txt');
  for (const reopen of [false, true]) {
    held = gate('A');
    try {
      await input.press('Enter'); await held.seen.promise;
      assert.deepEqual(await readJournal(page, workspaceId, 'A'), controls.submissions.at(-1));
      await open(page, 'B');
      assert.equal(await input.inputValue(), '');
      assert.equal(await page.locator('.attachment-list').count(), 0);
      if (reopen) {
        await open(page, 'A'); await button('核对结果').waitFor();
        await input.fill('新草稿');
      }
      held.release.resolve(); await held.done.promise;
      await page.waitForFunction(key => !sessionStorage.getItem(key), `qi-agent.pending-operation:${workspaceId}:A`);
      await settle(page);
      assert.equal(await button('核对结果').count(), 0);
      if (!reopen) {
        assert.equal(await input.inputValue(), '');
        assert.equal(await button('恢复到草稿').count(), 0);
        assert.equal(await page.locator('.attachment-list').count(), 0);
        await open(page, 'A'); await settle(page);
      } else {
        assert.equal(await input.inputValue(), '新草稿');
        page.once('dialog', dialog => dialog.dismiss()); await button('恢复到草稿').click();
        assert.equal(await input.inputValue(), '新草稿');
        page.once('dialog', dialog => dialog.accept()); await button('恢复到草稿').click();
      }
      assert.equal(await input.inputValue(), original, 'first rejection belongs to A, including unexpanded source and spaces');
      assert.ok(await button('移除 review.txt').isEnabled());
      assert.ok(await button('发送消息').isEnabled());
    } finally { held.release.resolve(); }
  }
  assert.deepEqual(controls.submissions.map(op => op.params.message[1].id), ['fixture-upload-1', 'fixture-upload-1']);
  assert.notEqual(controls.submissions[0].commandId, controls.submissions[1].commandId);
  assert.equal(controls.uploads.length, 1);
}

async function checkScopedDrafts(page, controls, { base, workspaceId, sessions, open, snapshot }) {
  const other = 'bbbbbbbbbbbbbbbb';
  controls.workspaces = [workspaceId, other].map((id, i) => ({ id, name: `项目${i}`, path: `/mock/${i}` }));
  controls.sessions = [...sessions, { ...sessions[0], workspaceId: other, name: '同号会话' }];
  await page.route('**/api/sessions/A/open*', route => {
    const id = new URL(route.request().url()).searchParams.get('workspace');
    const session = controls.sessions.find(entry => entry.workspaceId === id && entry.id === 'A');
    return route.fulfill({ json: { ok: true, result: { session, snapshot: snapshot('A') } } });
  });
  const input = page.locator('.session-view .composer textarea');
  const draft = async () => [await input.inputValue(), await page.locator('.attachment-list li span').allTextContents()];
  await page.goto(base);
  await input.fill('Only-for-A'); await attach(page, 'A.txt');
  await open(page, 'B'); assert.deepEqual(await draft(), ['', []], 'ordinary A draft must not follow the user to B');
  await input.fill('Only-for-B'); await attach(page, 'B.txt');
  await open(page, 'A'); assert.deepEqual(await draft(), ['Only-for-A', ['A.txt']]);
  await page.locator(`[data-workspace-id="${other}"] .session-link`).click();
  await page.locator('.session-header-title button').filter({ hasText: '同号会话' }).waitFor();
  assert.deepEqual(await draft(), ['', []]); await input.fill('other A');
  await open(page, 'B'); assert.deepEqual(await draft(), ['Only-for-B', ['B.txt']]);
  await open(page, 'A'); assert.deepEqual(await draft(), ['Only-for-A', ['A.txt']]);
  assert.equal(controls.uploads.length, 2); assert.deepEqual(controls.submissions, []);
}

async function checkEmptyWorkspace(page, controls, { base, workspaceId, settle }) {
  const opens = [];
  let creates = 0;
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname.endsWith('/open')) opens.push([url.pathname, url.searchParams.get('workspace')]);
    if (url.pathname === '/api/sessions' && request.method() === 'POST') creates++;
  });
  await page.goto(`${base}/#workspace=&session=B`);
  await page.locator('.composer textarea').waitFor(); await settle(page);
  assert.deepEqual(opens, [], 'empty workspace must not pick the default B');
  assert.ok(await page.locator('.new-session-view').isVisible());
  assert.equal(new URL(page.url()).hash, `#workspace=${workspaceId}`);
  for (const hash of ['session=B', `workspace=${workspaceId}&session=B`]) {
    await page.goto(`${base}/?route=${hash.length}#${hash}`);
    await page.locator('.session-header-title button').filter({ hasText: '会话B' }).waitFor();
  }
  assert.deepEqual(opens, Array(2).fill(['/api/sessions/B/open', workspaceId]));
  assert.equal(creates, 0); assert.deepEqual(controls.submissions, []);
}

async function checkContextIdle(page, _controls, { base, gate, settle }) {
  const label = page.locator('.session-run-summary .context-trigger');
  const order = [10, 47, 58, 63, 74];
  const held = new Map([47, 58, 63, 74].map(value => [value, gate(value)]));
  await page.route('**/api/sessions/*/rpc*', async route => {
    if (route.request().postDataJSON().method !== 'context.status') return route.fallback();
    const percent = order.shift(), wait = held.get(percent);
    if (wait) { wait.seen.resolve(); await wait.release.promise; }
    await route.fulfill({ json: { ok: true, result: { used_tokens: percent * 100, percent, context_window: 10000,
      system_tokens: 200, tool_tokens: 300, message_tokens: percent * 100 - 500 } } });
    wait?.done.resolve();
  });
  const finish = async value => {
    held.get(value).release.resolve(); await held.get(value).done.promise; await settle(page);
  };
  try {
    await page.goto(`${base}/#session=B`); await label.filter({ hasText: '10%' }).waitFor();
    for (const [seq, message, idle] of [[3, 47, 58], [4, 63, 74]]) {
      await emitWorker(page, 'message', { message: { role: 'assistant', content: `message ${seq}` } }, seq);
      await held.get(message).seen.promise;
      await emitWorker(page, 'agent/state', { phase: 'idle', revision: seq + 5 });
      await held.get(idle).seen.promise;
      if (seq === 3) { await finish(idle); await finish(message); }
      else { await finish(message); await finish(idle); }
      const shown = await label.innerText();
      assert.match(shown, new RegExp(`${message}%`), `message expected ${message}% after idle, displayed ${shown}`);
    }
    assert.deepEqual(order, []);
  } finally { for (const wait of held.values()) wait.release.resolve(); }
}

const approval = { id: 'gate', revision: 3, message: '等待审批', items: [{ value: 'allow', label: '允许' }] };
const turnWrites = controls => controls.rpcRequests.filter(({ method }) =>
  ['turn.submit', 'turn.steer', 'turn.follow-up', 'command.execute', 'interaction.resolve'].includes(method));

async function checkDispatchGuard(page, controls, { base, gate, open, workspaceId, settle }) {
  const input = page.locator('.session-view .composer textarea');
  const idle = page.locator('.composer[aria-busy=false]');
  let held;
  await page.route('**/api/sessions/*/rpc*', async route => {
    if (route.request().postDataJSON().method !== 'trust.status' || !held) return route.fallback();
    const read = held;
    read.seen.resolve(); await read.release.promise;
    await route.fulfill({ json: { ok: true, result: { configured: false } } });
  });
  await page.goto(`${base}/#workspace=${workspaceId}&session=B`);
  for (const change of ['approval', 'phase']) {
    held = gate(change);
    try {
      await input.fill(change); await attach(page, `${change}.txt`);
      await input.press('Enter'); await held.seen.promise;
      if (change === 'approval') {
        await emitWorker(page, 'interaction/request', approval);
        await page.locator('.approval-panel').waitFor();
      } else {
        await emitWorker(page, 'agent/state', { phase: 'model', revision: 5, 'run-id': 'new' });
        await page.locator('.composer.is-active').waitFor();
      }
      held.release.resolve(); await idle.waitFor(); await settle(page);
      assert.deepEqual(turnWrites(controls), [], `${change} arrived while trust was pending`);
      assert.equal(await input.inputValue(), change);
      assert.ok(await page.getByRole('button', { name: `移除 ${change}.txt` }).isEnabled());
      if (change === 'approval') await open(page, 'A');
    } finally { held.release.resolve(); held = null; }
  }
  await emitWorker(page, 'agent/state', { phase: 'idle', revision: 6 });
  await page.locator('.composer:not(.is-active)').waitFor();
  controls.dropSubmit = true; controls.operationStatus = 'not_found';
  await input.press('Enter'); await page.getByRole('button', { name: '核对结果' }).click();
  const retry = page.getByRole('button', { name: '使用原编号重试' });
  await retry.waitFor(); await idle.waitFor();
  const recheck = gate('recheck');
  await page.route('**/operations/**', async route => {
    recheck.seen.resolve(); await recheck.release.promise; await route.fallback();
  }, { times: 1 });
  try {
    await retry.click(); await recheck.seen.promise;
    await emitWorker(page, 'interaction/request', approval); await page.locator('.approval-panel').waitFor();
    recheck.release.resolve(); await idle.waitFor(); await settle(page);
    assert.deepEqual(turnWrites(controls), [controls.submissions[0]]);
    assert.deepEqual(await readJournal(page, workspaceId, 'A'), controls.submissions[0]);
  } finally { recheck.release.resolve(); }
}

async function checkFirstSnapshot(page, controls, { base, sessions, workspaceId, snapshot, settle }) {
  const worker = sessions[1];
  let creates = 0;
  await page.route('**/api/sessions', route => {
    if (route.request().method() !== 'POST') return route.fallback();
    creates++;
    return route.fulfill({ json: { ok: true, result: { session: worker, snapshot: snapshot(worker.id, 0) } } });
  });
  await page.route('**/api/sessions/B/rpc*', route => route.request().postDataJSON().method === 'session.snapshot'
    ? route.fulfill({ json: { ok: true, result: { ...snapshot(worker.id, 0), interactions: [approval], interactions_revision: 3 } } })
    : route.fallback());
  await page.goto(`${base}/#workspace=${workspaceId}`);
  await page.locator('.new-session-view textarea').fill('首条消息'); await attach(page, 'first.txt');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await page.locator('.approval-panel').waitFor(); await page.locator('.composer[aria-busy=false]').waitFor(); await settle(page);
  assert.equal(creates, 1); assert.deepEqual(turnWrites(controls), [], 'final worker snapshot requires approval');
  assert.equal(await page.locator('.session-view textarea').first().inputValue(), '首条消息');
  assert.ok(await page.getByRole('button', { name: '移除 first.txt' }).isEnabled());
}

async function checkAdmission(page, controls, { base, workspaceId, open, settle }) {
  const input = page.locator('.session-view .composer textarea');
  const button = name => page.getByRole('button', { name, exact: true });
  const check = button('核对结果'), retry = button('使用原编号重试');
  const bodies = [], queries = [];
  let receipt, status;
  await page.route('**/api/sessions/A/rpc*', route => {
    const body = route.request().postDataJSON();
    if (body.method !== 'turn.submit') return route.fallback();
    bodies.push(body);
    return route.fulfill({ json: { ok: true, result: receipt } });
  });
  await page.route('**/operations/**', route => {
    const url = new URL(route.request().url());
    queries.push([url.pathname, url.searchParams.get('workspace')]);
    return route.fulfill({ json: { ok: true, result: status } });
  });
  const settled = async () => { await page.locator('.composer[aria-busy=false]').waitFor(); await settle(page); };
  await page.goto(base);
  for (const result of [undefined, null, {}]) {
    receipt = result;
    const index = bodies.length, before = queries.length;
    await input.fill('核对 @file:"note.md"'); await attach(page, `file-${index}.txt`);
    const response = page.waitForResponse(r => r.request().postDataJSON()?.method === 'turn.submit');
    await input.press('Enter'); await response; await settled();
    const first = bodies[index];
    assert.deepEqual(await readJournal(page, workspaceId, 'A'), first, 'malformed success must retain original ID and attachments');
    assert.match(first.params.message[0].text, /bounded file fixture/);
    assert.equal(first.params.message[1].id, `fixture-upload-${controls.uploads.length}`);
    assert.equal(await input.inputValue(), ''); assert.ok(await check.isVisible());
    await open(page, 'B'); assert.equal(await check.count(), 0); await open(page, 'A');
    await page.reload(); await check.waitFor();
    status = { status: 'completed', result }; await check.click(); await settled();
    assert.deepEqual(await readJournal(page, workspaceId, 'A'), first);
    assert.equal(await retry.count(), 0);
    status = { status: 'not_found' }; await check.click(); await retry.waitFor(); await settled();
    assert.equal(bodies.length, index + 1);
    receipt = { accepted: true, request_id: `worker-${index}` };
    await retry.click(); await check.waitFor({ state: 'hidden' }); await settled();
    assert.equal(await readJournal(page, workspaceId, 'A'), null);
    assert.deepEqual(bodies.slice(index), [first, first]);
    assert.deepEqual(queries.slice(before), Array(3).fill([`/api/sessions/A/operations/${first.commandId}`, workspaceId]));
  }
  assert.equal(controls.uploads.length, 3); assert.deepEqual(controls.submissions, []);
}

async function checkTurnNavigation(page, controls, { base, workspaceId, sessions, snapshot, deferred, settle }, { turnReceipt, navigation }) {
  const switched = navigation === 'switched' || navigation === 'namesake';
  const target = navigation === 'namesake' ? { ...sessions[0], workspaceId: 'bbbbbbbbbbbbbbbb', name: '同号会话' } : sessions[1];
  if (navigation === 'namesake') {
    controls.workspaces = [workspaceId, target.workspaceId].map((id, i) => ({ id, name: `项目${i}`, path: `/mock/${i}` }));
    controls.sessions = [...sessions, target];
  }
  const input = page.locator('.session-view .composer textarea');
  const check = page.getByRole('button', { name: '核对结果', exact: true });
  const send = page.getByRole('button', { name: '发送消息', exact: true });
  const upload = page.getByLabel('选择附件');
  const reply = deferred(), opening = deferred(), opens = [], queries = [];
  const isTurn = request => request.url().includes('/rpc?') && request.postDataJSON()?.method === 'turn.submit';
  const targetPath = `/api/sessions/${target.id}/open?workspace=${target.workspaceId}`;
  controls.operationStatus = 'pending';
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname.endsWith('/open')) opens.push(url.pathname + url.search);
    if (url.pathname.includes('/operations/')) queries.push([request.method(), url.pathname, url.searchParams.get('workspace')]);
  });
  await page.route('**/api/sessions/A/rpc*', async route => {
    if (!isTurn(route.request())) return route.fallback();
    controls.submissions.push(route.request().postDataJSON());
    await reply.promise;
    return route.fulfill(turnReceipt === '504' ? { status: 504, json: { ok: false, error: { message: 'Gateway timeout' } } }
      : { status: 200, json: { ok: true } });
  });
  await page.route(url => url.pathname + url.search === targetPath, async route => {
    await opening.promise;
    return route.fulfill(switched ? { json: { ok: true, result: { session: target, snapshot: snapshot(target.id) } } }
      : { status: 404, json: { ok: false, error: { message: 'fixture rejected' } } });
  });
  const releaseReply = async () => {
    const response = page.waitForResponse(r => isTurn(r.request()));
    reply.resolve();
    await (await response).finished(); await settle(page);
  };
  try {
    await page.goto(`${base}/#workspace=${workspaceId}&session=A`);
    await input.fill('原始正文'); await attach(page, 'review.txt');
    const [post] = await Promise.all([page.waitForRequest(isTurn), input.press('Enter')]);
    const first = post.postDataJSON();
    assert.ok(first.commandId); assert.equal(first.workspaceId, workspaceId); assert.equal(first.sessionId, 'A');
    assert.equal(first.params.message[0].text, '原始正文'); assert.equal(first.params.message[1].id, 'fixture-upload-1');
    assert.deepEqual(await readJournal(page, workspaceId, 'A'), first);
    await Promise.all([page.waitForRequest(r => r.url().endsWith(targetPath)),
      page.locator('.session-link').filter({ hasText: target.name }).click()]);
    if (navigation === 'reply-first') await releaseReply();
    opening.resolve();
    if (switched) {
      await page.locator('.session-header-title button').filter({ hasText: target.name }).waitFor();
      assert.equal(await input.inputValue(), ''); await input.fill('目标会话草稿');
    } else await page.locator('[data-retry="open"]').filter({ hasText: 'fixture rejected' }).waitFor();
    if (navigation !== 'reply-first') await releaseReply();
    await page.locator('.composer[aria-busy=false]').waitFor();
    assert.deepEqual(await readJournal(page, workspaceId, 'A'), first);
    assert.deepEqual(queries, []);
    if (switched) {
      assert.equal(await readJournal(page, target.workspaceId, target.id), null);
      assert.equal(await input.inputValue(), '目标会话草稿'); assert.equal(await check.count(), 0);
      assert.ok(await send.isEnabled()); assert.ok(await upload.isEnabled());
    } else {
      assert.equal(new URL(page.url()).hash, `#workspace=${workspaceId}&session=A`);
      await input.fill('保留新草稿'); await settle(page);
      assert.deepEqual({ canCheck: await check.isVisible(), sendDisabled: await send.isDisabled(), uploadDisabled: await upload.isDisabled() },
        { canCheck: true, sendDisabled: true, uploadDisabled: true });
      await input.press('Enter'); await settle(page); assert.deepEqual(queries, []);
      await check.click(); await page.locator('.composer[aria-busy=false]').waitFor(); await settle(page);
      assert.deepEqual(queries, [['GET', `/api/sessions/A/operations/${first.commandId}`, workspaceId]]);
      assert.deepEqual(await readJournal(page, workspaceId, 'A'), first);
      assert.equal(await input.inputValue(), '保留新草稿'); assert.ok(await check.isEnabled()); assert.ok(await send.isDisabled());
      assert.equal(await page.getByRole('button', { name: '使用原编号重试' }).count(), 0);
    }
    assert.deepEqual(opens, [`/api/sessions/A/open?workspace=${workspaceId}`, targetPath]);
    assert.deepEqual(controls.submissions, [first]); assert.equal(controls.uploads.length, 1);
  } finally { reply.resolve(); opening.resolve(); }
}

async function checkContextOrder(page, { base, gate, settle, open, workspaceId }) {
  const trigger = page.locator('.session-run-summary .context-trigger');
  const old = gate('old'), detached = gate('detached');
  let reads = 0;
  await page.route('**/api/sessions/*/rpc*', async route => {
    if (route.request().postDataJSON().method !== 'context.status') return route.fallback();
    const percent = ++reads * 10;
    const held = percent === 20 ? old : percent === 40 ? detached : undefined;
    if (held) { held.seen.resolve(); await held.release.promise; }
    await route.fulfill({ json: { ok: true, result: { used_tokens: percent * 100, percent, context_window: 10000,
      system_tokens: 200, tool_tokens: 300, message_tokens: percent * 100 - 500 } } });
    held?.done.resolve();
  });
  const emit = seq => page.evaluate(seq => window.sources.findLast(source => !source.closed).dispatchEvent(new MessageEvent('worker', {
    data: JSON.stringify({ type: 'event', event: 'context/snapshot', durable: true, event_id: `context-${seq}`, seq, data: {} }),
  })), seq);
  try {
    await page.goto(base);
    await trigger.filter({ hasText: '10%' }).waitFor();
    await emit(1); await old.seen.promise;
    await emit(2); await trigger.filter({ hasText: '30%' }).waitFor();
    old.release.resolve(); await old.done.promise; await settle(page);
    assert.match(await trigger.innerText(), /30%/, 'older status must not replace a newer context read');
    await emit(3); await detached.seen.promise;
    await open(page, 'B'); await trigger.filter({ hasText: '50%' }).waitFor();
    await open(page, 'A'); await trigger.filter({ hasText: '60%' }).waitFor();
    detached.release.resolve(); await detached.done.promise; await settle(page);
    assert.match(await trigger.innerText(), /60%/);
    const streams = await page.evaluate(() => window.sources.filter(source => !source.closed).map(source => source.url));
    assert.equal(streams.length, 1);
    const stream = new URL(streams[0], base);
    assert.equal(stream.pathname, '/api/sessions/A/events');
    assert.equal(stream.searchParams.get('workspace'), workspaceId);
    assert.equal(stream.searchParams.get('after'), 'fixture:0');
  } finally { old.release.resolve(); detached.release.resolve(); }
}

async function checkRetryRecovery(page, controls, { base, workspaceId, open, settle, gate }) {
  const input = page.locator('.session-view .composer textarea');
  const button = name => page.getByRole('button', { name, exact: true });
  const check = button('核对结果'), retry = button('使用原编号重试');
  const original = '请核对附件里的内容';
  controls.dropSubmit = true;
  controls.operationStatus = 'not_found';
  await page.goto(base);
  await input.fill(original);
  await page.getByLabel('选择附件').setInputFiles({ name: 'draft.txt', mimeType: 'text/plain', buffer: Buffer.from('file') });
  await button('移除 draft.txt').waitFor();
  await button('发送消息').click();
  await check.waitFor();
  await page.reload();
  await check.click();
  await retry.waitFor();
  assert.equal(controls.submissions.length, 1);
  assert.equal(controls.submissions[0].workspaceId, workspaceId);
  controls.rejectSubmit = true;
  await retry.click();
  await page.getByText('Fixture rejected before acceptance', { exact: true }).waitFor();
  await settle(page);
  assert.deepEqual(controls.submissions[1], controls.submissions[0]);
  assert.equal(controls.submissions[1].params.message[1].id, 'fixture-upload-1');
  assert.equal(controls.uploads.length, 1);
  assert.equal(await check.count(), 0, 'definitive rejection must release the composer lock');
  assert.equal(await input.inputValue(), original);
  assert.ok(await button('移除 draft.txt').isEnabled());
  assert.ok(await button('发送消息').isEnabled());
  await open(page, 'B');
  assert.equal(await input.inputValue(), '');
  assert.equal(await page.locator('.attachment-list').count(), 0);
  controls.dropSubmit = true;
  await input.fill('再次丢失');
  await button('发送消息').click();
  await check.click();
  controls.dropSubmit = true;
  await retry.click();
  await page.locator('.composer[aria-busy=false]').waitFor();
  await settle(page);
  assert.equal(await retry.count(), 0);
  assert.ok(await check.isVisible());
  assert.deepEqual(controls.submissions[3], controls.submissions[2]);
  controls.operationStatus = 'pending';
  await check.click();
  await page.getByText('仍在等待执行结果，请稍后再次核对', { exact: true }).waitFor();
  assert.equal(await input.inputValue(), '');
  controls.operationStatus = 'failed';
  await check.click();
  await check.waitFor({ state: 'hidden' });
  assert.equal(await input.inputValue(), '再次丢失');
  assert.equal(controls.submissions.length, 4);

  controls.dropSubmit = true;
  controls.operationStatus = 'not_found';
  await input.fill('只归还给会话B');
  await page.getByLabel('选择附件').setInputFiles({ name: 'late.txt', mimeType: 'text/plain', buffer: Buffer.from('late') });
  await button('移除 late.txt').waitFor();
  const unobstructed = await button('发送消息').evaluate(button => {
    const rect = button.getBoundingClientRect();
    return button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
  });
  await input.press('Enter'); await check.click();
  const held = gate('rejected');
  await page.route('**/api/sessions/B/rpc*', async route => {
    const command = route.request().postDataJSON();
    if (command.method !== 'turn.submit') return route.fallback();
    controls.submissions.push(command);
    held.seen.resolve(); await held.release.promise;
    await route.fulfill({ status: 400, json: { ok: false, error: { message: 'late rejection' } } });
    held.done.resolve();
  });
  try {
    await retry.click(); await held.seen.promise;
    await open(page, 'A');
    held.release.resolve(); await held.done.promise; await settle(page);
    assert.equal(await input.inputValue(), original, 'A keeps its earlier draft while B is being retried');
    assert.ok(await button('移除 draft.txt').isEnabled());
    assert.equal(await button('移除 late.txt').count(), 0);
    await open(page, 'B'); await settle(page);
    assert.deepEqual({ text: await input.inputValue(), unobstructed }, { text: '只归还给会话B', unobstructed: true },
      'restore in the originating session and leave the send button clickable');
    assert.ok(await button('移除 late.txt').isEnabled());
    assert.equal(await check.count(), 0);
    assert.deepEqual(controls.submissions[5], controls.submissions[4]);
    assert.equal(controls.uploads.length, 2);
  } finally { held.release.resolve(); }

  await open(page, 'A');
  controls.dropSubmit = true; controls.operationStatus = 'failed';
  await input.fill('前一条'); await button('发送消息').click(); await check.waitFor();
  await input.fill('新草稿'); await check.click(); await check.waitFor({ state: 'hidden' });
  assert.equal(await input.inputValue(), '新草稿');
  page.once('dialog', dialog => dialog.accept());
  await button('恢复到草稿').click();
  assert.equal(await input.inputValue(), '前一条');
  assert.equal(controls.submissions.length, 7);
}

async function checkSidebarProjects(page, controls, { base, workspaceId, sessions }, width) {
  const otherId = 'abcdef1234567890', emptyId = 'aaaabbbbccccdddd';
  controls.workspaces = [
    { id: workspaceId, name: '项目甲', path: '/mock/alpha' },
    { id: otherId, name: '项目乙', path: '/mock/beta' },
    { id: emptyId, name: '空项目', path: '/mock/empty' },
  ];
  controls.sessions = [
    { ...sessions[0], name: '周报' },
    { ...sessions[1], workspaceId: otherId, name: '周报', label: '会议记录' },
  ];
  const opened = [], created = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path.endsWith('/open')) opened.push(path);
    if (path === '/api/sessions' && request.method() === 'POST') created.push(path);
  });
  const nav = page.getByRole('navigation', { name: '会话列表' });
  const group = name => nav.getByRole('group', { name, exact: true });
  const showNav = async () => {
    if (width < 1024 && !await nav.isVisible()) await page.getByRole('button', { name: '打开导航', exact: true }).click();
    await nav.waitFor();
  };
  await page.goto(base);
  await page.waitForURL(url => url.hash.includes('session=A'));
  await page.locator('.model-trigger').click();
  await page.locator('[data-pane=model]').click();
  await page.getByRole('menuitemradio', { name: 'mock-a / Model A', exact: true }).click();
  await page.locator('.composer textarea').fill('项目甲的草稿');
  await showNav();
  assert.equal(await nav.locator('.session-link:visible').count(), 2, 'Sessions from both open projects are visible without selecting a workspace');
  assert.equal(await group('项目甲').getByText('周报', { exact: true }).isVisible(), true);
  assert.equal(await group('项目乙').getByText('周报', { exact: true }).isVisible(), true);
  assert.equal(await group('空项目').getByText('暂无会话', { exact: true }).isVisible(), true);
  assert.deepEqual(opened, ['/api/sessions/A/open']);
  const currentRow = group('项目甲').locator('.session-row.active');
  const timestamp = await currentRow.locator('.session-meta').boundingBox();
  const more = await currentRow.locator('.session-more').boundingBox();
  assert(timestamp && more && timestamp.x + timestamp.width <= more.x, 'Timestamp is readable beside the session actions');

  await group('项目乙').getByText('周报', { exact: true }).click();
  await page.waitForURL(url => url.hash.includes('workspace=' + otherId) && url.hash.includes('session=B'));
  assert.equal(await page.locator('.composer textarea').inputValue(), '');
  await showNav();
  assert.equal(await group('项目乙').locator('.session-link').getAttribute('aria-current'), 'page');
  assert.equal(await nav.locator('[aria-current="page"]').count(), 1);
  await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === '/api/sessions/A/open'),
    page.goBack(),
  ]);
  await page.waitForURL(url => url.hash.includes('session=A'));
  await showNav();
  await group('项目甲').locator('.session-link[aria-current="page"]').waitFor();

  await page.locator('.workspace-heading').getByRole('button', { name: '搜索会话' }).click();
  const search = page.getByRole('textbox', { name: '搜索会话' });
  await search.fill('会议记录');
  assert.equal(await nav.locator('.session-link:visible').count(), 1);
  assert.equal(await group('项目乙').getByText('周报', { exact: true }).isVisible(), true);
  await search.fill('无此会话');
  await nav.getByText('没有匹配的会话', { exact: true }).waitFor();
  await page.locator('.workspace-heading').getByRole('button', { name: '搜索会话' }).click();
  await group('空项目').getByRole('button', { name: '在空项目中新建会话' }).click();
  await page.waitForURL(url => url.hash === '#workspace=' + emptyId);
  await page.getByRole('button', { name: '选择工作区', exact: true }).filter({ hasText: '空项目' }).waitFor();
  await page.locator('.model-trigger').filter({ hasText: 'mock-a / Model A' }).waitFor();
  await showNav();
  assert.equal(await group('空项目').locator('.draft-session-link[aria-current="page"]').isVisible(), true);
  assert.equal(await nav.locator('.draft-session-link').count(), 1);
  assert.equal(await nav.locator('.session-link:visible').count(), 2);
  assert.deepEqual(created, []);
  assert.deepEqual(controls.submissions, []);
}

async function checkDuplicateId(page, controls, { base, workspaceId, sessions, settle }) {
  const other = 'abcdef1234567890';
  controls.workspaces = [{ id: workspaceId, name: '项目甲', path: '/mock/alpha' }, { id: other, name: '项目乙', path: '/mock/beta' }];
  controls.sessions = [sessions[0], { ...sessions[0], workspaceId: other, name: '乙会话' }];
  const opened = [];
  page.on('request', req => {
    const url = new URL(req.url());
    if (url.pathname.endsWith('/open')) opened.push(url.searchParams.get('workspace'));
  });
  await page.goto(base + '/?duplicate=1');
  await page.waitForURL(url => url.hash.includes('session=A'));
  const second = page.locator(`[data-workspace-id="${other}"]`);
  assert.equal(await page.locator('.session-link[aria-current=page]').count(), 1);
  await second.locator('.session-row').hover();
  await second.locator('.session-more').click();
  assert.equal(await page.locator('.session-menu').count(), 1);
  await second.locator('.session-more').click();
  await page.evaluate(() => window.sources.findLast(source => !source.closed).dispatchEvent(new MessageEvent('worker', {
    data: JSON.stringify({ type: 'event', event: 'session/name', durable: true, event_id: 'title', seq: 9, data: { name: '甲新标题' } }),
  })));
  await page.locator('.session-row.active').getByText('甲新标题').waitFor();
  assert.equal(await second.locator('.session-title').innerText(), '乙会话');
  // The fixture deliberately returns the first workspace's row for both IDs.
  await second.locator('.session-link').click();
  await page.getByText('会话已不可用', { exact: true }).waitFor();
  await settle(page);
  assert.deepEqual(opened, [workspaceId, other]);
  const stream = await page.evaluate(() => window.sources.findLast(source => !source.closed).url);
  assert.equal(new URL(stream, base).searchParams.get('workspace'), workspaceId, 'SSE must bind the selected workspace');
  assert.equal(new URL(page.url()).hash, `#workspace=${workspaceId}&session=A`);
  assert.equal(await second.locator('.active').count(), 0);
}

async function checkProviderReload(page, controls, { base, workspaceId, sessions, snapshot, settle }) {
  const a = { workspaceId, sessionId: 'A' }, b = { workspaceId: 'bbbbbbbbbbbbbbbb', sessionId: 'A' };
  controls.workspaces = [a, b].map(({ workspaceId: id }, index) => ({ id, name: '项目' + index, path: '/mock/' + index }));
  controls.sessions = controls.workspaces.map(({ id, name }) => ({ ...sessions[0], workspaceId: id, name: name + '会话' }));
  const opens = [], posts = [], scope = 'open-web-sessions';
  const issue = (target, message) => ({ ...target, sessionName: '同名会话', message });
  const done = (target, message) => ({ scope, applied: ['A'], appliedTargets: [target], failures: [], warnings: [issue(target, message)] });
  let saves = 0, creates = 0;
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/sessions' && request.method() === 'POST') creates++;
  });
  await page.route('**/api/sessions/A/open*', route => {
    const id = new URL(route.request().url()).searchParams.get('workspace');
    opens.push(id);
    const session = controls.sessions.find(row => row.workspaceId === id);
    return route.fulfill({ json: { ok: true, result: { session, snapshot: snapshot('A') } } });
  });
  await page.route('**/api/providers', route => {
    if (route.request().method() !== 'POST') return route.fallback();
    const reload = ++saves === 1 ? { ...done(a, '甲警告'), failures: [issue(b, '乙首次失败')] }
      : { scope, applied: [], failures: [issue({ sessionId: 'A' }, '旧版同号'),
        issue({ sessionId: 'unknown', code: 'ambiguous_session' }, '来源不明'), issue(b, '乙单独重试')] };
    return route.fulfill({ json: { ok: true, result: { reload } } });
  });
  await page.route('**/api/providers/reload', route => {
    posts.push([route.request().method(), route.request().postDataJSON()]);
    const result = posts.length === 1 ? { scope, applied: [], appliedTargets: [], failures: [issue(b, '乙仍未生效')] }
      : done(b, '乙警告');
    return route.fulfill({ json: { ok: true, result } });
  });
  const button = name => page.getByRole('button', { name, exact: true });
  const panel = async () => {
    await button('设置').click();
    await page.getByRole('menuitem', { name: '设置', exact: true }).click();
    await button('模型').click();
    await button('编辑 Mock Provider (mock-provider)').waitFor();
  };
  const save = async () => { await button('编辑 Mock Provider (mock-provider)').click(); await button('保存').click(); };
  const notice = page.locator('.provider-reload-notice');
  const retry = async count => {
    const response = page.waitForResponse(r => new URL(r.url()).pathname === '/api/providers/reload');
    await button('重试未生效会话').click();
    await response;
    assert.deepEqual(posts, Array(count).fill(['POST', { sessionIds: [b] }]), 'only the original failed workspace can be retried');
  };
  await page.goto(`${base}/#workspace=${b.workspaceId}&session=A`);
  await page.locator('.session-header-title button').filter({ hasText: '项目1会话' }).waitFor();
  await panel(); await save();
  await notice.filter({ hasText: '乙首次失败' }).waitFor();
  await retry(1);
  await notice.filter({ hasText: '乙仍未生效' }).waitFor();
  await button('关闭设置').click();
  await page.locator(`[data-workspace-id="${workspaceId}"] .session-link`).click();
  await page.locator('.session-header-title button').filter({ hasText: '项目0会话' }).waitFor();
  await panel();
  assert.match(await notice.innerText(), /乙仍未生效/);
  await retry(2);
  await notice.getByText('配置已保存，已更新 2 个 Web 会话。', { exact: true }).waitFor();
  assert.match(await notice.innerText(), /甲警告/);
  assert.match(await notice.innerText(), /乙警告/);
  assert.equal(saves, 1);
  await save(); await notice.filter({ hasText: '乙单独重试' }).waitFor();
  await retry(3);
  await notice.filter({ hasText: '乙警告' }).waitFor();
  await settle(page);
  assert.match(await notice.innerText(), /旧版同号/);
  assert.match(await notice.innerText(), /来源不明/);
  assert.doesNotMatch(await notice.innerText(), /乙单独重试/);
  assert.equal(await notice.locator('button:enabled').count(), 0);
  assert.deepEqual(opens, [b.workspaceId, workspaceId]);
  assert.deepEqual([saves, posts.length, creates, controls.submissions.length], [2, 3, 0, 0]);
}

async function checkRememberedModel(page, controls, { base, sessions, snapshot, fixture, deferred, settle }) {
  const catalog = ['North', 'South'].map(name => ({
    id: name.toLowerCase() + '--shared', provider: 'openai-compatible', model: 'shared',
    'settings-provider-id': name.toLowerCase(), 'provider-name': name, 'display-name': 'Shared',
  }));
  const [north, south] = catalog;
  controls.modelCatalog = { current: north, providers: catalog };
  const workerSnapshot = id => ({ ...snapshot(id, 0), models: controls.modelCatalog });
  let rejectSwitch = false, rejectSnapshot = false;
  const selections = [], submissions = [], order = [], scopes = [];
  let creates = 0;
  await page.route('**/api/sessions/*/open*', route => {
    const session = sessions.find(entry => new URL(route.request().url()).pathname.endsWith('/' + entry.id + '/open'));
    return route.fulfill({ json: { ok: true, result: { session, snapshot: workerSnapshot(session.id) } } });
  });
  await page.route('**/api/sessions', route => {
    if (route.request().method() !== 'POST') return route.fallback();
    creates++;
    return route.fulfill({ json: { ok: true, result: { session: sessions[1], snapshot: workerSnapshot('B') } } });
  });
  await page.route('**/api/sessions/*/rpc*', async route => {
    const { method, params } = route.request().postDataJSON();
    if (new URL(route.request().url()).pathname === '/api/sessions/B/rpc' &&
        ['trust.status', 'model.list', 'model.select', 'session.snapshot', 'turn.submit'].includes(method)) {
      order.push(method);
      scopes.push(new URL(route.request().url()).searchParams.get('workspace'));
    }
    if (method === 'turn.submit') submissions.push(controls.modelCatalog.current.id);
    if (method === 'session.snapshot') {
      if (rejectSnapshot) return route.fulfill({ status: 400, json: { ok: false, error: { message: 'Snapshot refused' } } });
      return route.fulfill({ json: { ok: true, result: workerSnapshot('B') } });
    }
    if (method !== 'model.select') return route.fallback();
    selections.push(params.provider);
    const selected = controls.modelCatalog.providers.find(entry => entry.id === params.provider);
    if (!selected || rejectSwitch) return route.fulfill({ status: 400, json: { ok: false, error: { message: 'Selection refused' } } });
    controls.modelCatalog.current = selected;
    return route.fulfill({ json: { ok: true, result: selected } });
  });
  const trigger = page.locator('.model-trigger');
  const choose = async name => {
    await trigger.click();
    await page.locator('[data-pane=model]').click();
    const options = page.getByRole('menu', { name: '选择模型' }).getByRole('menuitemradio');
    assert.deepEqual(await options.allTextContents(), ['North / Shared', 'South / Shared']);
    await options.filter({ hasText: name }).click();
  };
  await page.goto(base);
  await trigger.waitFor();
  assert.equal(await trigger.locator('.model-trigger-name').innerText(), 'North / Shared');
  await choose('South');
  await page.getByRole('status').filter({ hasText: 'South / Shared' }).waitFor();
  rejectSwitch = true;
  await choose('North');
  await page.getByText('Selection refused', { exact: true }).waitFor();
  assert.equal(await trigger.locator('.model-trigger-name').innerText(), 'South / Shared');
  rejectSwitch = false;
  controls.modelCatalog.current = north;
  await page.reload();
  await trigger.filter({ hasText: 'North / Shared' }).waitFor();
  assert.equal(controls.modelCatalog.current.id, north.id);
  assert.deepEqual(selections, [south.id, north.id], 'Reloading an existing session must not change its provider');

  await page.locator('.new-session').click();
  await page.locator('.new-session-center').waitFor();
  await trigger.filter({ hasText: 'South / Shared' }).waitFor();
  await choose('North');
  controls.modelCatalog.current = south;
  // A fresh browser context inherits local storage but has no session storage or running app.
  const reopened = await fixture(0, { storageState: await page.context().storageState() });
  const releaseProviders = deferred();
  try {
    reopened.controls.modelCatalog = controls.modelCatalog;
    // The remembered label can render before the draft directory arrives. Closing
    // WebKit with a paused request can send it to the static server.
    const url = base + '/api/providers';
    await reopened.page.route(url, async route => {
      await releaseProviders.promise;
      await route.fallback();
    });
    const remembered = reopened.page.locator('.new-session-center .model-trigger').filter({ hasText: 'North / Shared' });
    const [request] = await Promise.all([
      reopened.page.waitForRequest(url, { timeout: 7000 }),
      reopened.page.goto(page.url()).then(() => remembered.waitFor({ timeout: 7000 })),
    ]);
    assert.equal(request.method(), 'GET');
    const finished = reopened.page.waitForEvent('requestfinished', { predicate: r => r === request, timeout: 7000 });
    releaseProviders.resolve();
    await finished;
    const response = await request.response();
    assert.equal(response.status(), 200);
    const directory = await response.json();
    assert.equal(directory.ok, true);
    assert.deepEqual(directory.result.providers.map(p => p.id), ['mock-provider']);
    await settle(reopened.page);
    assert.ok(await remembered.isVisible());
  } finally {
    releaseProviders.resolve();
    await reopened.page.close();
  }
  await page.reload();
  await trigger.filter({ hasText: 'North / Shared' }).waitFor();
  await page.locator('.composer textarea').fill('first message');
  const send = () => page.getByRole('button', { name: '发送消息', exact: true }).click();
  const submit = () => Promise.all([
    page.waitForResponse(response => response.request().postDataJSON()?.method === 'turn.submit'), send(),
  ]);
  let held = false;
  const release = deferred();
  await page.route(/\/api\/sessions\?workspace=/, async route => {
    held = true;
    await release.promise;
    return route.fulfill({ status: 503, json: { ok: false, error: { message: 'catalog offline' } } });
  }, { times: 1 });
  try {
    const received = page.waitForResponse(r => r.request().postDataJSON()?.method === 'turn.submit', { timeout: 2500 })
      .then(() => true, () => false);
    await send();
    await page.waitForURL(url => url.hash.includes('session=B'));
    assert.equal(await received, true, 'First submission must finish before releasing the session catalog');
    await settle(page);
    assert.equal(held, true);
    assert.deepEqual(order, ['trust.status', 'model.list', 'model.select', 'session.snapshot', 'turn.submit']);
    assert.deepEqual(scopes, order.map(() => sessions[1].workspaceId), 'Every first-send RPC must name its workspace');
    assert.equal(await page.locator('.new-session').isEnabled(), true);
    assert.equal(await page.locator('.composer textarea').inputValue(), '');
  } finally { release.resolve(); }
  await page.getByRole('status').filter({ hasText: '会话列表刷新失败' }).waitFor();
  assert.equal(await page.locator('.composer textarea').inputValue(), '');
  assert.equal(creates, 1);
  assert.deepEqual(submissions, [north.id]);

  await page.locator('.new-session').click();
  await choose('South');
  rejectSnapshot = true;
  await page.locator('.composer textarea').fill('retained draft');
  await send();
  await page.getByText('Snapshot refused', { exact: true }).waitFor();
  assert.equal(controls.modelCatalog.current.id, south.id);
  assert.equal(await page.locator('.composer textarea').inputValue(), 'retained draft');
  rejectSnapshot = false;
  await choose('North');
  await submit();
  assert.deepEqual(submissions, [north.id, north.id]);

  controls.modelCatalog = { current: south, providers: [south] };
  const previousCount = selections.length;
  await page.reload();
  await trigger.filter({ hasText: 'South / Shared' }).waitFor();
  assert.equal(selections.length, previousCount);
}

try {
  const module = await import('./browser-fixture.mjs');
  browser = module.browser;
  report.browserVersion = browser.version();
  const { fixture, snapshot, base, errors } = module;
  const checks = new Map([
    ...specs.filter(spec => spec.setup).map(spec => [spec.id, checkFirstModel]),
    ['composer-provider-repair', checkProviderRepair], ['composer-provider-offline', checkProviderOffline],
    ['composer-first-rejection', checkFirstRejection], ['composer-scoped-drafts', checkScopedDrafts],
    ['composer-dispatch-guard', checkDispatchGuard], ['composer-first-snapshot', checkFirstSnapshot],
    ['composer-unknown-admission', checkAdmission], ['runtime-context-idle', checkContextIdle],
    ...specs.filter(spec => spec.turnReceipt).map(spec => [spec.id, checkTurnNavigation]),
    ['progressive-empty-workspace', checkEmptyWorkspace], ['provider-reload-workspaces', checkProviderReload],
    ['runtime-context-order', (page, _, module) => checkContextOrder(page, module)],
    ['progressive-draft-mode', checkDraftMode], ['progressive-routing', checkProgressiveRouting],
    ['progressive-retry-mobile', checkProgressiveRetry], ['progressive-ten-projects', checkStartupTiming],
    ['composer-retry-recovery', checkRetryRecovery], ['remember-provider-model', checkRememberedModel],
  ]);
  for (const row of report.cases) {
    if (interrupted) break;
    row.status = 'RUNNING';
    row.startedAt = new Date().toISOString();
    let page, tracing = false;
    try {
      let controls;
      ({ page, controls } = await fixture(0, { viewport: { width: row.width, height: row.height },
        serviceWorkers: 'block', reducedMotion: 'reduce' }));
      page.setDefaultTimeout(7000);
      await page.context().tracing.start({ screenshots: true, snapshots: true, sources: false });
      tracing = true;
      await page.routeWebSocket('**/*', socket => { errors.push('Unexpected WebSocket'); socket.close(); });
      await page.route('**/*', async route => {
        if (new URL(route.request().url()).origin !== base) { errors.push('External request blocked'); await route.abort(); }
        else await route.fallback();
      });
      await page.addInitScript(theme => {
        localStorage.setItem('qi-agent.web-preferences.v1', JSON.stringify({ locale: 'zh' }));
        localStorage.setItem('qi-agent.transcript-view', 'compact');
        localStorage.setItem('qi-agent.theme', theme || 'dark');
      }, row.theme);
      const checkScenario = checks.get(row.id);
      if (checkScenario || row.id.startsWith('sidebar-projects-')) {
        if (checkScenario) await checkScenario(page, controls, module, row);
        else {
          await checkSidebarProjects(page, controls, module, row.width);
          if (row.width === 1440) await checkDuplicateId(page, controls, module);
        }
        if (row.setup || row.id.startsWith('composer-provider-')) {
          row.metrics = {
            providerSaves: controls.providerSaves, uploads: controls.uploads.length,
            submissions: controls.submissions.map(({ method, params }) => ({
              method, continuationOf: params.options?.['continuation-of'] ?? null,
            })),
          };
        }
        row.assertions = Object.fromEntries(row.assertions.map(name => [name, true]));
        row.screenshot = row.id + '.png';
        await page.screenshot({ path: resolve(output, row.screenshot), animations: 'disabled' });
        row.status = 'PASS';
        continue;
      }
      const trust = { configured: true, root: '/mock', decision: row.trust, 'explicit?': true,
        'matched-root': '/mock', source: 'fixture', mutable: true };
      controls.trustStates = { A: trust, B: trust };
      controls.snapshotOverride = { ...snapshot('A', 0), trust, state: { phase: row.phase || 'idle', revision: 2 },
        interactions: row.approval ? [{ id: 'approval', title: '需要确认操作', message: '这是离线验收，请检查按钮可见性。',
          items: [{ value: 'allow', label: '允许' }] }] : [] };
      const events = [{ type: 'message', data: { message: { role: 'user', content: '库存核算' } } },
        { type: 'step/start', data: { step: 1 } },
        { type: 'usage/request', data: { request_id: 'one', scope: 'logical_request', status: 'started' } },
        { type: 'usage/request', data: { request_id: 'one', scope: 'logical_request', status: 'completed', duration_ms: 1000,
          usage: { prompt_tokens: 1000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 800 } } } },
        // Replayed starts and repeated terminal facts must not double-count or erase settled usage.
        { type: 'usage/request', data: { request_id: 'one', scope: 'logical_request', status: 'started' } },
        { type: 'usage/request', data: { request_id: 'one', scope: 'logical_request', status: 'completed', duration_ms: 1000,
          usage: { prompt_tokens: 1000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 800 } } } },
        { type: 'step/end', data: { step: 1 } },
        { type: 'agent/run/end', data: { status: 'completed', verification: 'not-run', usage: { total_tokens: 1100 } } }];
      if (row.stats) controls.snapshotOverride.events = events.map((event, i) => ({ ...event, id: `stats-${i}`, seq: i + 1, at: '2026-11-14T14:00:00Z' }));
      if (row.stats === 'unknown') controls.snapshotOverride.events.push({ id: 'unknown', seq: 20, at: '2026-11-14T14:01:00Z', type: 'usage/request', data: { request_id: 'two', scope: 'logical_request', status: 'failed' } });
      if (row.stats !== 'unknown') controls.snapshotOverride.context = { used_tokens: 2400, context_window: 10000, percent: 24, system_tokens: 800, tool_tokens: 600, message_tokens: 1000 };
      controls.modelCatalog = { current: { id: 'mock-a', model: 'Model A', 'context-window': 10000 }, providers: [{ id: 'mock-a', model: 'Model A', 'context-window': 10000 }] };
      controls.snapshotOverride.models = controls.modelCatalog;
      controls.contextStatus = controls.snapshotOverride.context;
      await page.goto(base);
      const input = page.locator('.session-view .composer textarea');
      await input.waitFor();
      await page.locator('.permission-trigger').waitFor();
      assert.equal(await page.locator('.desktop-preview-notice').count(), 1, 'Real Core Preview banner required');
      await input.focus();
      if (row.long) await input.fill(Array.from({ length: 40 }, (_, i) => `第${i + 1}行，检查输入框在窗口内的高度。`).join('\n'));
      await settleLayout(page);
      if (row.resize) { await page.setViewportSize({ width: 900, height: 480 }); await settleLayout(page); }
      if (row.expand) {
        const overview = page.locator('.session-view > .run-overview');
        const before = (await overview.boundingBox()).height;
        await page.locator('.compact-run-details > summary').click();
        await settleLayout(page);
        row.expansion = { before, after: (await overview.boundingBox()).height,
          open: await page.locator('.compact-run-details').evaluate(element => element.open) };
        assert.equal(row.expansion.open, true, 'Run details really expanded');
        assert(row.expansion.after > before, 'Expanded details occupy more height');
      }
      const dock = page.locator('.session-run-summary');
      const active = !!row.phase || !!row.approval;
      const contextBelow = await page.locator('.composer .context-control').count() === 0 &&
        (active ? await dock.locator('.context-control').count() === 0 : await dock.locator('.context-control').count() === 1);
      let statistics = true, details = true;
      if (row.stats) {
        const reading = await dock.innerText();
        statistics = /1 轮 1 步/.test(reading) && /1.1K tok/.test(reading) &&
          (row.stats === 'unknown' ? /已知/.test(reading) && /上下文未知/.test(reading) && !/缓存命中/.test(reading) : /缓存命中 80%/.test(reading) && /24%/.test(reading));
        if (statistics) {
          const usage = dock.locator('[data-composer-stat="usage"] button');
          await usage.focus(); await usage.press('Enter');
          await page.getByRole('dialog', { name: '会话用量', exact: true }).waitFor();
          details = /1,000/.test(await page.getByRole('dialog', { name: '会话用量', exact: true }).innerText());
          await page.keyboard.press('Escape');
          details = details && await usage.evaluate(el => el === document.activeElement);
          const context = dock.locator('.context-trigger'); await context.click();
          await page.getByRole('dialog', { name: '上下文占用', exact: true }).waitFor();
          await page.keyboard.press('Escape');
          details = details && await context.evaluate(el => el === document.activeElement);
        } else details = false;
      }
      await page.locator('.permission-trigger').click();
      const trustReading = await page.locator('.permission-menu').innerText();
      const reviewReachable = /管理项目信任/.test(trustReading) && /仍受权限和审批约束/.test(trustReading);
      await page.keyboard.press('Escape');
      await settleLayout(page);
      row.metrics = await measure(page);
      const m = row.metrics, b = m.boxes, card = b['.composer'], footer = b['.composer-footer'];
      const wrap = b['.composer-wrap'], summary = b['.session-run-summary'], textarea = b['.composer textarea'];
      row.assertions = {
        'main and session stay inside viewport': b['.main-panel'].bottom <= m.height + 1 && b['.session-view'].bottom <= m.height + 1,
        'composer has at least 28px below card': m.height - card.bottom >= 27,
        'summary is fully visible with bottom inset': summary.height >= 18 && summary.bottom <= m.height - 3 && summary.top >= card.bottom,
        'composer wrap stays in viewport': wrap.top >= b['.session-header'].bottom - 1 && wrap.bottom <= m.height + 1,
        'footer fully inside card': footer.top >= card.top && footer.bottom <= card.bottom + 1,
        'all footer buttons in viewport': m.buttons.length >= 3 && m.buttons.every(button => button.top >= 0 && button.bottom <= m.height - 8 && button.left >= 0 && button.right <= m.width + 1),
        'trusted notice in permission menu; restricted notice above card': row.trust === 'allow' ? !b['.composer-trust'] : b['.composer-trust']?.bottom <= card.top + 1,
        'context below card and absent during activity': contextBelow,
        'session statistics use durable records': statistics,
        'statistics keyboard details and focus return': details,
        'trust review remains reachable without mutation': reviewReachable,
        'no horizontal page overflow': m.documentWidth <= m.width,
        'empty placeholder cannot create scrollbar': row.long || textarea.overflowY === 'hidden',
        'long drafts remain scrollable': !row.long || textarea.scrollHeight <= textarea.clientHeight + 1 || textarea.overflowY === 'auto',
        'approval retained': !row.approval || (b['.approval-panel']?.height > 0 && b['.approval-panel'].top >= b['.session-header'].bottom - 1),
        'no mutation': !controls.rpcRequests.some(request => ['turn.submit', 'turn.follow-up', 'turn.steer', 'interaction.resolve', 'command.execute'].includes(request.method)),
      };
      if (row.mcp) {
        const calls = [];
        let servers = [];
        await page.route('**/rpc*', async route => {
          const { method, params } = route.request().postDataJSON();
          if (!method.startsWith('mcp.')) return route.fallback();
          calls.push({ method, params });
          if (method === 'mcp.add') servers.push(...params.servers.map(({ id, url }) =>
            ({ id, 'import-url': url, connected: false, 'on-demand': true, tools: [], selected: [] })));
          const server = servers.find(item => item.id === params.server);
          if (method === 'mcp.control' && params.action === 'connect') Object.assign(server, {
            connected: true, generation: 'first', tools: Array.from({ length: 20 }, (_, i) => `mcp__${server.id}__echo${i}`) });
          if (method === 'mcp.select') Object.assign(server, { selected: params.tools, generation: params.generation === 'first' ? 'next' : 'revoked' });
          await route.fulfill({ json: { ok: true, result: { servers, version: String(servers.length) } } });
        });
        await page.locator('button[title="插件（打开会话后可用）"]').click();
        const panel = page.locator('.mcp-panel');
        await panel.locator('summary').click();
        const button = name => panel.getByRole('button', { name, exact: true });
        const config = '[mcp_servers.a]\nurl = "https://one.example/mcp"\n[mcp_servers.b]\nurl = "https://two.example/mcp"';
        await panel.locator('textarea').fill(config + '\nhttp_headers = {Authorization="fixture"}');
        await button('预览配置').click();
        await panel.getByRole('alert').waitFor();
        assert.equal(await button('确认新增 2 台').count(), 0);
        await panel.locator('textarea').fill(config);
        await button('预览配置').click();
        await panel.getByText(/one.example/).waitFor();
        await button('取消').click();
        assert.equal(await button('确认新增 2 台').count(), 0);
        await panel.locator('textarea').fill(config);
        await button('预览配置').click();
        row.assertions['local MCP preview'] = calls.every(c => c.method === 'mcp.status') &&
          !JSON.stringify(controls.rpcRequests).includes('Authorization');
        await button('确认新增 2 台').click();
        await button('连接').first().waitFor();
        assert.deepEqual(calls.filter(c => c.method !== 'mcp.status'), [{ method: 'mcp.add', params: { version: '0',
          servers: [{ id: 'a', url: 'https://one.example/mcp' }, { id: 'b', url: 'https://two.example/mcp' }] } }]);
        await button('连接').first().click();
        for (const i of [1, 2, 19]) await panel.getByRole('checkbox', { name: `mcp__a__echo${i}`, exact: true }).check();
        await button('应用选择').click();
        await panel.getByText('已开放 3 / 20').waitFor();
        const delta = config.replace('two.example', 'other.example') + '\n[mcp_servers.c]\nurl = "https://three.example/mcp"';
        await panel.locator('textarea').fill(delta);
        await button('预览配置').click();
        await panel.getByText(/保持不变/).waitFor();
        await panel.getByText(/冲突，跳过/).waitFor();
        await button('取消').click();
        assert.equal(servers.length, 2);
        await panel.locator('textarea').fill(delta);
        await button('预览配置').click();
        await button('确认新增 1 台').click();
        await panel.getByText('当前服务器a, b, c').waitFor();
        assert.deepEqual(calls.at(-1).params, { version: '2', servers: [{ id: 'c', url: 'https://three.example/mcp' }] });
        row.assertions['incremental MCP preserves selection'] = servers[0].connected && servers[0].generation === 'next' &&
          await panel.locator('input:checked').count() === 3 && !servers[2].connected && !servers[2].selected.length;
        await button('撤销全部').click();
        await panel.getByText('已开放 0 / 20').waitFor();
        assert.deepEqual(calls.filter(c => c.method === 'mcp.select').map(c => c.params), [
          { server: 'a', generation: 'first', tools: ['mcp__a__echo1', 'mcp__a__echo2', 'mcp__a__echo19'] },
          { server: 'a', generation: 'next', tools: [] }]);
        row.assertions['explicit MCP exposure and revoke'] = await panel.locator('input:checked').count() === 0;
      }
      row.screenshot = `${row.id}.png`;
      await page.screenshot({ path: resolve(output, row.screenshot), fullPage: true, animations: 'disabled' });
      assert(Object.values(row.assertions).every(Boolean), 'Composer geometry assertions failed');
      row.status = 'PASS';
    } catch (error) {
      row.status = 'FAIL';
      row.error = String(error.stack || error);
      try {
        row.screenshot = `${row.id}-failure.png`;
        await page?.screenshot({ path: resolve(output, row.screenshot), fullPage: true, animations: 'disabled' });
      } catch (captureError) { row.screenshotError = String(captureError); }
    } finally {
      if (tracing) {
        try {
          if (row.status !== 'PASS') row.trace = `${row.id}-trace.zip`;
          await page.context().tracing.stop(row.trace ? { path: resolve(output, row.trace) } : {});
        } catch (error) { row.status = 'FAIL'; row.traceError = String(error); }
      }
      try { await page?.close(); } catch (error) { row.status = 'FAIL'; row.cleanupError = String(error); }
      row.finishedAt = new Date().toISOString();
      await save();
      console.log(JSON.stringify({ id: row.id, status: row.status,
        failed: Object.entries(row.assertions || {}).filter(([, pass]) => !pass).map(([name]) => name), error: row.error }));
    }
  }
  report.errors.push(...errors);
  assert(!interrupted, 'Run interrupted');
  const firstRun = report.cases.filter(row => row.id.startsWith('composer-first-model-') || row.id.startsWith('composer-provider-'));
  assert.equal(report.cases.length - firstRun.length, 41);
  assert.equal(firstRun.length, 6);
  assert(report.cases.every(row => row.status === 'PASS'), 'All 47 scenarios must pass');
  assert.deepEqual(report.errors, []);
  report.status = 'PASS';
} catch (error) { report.status = 'FAIL'; report.error = String(error.stack || error); }
finally {
  try { await browser?.close(); report.cleanup.browser = browser ? 'closed' : 'not-started'; }
  catch (error) { report.status = 'FAIL'; report.cleanup.browser = String(error); }
  if (interrupted) report.status = 'FAIL';
  report.interrupted = interrupted;
  report.finishedAt = new Date().toISOString();
  await save();
  process.off('SIGTERM', interrupt);
  process.off('SIGINT', interrupt);
  if (report.status !== 'PASS') process.exitCode = 1;
}
