import { checkContextBranch } from "./context-branch-browser.mjs";
// Production DOM + deterministic worker protocol. Driven by headless-e2e.mjs.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setupControls } from './session-controls-browser.mjs';
import { transcriptSpecs } from './ui-cases.mjs';
import { recoveryEvents, checkRecovery } from './recovery-browser.mjs';
import { transcript, progress, answer, commandSummaries, summaryOutput } from './fixtures/transcript.mjs';

const output = resolve(process.env.QI_AGENT_BROWSER_ARTIFACTS);
await mkdir(output, { recursive: false });
const report = { status: 'RUNNING', engine: process.env.QI_AGENT_BROWSER_ENGINE || 'chromium', headless: true, suite: 'transcript',
  sourceSha: process.env.QI_AGENT_UI_SOURCE_SHA, invocationId: process.env.QI_AGENT_UI_INVOCATION_ID,
  runId: process.env.GITHUB_RUN_ID ?? null, runAttempt: process.env.GITHUB_RUN_ATTEMPT ?? null,
  scope: 'Core Preview production transcript; offline synthetic worker events', startedAt: new Date().toISOString(),
  cases: transcriptSpecs.map(spec => ({ ...spec, assertions: {}, status: 'NOT_RUN' })), errors: [], cleanup: {} };
const save = () => writeFile(resolve(output, 'result.json'), JSON.stringify(report, null, 2) + '\n');
await save();
let browser, interrupted = false;
const interrupt = () => { interrupted = true; void browser?.close().catch(error => report.errors.push(String(error))); };
process.on('SIGINT', interrupt); process.on('SIGTERM', interrupt);

async function expandTurn(page) {
  const toggle = page.locator('.turn-process-toggle');
  if (await toggle.count() && await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
}
async function expandGroups(page) {
  for (const toggle of await page.locator('.compact-step-toggle').all()) {
    if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
  }
}
// Record both phases before the original clear. The assertions below run first.
async function recordPhase(page, row, phase) {
  const selector = text => page.locator(text).filter({ hasText: '首条结果' });
  const screenshot = row.id + '-' + phase + '.png';
  (row.metrics ??= {})[phase] = {
    durable: await selector('.message-assistant:not(.is-streaming)').count(),
    preview: await selector('.is-streaming').count(),
    outcomes: await page.locator('.run-outcome').count(),
    screenshot,
  };
  await page.screenshot({ path: resolve(output, screenshot), fullPage: true, animations: 'disabled' });
}

async function notify(page, ...events) {
  await page.evaluate(events => {
    const source = window.sources.findLast(s => !s.closed && s.url.includes('/events?'));
    for (const [event, data] of events) source.dispatchEvent(new MessageEvent('worker', {
      data: JSON.stringify({ type: 'event', event, data }),
    }));
  }, events);
}

async function dispatch(page, events, phase = 'idle') {
  await page.evaluate(({ events, phase }) => {
    const source = window.sources.findLast(source => !source.closed);
    if (!source) throw new Error('No active worker stream');
    for (const event of events) source.dispatchEvent(new MessageEvent('worker', { data: JSON.stringify({
      type: 'event', event: event.type, event_id: event.id, seq: event.seq, durable: true, data: event.data,
    }) }));
    source.dispatchEvent(new MessageEvent('worker', { data: JSON.stringify({
      type: 'event', event: 'agent/state', data: { phase, revision: 3 },
    }) }));
  }, { events, phase });
}

try {
  const module = await import('./browser-fixture.mjs');
  browser = module.browser;
  const { fixture, snapshot, base, errors, settle } = module;
  report.browserVersion = browser.version();
  for (const row of report.cases) {
    if (interrupted) break;
    row.status = 'RUNNING'; row.startedAt = new Date().toISOString();
    let page, tracing = false;
    const check = (name, value) => {
      row.assertions[name] = value === true;
      assert.equal(value, true, name);
    };
    try {
      let controls;
      ({ page, controls } = await fixture(0, { viewport: { width: row.width, height: row.height },
        reducedMotion: 'reduce', serviceWorkers: 'block' }));
      page.setDefaultTimeout(7000);
      await page.context().tracing.start({ screenshots: true, snapshots: true, sources: false }); tracing = true;
      await page.routeWebSocket('**/*', socket => { errors.push('Unexpected WebSocket'); socket.close(); });
      await page.route('**/*', async route => {
        if (new URL(route.request().url()).origin !== base) { errors.push('External request blocked'); await route.abort(); }
        else await route.fallback();
      });
      await page.addInitScript(mode => {
        if (window !== window.top) return;
        localStorage.setItem('qi-agent.web-preferences.v1', JSON.stringify({ locale: 'zh' }));
        if (mode) localStorage.setItem('qi-agent.transcript-view', mode);
        else localStorage.removeItem('qi-agent.transcript-view');
      }, row.mode);
      const active = row.kind === 'default' || row.kind === 'focus' || row.live === true;
      const events = recoveryEvents(row.kind, module.workspaceId) ?? transcript({ active, summaries: row.kind === 'summary', failure: row.kind === 'failure', extraCalls: row.kind === 'scroll' ? 24 : 0 });
      controls.snapshotOverride = { ...snapshot('A', 0), events, cursor: { generation: 1, sequence: events.length },
        state: { phase: active ? 'tool' : 'idle', revision: 2 } };
      const testControls = row.kind === 'controls' && await setupControls(page, controls);
      if (row.kind === 'paged-recovery') {
        const data = { id: 'q', kind: 'follow-up', message: 'draft from earlier run' };
        const job = { 'job-id': 'job-123456', description: 'Build', 'session-id': 'A' };
        const history = { generation: 1, origin: { id: 'clear', seq: 1 }, head: 4, before: 4, more: true,
          runs: [], calls: [], queues: [{ event_id: 'add', seq: 3, id: 'q', state: 'pending' }],
          jobs: [{ ...job, event_id: 'job', seq: 2 }], totals: { turns: 0, calls: 0, steps: 0, durationMs: 0 } };
        controls.snapshotOverride = { ...snapshot('A', 0), history, state: { phase: 'idle' },
          events: [{ id: 'discard', seq: 4, type: 'queue/discarded', data }] };
        controls.historyPage = { ...snapshot('A', 0), events: [
          { id: 'clear', seq: 1, type: 'session/clear', data: {} },
          { id: 'job', seq: 2, type: 'job/started', data: job },
          { id: 'add', seq: 3, type: 'queue/added', data }],
          history: { ...history, before: 1, more: false, jobs: [], queues: [] } };
      }
      if (['resend', 'paged-recovery'].includes(row.kind)) {
        controls.snapshotOverride.trust = { configured: true, decision: 'allow', 'explicit?': true };
        controls.trustStates = { A: controls.snapshotOverride.trust };
      }
      if (row.kind === 'instructions') {
        controls.snapshotOverride = { ...snapshot('A', 0), events: [
          { id: 'old', seq: 1, type: 'context/snapshot', data: { content: 'Initial rules' } },
          { id: 'first', seq: 2, type: 'context/changes', data: { step: 1, added: ['optional'], changed: ['append'],
            versions: { append: 'a'.repeat(24) } } },
        ] };
      }
      if (row.kind === 'review') {
        const full = snapshot('A', 400);
        const history = { generation: 0, head: 400, before: 201, more: true, runs: [], calls: [], queues: [], jobs: [],
          totals: { turns: 100, calls: 0, steps: 0, durationMs: 0 } };
        controls.snapshotOverride = { ...full, history, events: full.events.slice(200) };
        controls.historyPage = { ...full, history: { ...history, before: 1, more: false }, events: full.events.slice(0,200) };
        let count = 0;
        controls.queries = [];
        await page.route('**/api/session-review', async route => {
          const { workspaceId, query } = route.request().postDataJSON();
          const item = { workspaceId, sessionId: 'A', name: '会话A', generation: 0, eventId: 'A-21', seq: 22 };
          if (query) controls.queries.push(query);
          const items = query ? [{ ...item, state: 'assistant', excerpt: query }] : count++ ? [] : [{...item, state:'offline'}];
          await route.fulfill({ json: { ok: true, result: { items, next: null, incomplete: Boolean(query) } } });
        });
      }
      if (row.kind === 'history') {
        const full = snapshot('A', 10000);
        full.events.forEach(event => { event.data.message.content = 'x'.repeat(180); });
        const pageAt = end => ({ ...full, events: full.events.slice(end - 200, end), history: {
          generation: 0, head: 10000, before: end - 199, more: true, runs: [], calls: [], queues: [], jobs: [],
          totals: { turns: (end - 200) / 2, calls: 0, steps: 0, durationMs: 0 },
        } });
        controls.snapshotOverride = full;
        await page.goto(base);
        await page.locator('[data-row-id="A-9999"]').waitFor();
        row.metrics = { fullMs: await page.evaluate(() => performance.now()), fullBytes: Buffer.byteLength(JSON.stringify(full)) };
        controls.historyPage = pageAt(9800);
        controls.snapshotOverride = pageAt(10000);
        row.metrics.pagedBytes = Buffer.byteLength(JSON.stringify(controls.snapshotOverride));
      }
      await page.goto(base);
      const firstScreen = row.kind === 'history' ? await page.locator('[data-row-id="A-9999"]').evaluate(() => performance.now()) : 0;
      const header = page.locator('.session-header-title');
      if (testControls) await header.locator('.session-subagents-trigger').waitFor();
      await header.getByRole('button', { name: '会话A', exact: true }).waitFor();
      await page.locator('.virtualized-timeline').waitFor();
      await page.evaluate(() => document.fonts.ready);
      await settle(page);

      if (testControls) {
        await testControls(check);
        controls.jobs = [];
        await dispatch(page, [{ id: 'clear-children', seq: events.length + 1, type: 'session/clear', data: {} }]);
        await page.locator('.session-subagents-trigger').waitFor({ state: 'detached' });
        assert.equal(await page.getByText('fresh evidence').count(), 0);
      }
      else if (['draft', 'interruption', 'resend'].includes(row.kind)) {
        await checkRecovery({ page, controls, kind: row.kind, check, dispatch, module,
          checkModelSettings: row.id === 'opt3-transcript-interruption-320' });
      } else if (row.kind === 'paged-recovery') {
        const restore = page.getByRole('button', { name: '恢复到草稿' });
        const resend = page.getByRole('button', { name: '原样重送' });
        const input = page.locator('.composer-editor textarea');
        const withheld = !await resend.count();
        await restore.click();
        check('discard restores across boundary', await input.inputValue() === 'draft from earlier run');
        await page.getByRole('button', { name: '会话信息' }).click();
        const panel = page.getByRole('region', { name: '后台作业' });
        await panel.getByText('Build').waitFor();
        check('lost job stays unknown', await panel.getByText('未知').count() === 1);
        await page.getByRole('button', { name: '关闭详情' }).click();
        await page.locator('.history-before').click();
        await resend.waitFor();
        check('resend needs both facts', withheld && await resend.count() === 1 && !controls.submissions.length);
        await dispatch(page, [{ id: 'next', seq: 5, type: 'session/clear', data: {} }]);
        await restore.waitFor({ state: 'hidden' });
        check('clear retires actions', !await resend.count() && !controls.submissions.length);
      } else if (row.kind === 'instructions') {
        const initial = controls.snapshotOverride;
        const second = { id: 'second', seq: 3, type: 'context/changes', data: { step: 2, removed: ['optional', 'sk-test-DO-NOT-RECORD', 'mcp__local__sk-test-DO-NOT-RECORD'],
          changed: ['append'], versions: { append: 'b'.repeat(24) } } };
        const details = page.locator('[data-row-id="second"] details');
        await dispatch(page, [second]);
        await details.locator('summary').click();
        await details.locator('code').waitFor();
        const text = await details.innerText();
        check('step two live', text.includes('追加指令') && text.includes('移除工具 · optional') && text.includes('b'.repeat(24)));
        const history = { generation: 0, head: 3, before: 3, more: true, runs: [], jobs: [], calls: [], queues: [],
          totals: { turns: 0, calls: 0, steps: 0, durationMs: 0 } };
        controls.historyPage = { ...initial, history: { ...history, before: 1, more: false } };
        await page.evaluate(snapshot => window.sources.findLast(source => !source.closed).dispatchEvent(
          new MessageEvent('snapshot', { data: JSON.stringify({ snapshot, events: [] }) })),
          { ...initial, events: [second], history });
        await page.locator('.history-before').waitFor();
        check('same after reset', await details.innerText() === text);
        await page.locator('.history-before').click();
        await page.locator('[data-row-id="first"]').waitFor();
        check('same across pages', await details.innerText() === text);
        await page.locator('[data-row-id="old"] summary').click();
        check('legacy gap', (await page.locator('[data-row-id="old"]').innerText()).includes('缺少逐步来源'));
        check('no credential text', !(await page.locator('body').textContent()).includes('sk-test-DO-NOT-RECORD'));
        await checkContextBranch(page, controls, initial);
      } else if (row.kind === 'review') {
        const panel = page.locator('.session-review');
        await panel.getByText('待处理', { exact:true }).click();
        await panel.locator('.review-result').waitFor();
        check('offline status', (await panel.innerText()).includes('离线'));
        await panel.getByText('刷新列表').click();
        await panel.getByText('暂无待处理事项').waitFor();
        check('empty after refresh', await panel.locator('.review-result').count() === 0);
        await panel.getByText('正文搜索').click();
        await panel.locator('input').fill('A-controlled-message-21');
        check('explicit search', controls.queries.length === 0);
        await panel.locator('input').press('Enter');
        await panel.getByText('部分会话历史无法核实，已从结果中排除。').waitFor();
        await panel.locator('.review-result').click();
        const hit = page.locator('[data-located][data-row-id="A-21"]');
        await hit.waitFor();
        await settle(page);
        const rect = await hit.boundingBox(), view = await page.locator('.timeline').boundingBox();
        check('early message visible', rect.y >= view.y && rect.y < view.y + view.height && controls.queries.length === 1);
      } else if (row.kind === 'history') {
        await page.locator('[data-row-id="A-9999"]').waitFor();
        row.metrics.pagedMs = firstScreen;
        check('bounded first screen', await page.locator('.virtualized-timeline').getAttribute('data-total-rows') === '200');
        await page.locator('.timeline').evaluate(el => { el.scrollTop = 0; });
        await settle(page);
        const anchor = page.locator('[data-row-id="A-9800"]');
        await page.locator('[data-window-start="0"]').waitFor();
        await settle(page);
        const top = (await anchor.boundingBox()).y;
        await page.locator('.history-before').click();
        await page.locator('[data-total-rows="400"]:not([data-window-start="0"])').waitFor();
        await settle(page);
        const request = controls.rpcRequests.find(item => item.method === 'session.events');
        check('cursor requested', request?.params.before === 9801 && request.params.limit === 200 && request.params.generation === 0);
        row.metrics.drift = Math.abs((await anchor.boundingBox()).y - top);
        check('stable anchor', row.metrics.drift <= 8);
      } else if (row.kind === 'git') {
        const ids = ['a', 'b', 'c'].map(c => c.repeat(40));
        let generation = 0, github = 0;
        await page.route('**/git-review-display', async route => {
          assert.equal(route.request().method(), 'POST');
          const { nonce, watch, authorization, session } = route.request().postDataJSON();
          assert.equal(session, 'A');
          assert.equal(watch, 'fixture-watch');
          assert.equal(nonce, 'fixture-confirmation');
          assert.equal(authorization, 'local');
          await route.fulfill({ status: 202, json: { ok: true } });
          await page.evaluate(data => {
            const stream = window.sources.findLast(s => !s.closed && s.url.includes('/git-review-events?'));
            stream?.dispatchEvent(new MessageEvent('display', { data: JSON.stringify(data) }));
          }, { id: watch, nonce, authorization });
        });
        await page.route('**/git-review?*', async route => {
          const params = new URL(route.request().url()).searchParams;
          assert.equal(route.request().method(), 'GET');
          assert.equal(params.get('session'), 'A');
          const base = params.get('base'), head = params.get('head'), page = Number(params.get('page'));
          if (params.has('authorization')) {
            assert.equal(params.get('authorization'), 'local');
            assert.equal(params.get('watch'), 'fixture-watch');
            return route.fulfill({ json: { ok: true, result: { authorized: true, authorization: 'local', nonce: 'fixture-confirmation' } } });
          }
          if (params.has('pr')) {
            assert.equal(params.get('pr'), '7');
            assert.equal(params.get('repository'), 'fixture/repo');
            github++;
            if (github === 4) return route.fulfill({ status: 403, json: { ok: false, error: { message: '授权已撤销' } } });
            const discussion = { authorization: 'local', repository: 'fixture/repo', number: 7, title: 'Review title', base: ids[0], head: ids[1],
              unavailable: github === 3, comments: github !== 1 ? [] : [
                { path: 'readme.md', side: 'RIGHT', line: 1, body: 'current comment', stale: false },
                { path: 'readme.md', side: 'RIGHT', line: 1, body: 'old comment', stale: true }] };
            return route.fulfill({ json: { ok: true, result: { discussion } } });
          }
          const result = !base ? { candidate: { id: 'coding-fixture', base: ids[0] }, commits: ids.slice(0, generation ? 3 : 2).reverse().map(id => ({ id, subject: 'fixture' })) }
            : { base, head, page, pages: 2, total: 21, omitted: 0,
              files: [{ path: page ? 'image.bin' : 'readme.md', index: page * 20, status: 'A' }],
              detail: params.has('file') ? { index: page * 20, binary: !!page, diff: page ? '' : github ? '@@ -0,0 +1 @@\n+fixture-line' : '+fixture-line' } : undefined };
          await route.fulfill({ json: { ok: true, result } });
        });
        await page.keyboard.press('Alt+Shift+KeyF');
        await page.getByRole('button', { name: '提交对比' }).click();
        const panel = page.locator('.git-review');
        const from = panel.getByRole('combobox', { name: '基准提交' });
        const to = panel.getByRole('combobox', { name: '目标提交' });
        await panel.locator('.git-file').waitFor();
        check('two commit selectors', await from.inputValue() === ids[0] && await to.inputValue() === ids[1]);
        await panel.locator('.git-file').click();
        check('patch visible', await panel.locator('pre').innerText() === '+fixture-line');
        const recheck = panel.getByRole('checkbox', { name: '展示前再向 GitHub 只读核对一次权限和提交', exact: true });
        assert.equal(await recheck.isChecked(), false);
        assert.match(await panel.locator('.git-discussion p[id]').innerText(), /多读一次 PR 元数据.*不会在后台轮询.*15 秒.*短暂显示/);
        await panel.getByRole('checkbox', { name: '已审阅 readme.md', exact: true }).check();
        generation++;
        await page.locator('.workspace-tabs').getByText('刷新').click();
        await panel.getByText('已审阅 0 / 21').waitFor();
        const fresh = await to.inputValue() === ids[2] && !await panel.getByRole('checkbox', { name: '已审阅 readme.md', exact: true }).isChecked();
        await from.selectOption(ids[0]);
        await to.selectOption(ids[1]);
        await panel.getByText('已审阅 1 / 21').waitFor();
        check('progress scoped to pair', fresh && await panel.getByRole('checkbox', { name: '已审阅 readme.md', exact: true }).isChecked());
        await panel.getByText('下一页').click();
        await panel.getByText(/image.bin/).click();
        await panel.getByText('二进制文件').waitFor();
        check('pagination and binary', await panel.getByText('上一页').isEnabled() &&
          await panel.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
        check('candidate identity', github === 0 && (await panel.innerText()).includes('coding-fixture'));
        await panel.getByLabel('GitHub 仓库').fill('fixture/repo');
        await panel.getByLabel('PR 编号').fill('7');
        const load = panel.getByRole('button', { name: '读取 PR 讨论' });
        await load.click();
        await panel.getByText('Review title', { exact: true }).waitFor();
        await panel.getByText(/readme.md/).first().waitFor();
        await panel.locator('.git-file').click();
        await panel.locator('.git-inline').waitFor();
        check('manual line discussion', github === 1 && await panel.locator('.git-inline').count() === 1 &&
          (await panel.locator('.git-inline').innerText()).includes('current comment') &&
          (await panel.innerText()).includes('已过期') && (await panel.innerText()).includes('old comment'));
        await page.evaluate(() => window.sources.findLast(s => !s.closed && s.url.includes('/git-review-events?'))
          .dispatchEvent(new Event('error')));
        await panel.getByRole('alert').waitFor();
        assert.equal(await panel.locator('.git-inline').count(), 0);
        assert.equal(await panel.getByText('Review title', { exact:true }).count(), 0);
        await load.click();
        await panel.getByText('没有可显示的行评论').waitFor();
        await load.click();
        await panel.getByText(/本地提交对象不可用/).waitFor();
        await load.click();
        await panel.getByText(/授权已撤销/).waitFor();
        check('missing objects and revoked', github === 4 && !(await panel.innerText()).includes('Review title') &&
          !await panel.locator('.git-inline').count());
      } else if (row.kind === 'jobs') {
        await page.getByRole('button', { name: '会话信息' }).click();
        const panel = page.getByRole('region', { name: '后台作业' });
        const a = { 'job-id': 'abcde1234', 'session-id': 'A', description: '检查项目', command: 'PRIVATE' };
        const b = { 'job-id': '123456789', 'session-id': 'A', command: 'PRIVATE' };
        await dispatch(page, [['job/started', a], ['job/completed', { ...b, status: 'cancelled' }],
          ['job/started', b], ['job/completed', { ...a, status: 'completed' }],
          ['job/completed', { ...a, status: 'completed' }]].map(([type, data], i) =>
          ({ id: 'job' + i, seq: events.length + i + 1, type, data })), 'tool');
        await panel.getByText('已取消').waitFor();
        // WebKit can report a visible child while the drawer still has empty
        // rendered text. Wait for both receipts before checking their pairing.
        await panel.getByText('已完成', { exact: true }).waitFor();
        await page.waitForFunction(node => node.innerText.length > 0, await panel.elementHandle());
        check('only background jobs', await panel.locator('dt').count() === 2);
        check('terminal receipts retained', /检查项目\s*已完成/.test(await panel.innerText()) &&
          /12345678\s*已取消/.test(await panel.innerText()));
        check('commands hidden', !(await panel.innerHTML()).includes('PRIVATE'));
      } else if (row.kind === 'summary') {
        await expandTurn(page); await expandGroups(page);
        const commands = page.locator('[data-tool-call="bash"] .tool-batch-row');
        const targets = commands.locator('.tool-target');
        const labels = await targets.allTextContents();
        check('natural language summaries', labels.length === 3 && labels[0] === '列出三个库存 来源文件' && labels[1] === '计算库存与收入并写入汇总');
        check('no raw command in collapsed rows or tooltips', await commands.evaluateAll(nodes => nodes.every(node =>
          !/RAW_COMMAND|python3|printf/.test(node.textContent + ' ' + [...node.querySelectorAll('[title]')].map(el => el.title).join(' ')))));
        check('legacy command has neutral fallback', labels[2] === '执行 Shell 命令');
        check('raw output hidden until disclosure', await page.locator('.tool-details').count() === 0 &&
          !(await page.locator('body').innerText()).includes('RAW_OUTPUT_LIST'));
        await commands.first().focus(); await page.keyboard.press('Enter');
        const detail = page.locator('[data-tool-call="bash"]').first().locator('.tool-details');
        await detail.waitFor();
        const args = JSON.parse(await detail.locator('pre').nth(0).innerText());
        check('keyboard reveals exact command and output', args.command === commandSummaries[0].command &&
          args.description === commandSummaries[0].description && await detail.locator('pre').nth(1).innerText() === summaryOutput);
        await page.keyboard.press('Enter');
        check('collapse hides raw details', await page.locator('.tool-details').count() === 0 &&
          !(await page.locator('body').innerText()).includes('RAW_OUTPUT_LIST'));
        await page.reload(); await page.locator('.virtualized-timeline').waitFor(); await settle(page);
        await expandTurn(page); await expandGroups(page);
        check('summaries survive reload', JSON.stringify(await targets.allTextContents()) === JSON.stringify(labels) &&
          await page.locator('.tool-details').count() === 0);
      } else if (row.kind === 'density') {
        const replies = page.locator('.message-assistant');
        check('all replies retained once', await replies.filter({ hasText: progress }).count() === 1 &&
          await replies.filter({ hasText: answer }).count() === 1);
        if (row.mode !== 'verbose') { await expandTurn(page); await expandGroups(page); }
        check('all seven calls accessible once', await page.locator('.tool-batch-row').count() === 7);
        row.metrics = await page.locator('.tool-batch-row').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().height));
        // Desktop density is exactly 24px; narrow screens may wrap to 36px.
        check('dense tool rows', row.metrics.every(height => height >= 24 && height <= (row.width === 1440 ? 25 : 36)));
        const panels = await page.locator('.process-body').evaluateAll(nodes => nodes.map(node => ({
          height: node.clientHeight, cap: Math.min(400, innerHeight / 2),
        })));
        check('bounded process panels', (row.mode === 'verbose' || panels.length === 2) && panels.every(panel => panel.height <= panel.cap));
        const tool = page.locator('.tool-batch-row').first();
        await tool.focus(); await page.keyboard.press('Enter'); await page.locator('.tool-details').first().waitFor();
        check('keyboard disclosure', await tool.getAttribute('aria-expanded') === 'true' &&
          (await page.locator('.tool-details').first().innerText()).includes('inventory.csv'));
        if (row.mode !== 'verbose') {
          const header = page.locator('.compact-step-toggle').first();
          await header.click(); await header.click();
        }
        check('tool details retained on group reopen', await tool.getAttribute('aria-expanded') === 'true');
      } else if (row.kind === 'default') {
        check('default detailed', await page.locator('.virtualized-timeline').getAttribute('data-transcript-view') === 'detailed');
        check('live process flat', await page.locator('.process-group').count() === 0);
        check('all seven calls accessible once', await page.locator('.tool-batch-row').count() === 7);
        const partial = (revision, content) => ['agent/state', { phase: 'model', revision,
          'run-id': 'ui-run', 'partial-assistant': content }];
        const input = page.locator('.composer-editor textarea');
        await input.fill('保留草稿');
        await notify(page, partial(4, '最新预览'), partial(3, '迟到的预览'));
        await page.getByText('最新预览', { exact: true }).waitFor();
        assert.equal(await page.getByText('迟到的预览').count(), 0);
        assert(await input.evaluate(node => node === document.activeElement));
        await notify(page, partial(5, '审批前'), ['interaction/request', {
          id: 'gate', revision: 1, title: '待确认', message: '浏览器测试', items: [{ value: 'allow', label: '允许' }],
        }]);
        await page.locator('.approval-panel').waitFor();
        await notify(page, ['interaction/resolved', { id: 'gate', revision: 2 }], partial(6, '错误前'),
          ['remote/run-result', { ok: false, error: { message: '模拟请求失败' } }]);
        await page.locator('.timeline .inline-error').filter({ hasText: '模拟请求失败' }).waitFor();
        if (row.id === 'opt3-transcript-default-live') {
          // A worker can persist the answer before the final idle state or run outcome arrives.
          await notify(page, partial(7, '首条结果'));
          await page.locator('.is-streaming').filter({ hasText: '首条结果' }).waitFor();
          await dispatch(page, [
            { id: 'start8', seq: events.length + 1, type: 'step/start', data: { step: 8 } },
            { id: 'reply8', seq: events.length + 2, type: 'message', data: {
              'run-id': 'ui-run', step: 8, message: { role: 'assistant', content: '首条结果' } } },
          ]);
          await page.locator('.message-assistant:not(.is-streaming)').filter({ hasText: '首条结果' }).waitFor();
          await settle(page);
          check('durable answer replaces preview before the terminal', await page.getByText('首条结果', { exact: true }).count() === 1);
          await recordPhase(page, row, 'persisted');
          await dispatch(page, [{ id: 'start9', seq: events.length + 3, type: 'step/start', data: { step: 9 } }]);
          await notify(page, partial(8, '首条结果')); await settle(page);
          check('next step can stream the same text', await page.locator('.is-streaming').filter({ hasText: '首条结果' }).count() === 1);
          await recordPhase(page, row, 'next-step');
          await dispatch(page, [{ id: 'clear-stream', seq: events.length + 4, type: 'session/clear', data: {} }]);
        } else {
          await dispatch(page, [{ id: 'clear-stream', seq: events.length + 1, type: 'session/clear', data: {} }]);
        }
        await settle(page);
        assert.equal(await page.locator('[data-row-id="__live-stream__"]').count(), 0, 'clear cancels pending text');
        assert.equal(await input.inputValue(), '保留草稿');
      } else if (row.kind === 'failure') {
        check('failure retained in turn', /1 失败/.test(await page.locator('.turn-process-toggle').innerText()));
        await expandTurn(page);
        const failed = page.locator('.process-group.is-error');
        check('failure retained in group', await failed.count() === 1 && /exit 127/.test(await failed.innerText()));
        await expandGroups(page);
        check('failed command visible', await page.locator('.tool-item-status.failed').count() === 1 &&
          /exit 127/.test(await page.locator('.tool-failure').innerText()) &&
          !(await page.locator('body').innerText()).includes('python: command not found'));
        await page.locator('[data-tool-call="bash"]').filter({ has: page.locator('.tool-item-status.failed') }).locator('.tool-batch-row').click();
        check('failed raw output in details', /python: command not found/.test(await page.locator('.tool-details').innerText()));
        check('all eight calls accessible once', await page.locator('.tool-batch-row').count() === 8);
        check('success does not erase failure', await page.locator('.message-assistant').filter({ hasText: answer }).count() === 1 &&
          /1 失败/.test(await page.locator('.turn-process-toggle').innerText()));
      } else if (row.kind === 'focus') {
        const tool = page.locator('.tool-batch-row').last();
        await tool.focus(); const handle = await tool.elementHandle();
        const partial = revision => ['agent/state', { phase: 'model', revision, 'run-id': 'ui-run',
          'partial-assistant': '临时正文' + revision, 'partial-reasoning': '临时思考' }];
        await notify(page, partial(4));
        await page.getByText('临时正文4', { exact: true }).waitFor();
        assert(await handle.evaluate(node => node === document.activeElement));
        const completed = transcript();
        await notify(page, partial(5));
        // dispatch's revision 3 is stale. The durable terminal alone retires the tail.
        await dispatch(page, completed.slice(events.length));
        await page.locator('.run-outcome').waitFor(); await settle(page);
        assert.equal(await page.getByText(/临时正文/).count(), 0, 'terminal retires the pending frame');
        assert.equal(await page.locator('.message-assistant').filter({ hasText: answer }).count(), 1);
        await notify(page, ['agent/state', { phase: 'idle', revision: 6 }]);
        await settle(page);
        check('focused control survives settlement', await handle.evaluate(node => node.isConnected && node === document.activeElement));
        await page.keyboard.press('Enter'); await page.locator('.tool-details').waitFor();
        const outer = page.locator('.turn-process-toggle'); await outer.click(); await outer.click();
        check('outer collapse resets details', await page.locator('.tool-details').count() === 0);
        const header = page.locator('.compact-step-toggle').last(); await header.focus();
        const headerHandle = await header.elementHandle(); await settle(page);
        check('group header keeps focus', await headerHandle.evaluate(node => node.isConnected && node === document.activeElement));
        await page.keyboard.press('Enter'); await page.locator('.tool-batch-row').last().click();
        check('reopened details accessible', /VERIFIED/.test(await page.locator('.tool-details').innerText()));
      } else if (row.kind === 'scroll') {
        await expandTurn(page); await expandGroups(page);
        const panel = page.locator('.process-body').last();
        row.metrics = await panel.evaluate(node => ({ height: node.clientHeight, scroll: node.scrollHeight,
          overflow: getComputedStyle(node).overflowY, cap: Math.min(400, innerHeight / 2) }));
        check('overflowing group is scrollable', row.metrics.scroll > row.metrics.height && row.metrics.overflow === 'auto');
        check('panel capped at half viewport', row.metrics.height <= row.metrics.cap);
        await page.locator('.tool-batch-row').last().click();
        check('last tool reachable', /VERIFIED/.test(await page.locator('.tool-details').innerText()));
      }
      check('no horizontal overflow', await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      check(testControls ? 'no unrelated mutation' : 'no runtime mutation', controls.rpcRequests.every(request => ['job.list', 'trust.status', 'runtime.status', 'plugins.ui-slots',
        'plugins.list', 'subagent.status', 'policy.status', 'context.status', 'model.list', 'session.snapshot', 'session.events'].includes(request.method)));
      row.screenshot = `${row.id}.png`;
      await page.screenshot({ path: resolve(output, row.screenshot), fullPage: true, animations: 'disabled' });
      row.status = 'PASS';
    } catch (error) {
      row.status = 'FAIL'; row.error = String(error.stack || error);
      try { row.screenshot = `${row.id}-failure.png`; await page?.screenshot({ path: resolve(output, row.screenshot), fullPage: true }); }
      catch (error) { row.screenshotError = String(error); }
    } finally {
      if (tracing) {
        try {
          if (row.status !== 'PASS') row.trace = `${row.id}-trace.zip`;
          await page.context().tracing.stop(row.trace ? { path: resolve(output, row.trace) } : {});
        } catch (error) { row.status = 'FAIL'; row.traceError = String(error); }
      }
      try { await page?.close(); } catch (error) { row.status = 'FAIL'; row.cleanupError = String(error); }
      row.finishedAt = new Date().toISOString(); await save();
      console.log(JSON.stringify({ id: row.id, status: row.status, error: row.error }));
    }
  }
  report.errors.push(...errors);
  assert(!interrupted && report.cases.every(row => row.status === 'PASS'), 'All transcript cases must pass');
  assert.deepEqual(report.errors, []);
  report.status = 'PASS';
} catch (error) { report.status = 'FAIL'; report.error = String(error.stack || error); }
finally {
  try { await browser?.close(); report.cleanup.browser = browser ? 'closed' : 'not-started'; }
  catch (error) { report.status = 'FAIL'; report.cleanup.browser = String(error); }
  report.interrupted = interrupted;
  if (interrupted) report.status = 'FAIL';
  report.finishedAt = new Date().toISOString(); await save();
  process.off('SIGINT', interrupt); process.off('SIGTERM', interrupt);
  if (report.status !== 'PASS') process.exitCode = 1;
}
