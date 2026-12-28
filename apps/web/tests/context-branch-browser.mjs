import assert from 'node:assert/strict';

export async function checkContextBranch(page, controls, initial) {
  const history = { generation: 1, head: 6, before: 5, more: true, runs: [], jobs: [], calls: [], queues: [],
    totals: { turns: 1, calls: 1, steps: 1, durationMs: 0 } };
  controls.historyPage = { ...initial, history: { ...history, before: 1, more: false }, events: [
    { id: 'clear', seq: 1, type: 'session/clear', data: {} },
    { id: 'start', seq: 2, type: 'agent/run/start', data: { 'run-id': 'before' } },
    { id: 'original', seq: 3, type: 'tool/result', data: { content: 'HEAD hidden middle TAIL' } },
    { id: 'end', seq: 4, type: 'agent/run/end', data: { status: 'completed', 'run-id': 'before' } },
  ] };
  await page.evaluate(snapshot => window.sources.findLast(source => !source.closed).dispatchEvent(
    new MessageEvent('snapshot', { data: JSON.stringify({ snapshot, events: [] }) })), { ...initial, history, events: [
    { id: 'prune', seq: 5, type: 'context/prune', data: { version: 1, ranges: [{ 'result-id': 'original', start: 4, end: 19 }] } },
    { id: 'later', seq: 6, type: 'message', data: { message: { role: 'user', content: 'later' } } },
  ] });
  const prune = page.locator('[data-row-id="prune"]');
  await prune.getByText('模型上下文已精简 · 查看工具原文').click();
  await prune.getByText(/省略区间/).click();
  assert.equal(await page.locator('.turn-branch').count(), 0);
  await prune.getByRole('button', { name: '加载更早的工具记录' }).click();
  await prune.getByText('HEAD hidden middle TAIL').waitFor();
  await page.getByText('轮次操作').click();
  const button = page.getByRole('button', { name: '从这里分支' });
  let warning;
  page.once('dialog', dialog => { warning = dialog.message(); void dialog.dismiss(); });
  await button.click();
  assert.match(warning, /当前工作树.*不会回滚代码/);
  let sent;
  const workspace = new URLSearchParams(new URL(page.url()).hash.slice(1)).get('workspace');
  assert.ok(workspace);
  await page.route('**/api/sessions/A/fork*', route => {
    assert.equal(new URL(route.request().url()).searchParams.get('workspace'), workspace);
    sent = route.request().postDataJSON();
    return route.fulfill({ status: 400, json: { ok: false, error: { message: '轮次已失效' } } });
  });
  page.once('dialog', dialog => void dialog.accept());
  await button.click();
  await page.getByText('轮次已失效').first().waitFor();
  assert.deepEqual(sent.at, { session_id: 'A', generation: 1, seq: 4, id: 'end' });
  assert.equal(sent.destination, undefined);
}
