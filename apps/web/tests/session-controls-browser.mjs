import assert from 'node:assert/strict';

export async function setupControls(page, controls) {
  const job = { 'job-id': 'managed', description: 'Build', status: 'running' };
  controls.snapshotOverride.background_jobs = [job];
  controls.jobs = ['first', 'second', 'external'].map(id => ({
    id, label: 'Reviewer', provider: 'spawn', status: 'completed', 'run-id': id + '-run', continuable: id !== 'external',
  }));
  const calls = [];
  await page.route('**/rpc*', async route => {
    const { method, params } = route.request().postDataJSON();
    if (!['job.list', 'job.output', 'job.stop', 'subagent.followup'].includes(method)) return route.fallback();
    calls.push({ method, params });
    if (method === 'subagent.followup') {
      Object.assign(controls.jobs[1], { 'message-id': params.message_id, 'run-id': 'new-run', result: 'fresh evidence' });
      return route.abort();
    }
    const result = method === 'job.list' ? { manager_id: 'current', jobs: [job] }
      : method === 'job.stop' ? { status: 'cancelling' }
      : params.offset === undefined ? { output: '<img src=x>', offset: 8, 'next-offset': 19, 'discarded-chars': 8 }
      : { output: ' done', offset: 19, 'next-offset': 24, 'discarded-chars': 0 };
    await route.fulfill({ json: { ok: true, result } });
  });
  await page.route('**/operations/*', route => route.fulfill({ json: { ok: true,
    result: { status: 'completed', result: { accepted: true, message_id: controls.jobs[1]['message-id'] } } } }));
  return async check => {
    await page.getByRole('button', { name: '会话信息' }).click();
    const panel = page.getByRole('region', { name: '后台作业' });
    assert.equal(await panel.locator('pre').count(), 0);
    await panel.getByText('查看输出').click();
    await panel.getByText('刷新输出').click();
    await panel.getByText('<img src=x> done').waitFor();
    check('bounded text output', !await panel.locator('img').count() && calls.at(-1).params.offset === 19 &&
      await panel.getByText('前 8 个字符未显示').isVisible());
    page.once('dialog', dialog => dialog.dismiss());
    await panel.getByText('停止作业').click();
    assert.equal(calls.filter(c => c.method === 'job.stop').length, 0);
    page.once('dialog', dialog => dialog.accept());
    await panel.getByText('停止作业').click();
    await panel.getByText('已请求停止').waitFor();
    assert.deepEqual(calls.filter(c => c.method === 'job.stop').map(c => c.params),
      [{ manager_id: 'current', job_id: 'managed', confirmed: true }]);
    check('stop confirmed once', await panel.getByText('已请求停止').isDisabled());
    const children = page.locator('.details-panel .subagent-disclosure');
    await children.last().locator('summary').click();
    assert.equal(await children.last().locator('textarea').count(), 0);
    const child = children.nth(1);
    await child.locator('summary').click();
    await child.locator('textarea').fill('why?');
    await child.getByText('发送追问').click();
    await page.getByText('核对结果', { exact: true }).waitFor();
    const sent = calls.at(-1);
    check('direct child only', sent.method === 'subagent.followup' && sent.params.to === 'second' &&
      sent.params.run_id === 'second-run' && sent.params.message === 'why?');
    await page.reload();
    await page.getByText('核对结果', { exact: true }).click();
    await page.getByText('核对结果', { exact: true }).waitFor({ state: 'hidden' });
    await page.locator('.session-subagents-trigger').click();
    const restored = page.locator('.session-subagents .subagent-disclosure').nth(1);
    await restored.locator('summary').click();
    await restored.getByText('fresh evidence').waitFor();
    check('lost reply reconciled', (await restored.innerText()).includes(sent.params.message_id) &&
      calls.filter(c => c.method === 'subagent.followup').length === 1);
  };
}
