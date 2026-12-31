export function recoveryEvents(kind, workspaceId) {
  if (!['draft', 'interruption', 'resend'].includes(kind)) return null;
  const events = [];
  const emit = (type, data) => {
    const seq = events.length + 1;
    events.push({ type, data, seq, id: 'review-' + seq, at: '2026-11-14T00:00:00Z' });
  };
  const run = { 'run-id': 'interrupted' };
  emit('agent/run/start', run);
  if (kind === 'resend') {
    for (const id of ['q', 'steer', 'unknown']) {
      const item = { id, kind: id === 'steer' ? 'steer' : 'follow-up', message: 'same' };
      emit('queue/added', item);
      if (id !== 'unknown') emit('queue/discarded', { ...item, reason: 'aborted' });
    }
  } else if (kind === 'draft') {
    const message = [{ type: 'text', text: 'same' },
      { type: 'attachment', workspaceId, name: 'note.txt', id: 'file-12345', mime: 'text/plain', size: 2 }];
    for (const id of ['a', 'b', 'c']) emit('queue/added', { id, message, kind: 'follow-up' });
    emit('message', { message: { role: 'user', content: message } });
    emit('queue/consumed', { id: 'a' });
    emit('queue/discarded', { id: 'b', message, reason: 'aborted' });
  } else {
    const scope = { ...run, session_id: 'A', step: 1 };
    const calls = ['saved', 'pending'].map(id => ({ id, function: { name: 'probe', arguments: '{}' } }));
    emit('step/start', { step: 1 });
    emit('message', { ...scope, message: { role: 'assistant', tool_calls: calls } });
    for (const { id } of calls) {
      const data = { ...scope, 'assistant-event-id': 'review-3', 'call-id': id, name: 'probe' };
      emit('tool/call', data);
      emit('tool/start', data);
      emit('tool/result', { ...data, ...(id === 'saved' ? { ok: true, content: 'ORIGINAL_RECEIPT' }
        : { ok: false, content: 'unknown', details: { uncertain: true, 'execution-state': 'unknown' } }) });
    }
  }
  emit('agent/run/end', { ...run, status: 'uncertain', reason: 'restored' });
  if (kind === 'interruption') {
    emit('agent/run/start', { 'run-id': 'later' });
    emit('agent/run/end', { 'run-id': 'later', status: 'failed', reason: 'provider-error' });
  }
  return events;
}

export async function checkRecovery({ page, controls, kind, check, dispatch, module, checkModelSettings }) {
  if (kind === 'resend') {
    const button = page.getByRole('button', { name: '原样重送' });
    const input = page.locator('.composer-editor textarea');
    await button.waitFor();
    check('only discarded follow-up eligible', await button.count() === 1
      && await page.locator('[data-row-id="queue:q"]').getByText('原样重送').count() === 1);
    await input.fill('draft');
    let confirmed = false;
    page.once('dialog', async dialog => { confirmed = dialog.type() === 'confirm'; await dialog.dismiss(); });
    await button.click();
    check('cancel preserves draft', confirmed && await input.inputValue() === 'draft' && !controls.submissions.length);
    const events = controls.snapshotOverride.events;
    const data = { 'run-id': 'accepted', resend: { session_id: 'A', generation: 'initial', queue_id: 'q', request_id: 'r', confirmed: true } };
    events.push({ type: 'queue/resend-pending', data, seq: 10, id: 'claim' });
    await page.reload();
    await page.getByRole('button', { name: '重送待核对，刷新记录' }).waitFor();
    check('orphan disables resend', !await button.count());
    events.push({ type: 'agent/run/start', data, seq: 11, id: 'start' });
    await page.reload();
    await page.getByText('重送已接纳 · 运行 accepted').waitFor();
    check('accepted run survives reload', !await button.count() && !controls.submissions.length);
    await page.evaluate(identity => {
      sessionStorage.setItem('qi-agent.pending-operation:1234567890abcdef:A', JSON.stringify({
        workspaceId: '1234567890abcdef', sessionId: 'A', commandId: 'lost-operation', method: 'turn.submit',
        params: { message: 'old draft', resend: identity },
      }));
    }, { session_id: 'A', generation: 'initial', queue_id: 'q', confirmed: true });
    await page.reload();
    await page.getByRole('button', { name: '核对结果', exact: true }).waitFor();
    await input.fill('independent draft');
    const locked = await page.locator('.send-button').first().isDisabled();
    const clear = { type: 'session/clear', id: 'new-generation', seq: 12, data: {} };
    await page.route('**/rpc*', async route => {
      const { params } = route.request().postDataJSON();
      if (!params?.resend_lookup) return route.fallback();
      await route.fulfill({ json: { ok: true, result: { session_id: 'A', events: [clear],
        resend_audit: { generation: 'initial', retired_by: clear, records: events.slice(-2) } } } });
    });
    await dispatch(page, [clear]);
    await page.locator('.retired-resends summary').click();
    check('live clear archives only the old operation', locked && (await page.locator('.retired-resends').innerText()).includes('accepted')
      && !await page.locator('.send-button').first().isDisabled() && await input.inputValue() === 'independent draft'
      && !await button.count() && !controls.submissions.length);
    return;
  }
  if (kind === 'interruption') {
    const card = page.locator('.interruption-card');
    for (let i = 0; i < 2; i++) {
      await page.reload();
      await card.waitFor();
      check('receipts survive two reloads', await card.locator('b').count() === 2
        && /saved · 结果已落盘/.test(await card.innerText()) && /pending · 结果未知，待核对/.test(await card.innerText()));
    }
    check('only model failure continues', await page.locator('.run-outcome.failed button').count() === 1
      && await page.locator('.run-outcome.uncertain button').count() === 0);
    if (checkModelSettings) {
      const failure = page.locator('.run-outcome.failed');
      check('failure offers model settings in its recovery area', await failure.getByRole('button', { name: '继续生成', exact: true }).count() === 1
        && await page.locator('.run-outcome.failed + .run-recovery').getByRole('button', { name: '检查模型设置', exact: true }).count() === 1
        && await failure.locator('button:not([aria-haspopup="dialog"])').count() === 1
        && await page.locator('.run-outcome.uncertain button').count() === 0);
    }
    await card.locator('summary').first().click();
    await card.locator('pre').filter({ hasText: 'ORIGINAL_RECEIPT' }).waitFor();
    check('original evidence accessible', (await card.innerText()).includes('review-3'));
    const [start, ...tail] = controls.snapshotOverride.events;
    controls.snapshotOverride = { ...controls.snapshotOverride, events: tail, history: {
      generation: 0, before: 2, head: tail.at(-1).seq, more: true, calls: [], jobs: [], queues: [],
      totals: { turns: 0, steps: 0, calls: 0, durationMs: 0 },
      runs: [{ ...start.data, event_id: start.id, at: start.at, seq: start.seq }],
    } };
    await page.reload();
    await card.waitFor();
    check('run starts on previous page', await card.locator('b').count() === 2
      && /saved · 结果已落盘/.test(await card.innerText()) && /pending · 结果未知，待核对/.test(await card.innerText()));
    const all = [start, ...tail];
    const declaration = all[2], invocation = all[3], started = all[4];
    const history = { ...controls.snapshotOverride.history, before: 6, calls: declaration.data.message.tool_calls.map((tool, i) => ({
      ...invocation.data, 'call-id': tool.id, seq: i ? 3 : 4, event_id: i ? declaration.id : invocation.id,
      declaration: { ...declaration, data: { ...declaration.data, message: { role: 'assistant', tool_calls: [tool] } } },
      ...(i ? { proposed: true } : { invocation, start: started }),
    })) };
    controls.snapshotOverride = { ...controls.snapshotOverride, events: all.slice(5), history };
    const reads = [];
    await page.route('**/rpc*', async route => {
      const { method, params } = route.request().postDataJSON();
      if (method !== 'session.events') return route.fallback();
      reads.push(params);
      const event = all[params.before - 2];
      await route.fulfill({ json: { ok: true, result: { session_id: 'A', events: [event],
        history: { ...history, before: event.seq } } } });
    });
    await page.reload();
    await card.waitFor();
    check('receipt cut keeps both checks', !reads.length && await card.locator('b').count() === 2
      && /saved · 结果已落盘/.test(await card.innerText()) && /pending · 结果未知，待核对/.test(await card.innerText()));
    await card.locator('summary').first().click();
    await card.locator('pre').filter({ hasText: 'ORIGINAL_RECEIPT' }).waitFor();
    const originals = JSON.parse(await card.locator('pre').first().textContent());
    check('originals fetched by exact generation and sequence', reads.length === 3
      && reads.every((item, i) => item.before === i + 4 && item.limit === 1 && item.generation === 0)
      && originals.map(event => event.id).join(',') === 'review-3,review-4,review-5,review-6');
    return;
  }
  const button = page.getByRole('button', { name: '恢复到草稿' });
  const input = page.locator('.composer-editor textarea');
  let missing = true, held, confirms = 0;
  await page.route('**/attachments/file-12345*', async route => {
    if (held) { held.seen.resolve(); await held.release.promise; }
    await route.fulfill({ status: missing ? 400 : 200, body: 'ok',
      headers: { 'Content-Disposition': "attachment; filename*=UTF-8''note.txt" } });
  });
  await page.reload();
  await button.waitFor();
  check('only discarded after reload', await page.locator('[data-row-id="queue:b"] button').filter({ hasText: '恢复到草稿' }).count() === 1
    && await page.getByText('发送状态未确认').count() === 1);
  await input.fill('keep');
  await button.click();
  await page.getByText(/无法恢复，附件缺失或不可用：note.txt/).waitFor();
  check('invalid attachment blocks', await input.inputValue() === 'keep' && !await page.locator('.attachment-list').count());
  missing = false;
  page.on('dialog', async dialog => { if (++confirms === 1) await dialog.dismiss(); else await dialog.accept(); });
  const dialog = page.waitForEvent('dialog');
  await button.click(); await dialog; await module.settle(page);
  check('replacement requires consent', confirms === 1 && await input.inputValue() === 'keep');
  await button.dblclick();
  await page.locator('.attachment-list li').waitFor();
  check('double click restores once', confirms === 2 && await input.inputValue() === 'same'
    && await page.locator('.attachment-list li').count() === 1 && !controls.uploads.length && !controls.submissions.length);
  await dispatch(page, [{ type: 'session/clear', data: {}, seq: 10, id: 'clear' },
    { type: 'queue/discarded', data: { id: 'b', message: 'late' }, seq: 11, id: 'late' }]);
  await button.waitFor({ state: 'detached' });
  check('late events stay retired', await page.locator('.message-queued').count() === 0);
  const original = controls.snapshotOverride;
  controls.snapshotOverride = null;
  await module.open(page, 'B');
  check('restored text stays in session', !await input.inputValue() && !await page.locator('.attachment-list').count());
  controls.snapshotOverride = original;
  await module.open(page, 'A'); await button.waitFor();
  held = module.gate('A');
  await button.click(); await held.seen.promise;
  controls.snapshotOverride = null;
  await module.open(page, 'B');
  const response = page.waitForResponse(response => response.url().includes('/attachments/file-12345'));
  held.release.resolve(); await response; await module.settle(page);
  check('late validation cannot cross sessions', !await input.inputValue() && !await page.locator('.attachment-list').count());
}
