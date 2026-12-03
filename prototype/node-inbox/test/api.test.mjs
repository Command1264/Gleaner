import test from 'node:test';
import assert from 'node:assert/strict';
import { request, ApiError, Notion, Telegram, SCHEMA, eventBlocks } from '../src/api.mjs';

const reply = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), { status, headers });
const event = { id: '42:1:1', source_key: 'hash', canonical: 'https://example.com/a',
  original_url: 'https://example.com/a?utm_source=ig', raw_text: '😀'.repeat(2200),
  received_at: '2026-11-05T00:00:00.000Z', shared_at: '2026-11-04T23:00:00.000Z' };

test('HTTP 逾時、壞 JSON、限流都轉為安全錯誤，不洩露憑證', async () => {
  await assert.rejects(request('https://unused', {}, async () => { throw new Error('secret-token'); }), error => error.code === 'network' && !JSON.stringify(error).includes('secret-token'));
  await assert.rejects(request('https://unused', {}, async () => new Response('bad')), error => error.code === 'invalid_response');
  await assert.rejects(request('https://unused', {}, async () => reply({ error: 'secret' }, 429, { 'Retry-After': '75' })), error => error.retryAfter === 75 && error.status === 429);
  await assert.rejects(request('https://unused', {}, async () => reply({ ok: false, error_code: 429, parameters: { retry_after: 8 } })), error => error.retryAfter === 8);
});

test('Notion 格式、版本、欄位、巢狀原文完整性，建立與追加', async () => {
  const calls = [];
  const n = new Notion('fake-test-only', 'source-id', async (url, options) => {
    calls.push({ url, ...options, body: JSON.parse(options.body ?? '{}') });
    return reply({ id: 'page-id', results: [], has_more: false });
  }, async () => {});
  assert.equal(await n.find('hash'), null);
  assert.equal(await n.create(event), 'page-id');
  await n.append('page-id', event);
  assert.equal(calls[1].headers['Notion-Version'], '2026-03-11');
  assert.equal(calls[1].body.parent.data_source_id, 'source-id');
  assert.equal(calls[1].body.properties.Status.select.name, '待整理');
  assert.equal(calls[1].body.properties.OriginalURL.rich_text[0].text.content, event.original_url);
  assert.equal(calls[0].body.filter.rich_text.equals, 'hash');
  assert.equal(calls[2].method, 'PATCH');
  const block = calls[1].body.children[0];
  assert.equal(block.toggle.rich_text[0].text.content, 'inbox-event:42:1:1');
  const content = block.toggle.children.map(b => b.paragraph.rich_text[0].text.content).join('');
  assert.ok(content.endsWith(event.raw_text));
  assert.ok(block.toggle.children.every(b => b.paragraph.rich_text[0].text.content.length <= 1800));
});

test('Notion schema 預檢只讀，不自動修改資料庫', async () => {
  const properties = Object.fromEntries(Object.entries(SCHEMA).map(([name, type]) => [name, { type }]));
  properties.Status.select = { options: [{ name: '待整理' }] };
  let calls = 0;
  const n = new Notion('fake', 'source', async (url, options) => { calls++; assert.equal(options.method, 'GET'); return reply({ properties }); }, async () => {});
  await n.check();
  properties.Name.type = 'rich_text';
  await assert.rejects(n.check(), error => error.code === 'schema_mismatch');
  properties.Name.type = 'title'; properties.Status.select.options = [];
  await assert.rejects(n.check(), error => error.code === 'status_option_missing');
  assert.equal(calls, 3);
});

test('marker 查核跨所有分頁，不因超過 100 次分享而重複追加', async () => {
  let calls = 0;
  const n = new Notion('fake', 'source', async url => {
    calls++;
    if (calls === 1) return reply({ results: [], has_more: true, next_cursor: 'cursor +&' });
    assert.ok(url.includes('cursor%20%2B%26'));
    return reply({ results: [{ toggle: { rich_text: [{ plain_text: 'inbox-event:42:1:1' }] } }], has_more: false });
  }, async () => {});
  assert.equal(await n.hasEvent('page', '42:1:1'), true);
});

test('重複 Key 與無效回應停止處理，避免誤合併', async () => {
  const n = new Notion('fake', 'source', async () => reply({ results: [{ id: 'a' }, { id: 'b' }] }), async () => {});
  await assert.rejects(n.find('hash'), error => error.code === 'duplicate_source_pages');
  n.fetcher = async () => reply({ results: [], has_more: true });
  await assert.rejects(n.hasEvent('page', 'marker'), error => error.code === 'invalid_pagination');
  n.fetcher = async () => reply({});
  await assert.rejects(n.find('hash'), ApiError);
  await assert.rejects(n.hasEvent('page', 'marker'), ApiError);
  await assert.rejects(n.create(event), ApiError);
});

test('Telegram 預檢偵測 webhook，不擅自刪除；poll 保留 offset', async () => {
  const calls = [];
  const tg = new Telegram('fake-test-only', async (url, options) => {
    const body = JSON.parse(options.body); calls.push({ url, body });
    if (url.endsWith('getMe')) return reply({ ok: true, result: { id: 12 } });
    if (url.endsWith('getWebhookInfo')) return reply({ ok: true, result: { url: '' } });
    return reply({ ok: true, result: [] });
  });
  assert.equal(await tg.check(), 12);
  await tg.poll(77);
  assert.deepEqual(calls[2].body, { offset: 77, timeout: 25, allowed_updates: ['message'] });
  tg.fetcher = async url => reply({ ok: true, result: url.endsWith('getMe') ? { id: 12 } : { url: 'https://existing.example' } });
  await assert.rejects(tg.check(), error => error.code === 'webhook_exists');
});

test('URL 過長仍完整存入 Notion 原始欄位與正文', async () => {
  const n = new Notion('fake', 'source', async (url, options) => {
    const data = JSON.parse(options.body);
    assert.equal(data.properties.URL.url, null);
    assert.equal(data.properties.OriginalURL.rich_text.map(p => p.text.content).join(''), long.original_url);
    return reply({ id: 'long-page' });
  }, async () => {});
  const long = { ...event, original_url: 'https://example.com/?q=' + 'a'.repeat(2100), canonical: 'https://example.com/?q=' + 'a'.repeat(2100) };
  await n.create(long);
  assert.ok(eventBlocks(event)[0].toggle.children.length > 1);
});

test('停止發生在限速等待期間，實際發送前必須再次檢查', async () => {
  const stop = new AbortController(); let requests = 0;
  const n = new Notion('fake', 'source', async () => { requests++; return reply({ id: 'page' }); }, async () => { stop.abort(); });
  await assert.rejects(n.create(event, stop.signal), error => error.code === 'stopped_before_send');
  assert.equal(requests, 0);
});

test('Telegram returns a validated reply ID and edits only the same message', async () => {
  const calls = []; const waits = [];
  const tg = new Telegram('fake', async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    assert.equal(options.telegramEdit, undefined);
    return reply({ ok: true, result: { message_id: 99, chat: { id: 42 } } });
  }, async ms => waits.push(ms));
  assert.equal(await tg.send(42, 'Pending', 7), 99);
  assert.equal(await tg.edit(42, 'Saved', 99), 99);
  assert.ok(calls[0].url.endsWith('/sendMessage'));
  assert.deepEqual(calls[0].body.reply_parameters, { message_id: 7, allow_sending_without_reply: false });
  assert.ok(calls[1].url.endsWith('/editMessageText'));
  assert.deepEqual(calls[1].body, { chat_id: 42, message_id: 99, text: 'Saved', link_preview_options: { is_disabled: true } });
  assert.deepEqual(waits, [1100, 1100]);
});

test('Telegram rejects malformed sent IDs and mismatched edit responses', async () => {
  const tg = new Telegram('fake', async () => reply({ ok: true, result: {} }), async () => {});
  for (const message_id of [undefined, 0, -1, 0.5, '9', Number.MAX_SAFE_INTEGER + 1]) {
    tg.fetcher = async () => reply({ ok: true, result: { message_id } });
    await assert.rejects(tg.send(42, 'Saved', 1), e => e.code === 'invalid_response');
  }
  tg.fetcher = async () => reply({ ok: true, result: { message_id: 90 } });
  await assert.rejects(tg.edit(42, 'Saved', 99), e => e.code === 'invalid_response');
  tg.fetcher = async () => reply({ ok: true, result: { message_id: 99, chat: { id: 43 } } });
  await assert.rejects(tg.send(42, 'Saved', 1), e => e.code === 'invalid_response');
  await assert.rejects(tg.edit(42, 'Saved', 99), e => e.code === 'invalid_response');
});

test('Telegram exact not-modified edit is success; other failures stay sanitized', async () => {
  let count = 0; const waits = [];
  const tg = new Telegram('fake', async () => {
    count++;
    return reply({ ok: false, error_code: 400, description: 'Bad Request: message is not modified' }, 400);
  }, async ms => waits.push(ms));
  assert.equal(await tg.edit(42, 'Saved', 99), 99);
  await assert.rejects(tg.send(42, 'Saved', 1), e => e.code === 'remote_error');
  for (const [status, description] of [[400, 'Bad Request: message to edit not found'], [403, 'secret denied'], [429, 'secret rate'], [500, 'secret server']]) {
    tg.fetcher = async () => reply({ ok: false, error_code: status, description, parameters: { retry_after: 30 } }, status);
    await assert.rejects(tg.edit(42, 'Saved', 99), e => e.code === 'remote_error' && e.status === status && e.retryAfter === 30 && !JSON.stringify(e).includes('secret'));
  }
  tg.fetcher = async () => reply({ ok: false, error_code: 400, description: 'Bad Request: message is not modified secret' }, 400);
  await assert.rejects(tg.edit(42, 'Saved', 99), e => e.code === 'remote_error');
  assert.equal(count, 2);
  assert.deepEqual(waits, Array(7).fill(1100));
});

test('Telegram checks invalid targets and stop before send or edit without network', async () => {
  let calls = 0;
  const tg = new Telegram('fake', async () => { calls++; return reply({}); }, async () => {});
  for (const target of [undefined, null, 0, -1, 1.5, '7', Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(tg.send(42, 'x', target), e => e.code === 'invalid_reply_target');
    await assert.rejects(tg.edit(42, 'x', target), e => e.code === 'invalid_reply_target');
  }
  await assert.rejects(tg.send(0, 'x', 1), e => e.code === 'invalid_reply_target');
  const stop = AbortSignal.abort();
  await assert.rejects(tg.send(42, 'x', 1, stop), e => e.code === 'stopped_before_send');
  await assert.rejects(tg.edit(42, 'x', 1, stop), e => e.code === 'stopped_before_send');
  assert.equal(calls, 0);
});

test('Telegram paces before each API call and returns receipt without post-response waiting', async () => {
  const order = [];
  const tg = new Telegram('fake', async () => {
    order.push('network');
    return reply({ ok: true, result: { message_id: 99 } });
  }, async ms => { assert.equal(ms, 1100); order.push('wait'); });
  assert.equal(await tg.send(42, 'Saved', 7), 99);
  order.push('persist');
  assert.equal(await tg.edit(42, 'Updated', 99), 99);
  order.push('persist');
  assert.deepEqual(order, ['wait', 'network', 'persist', 'wait', 'network', 'persist']);
});

test('Telegram stop during pacing prevents send and edit calls', async () => {
  for (const method of ['send', 'edit']) {
    const stop = new AbortController(); let calls = 0; let waits = 0;
    const tg = new Telegram('fake', async () => { calls++; return reply({}); }, async () => { waits++; stop.abort(); });
    await assert.rejects(tg[method](42, 'Saved', 7, stop.signal), e => e.code === 'stopped_before_send');
    assert.equal(calls, 0); assert.equal(waits, 1);
  }
});
