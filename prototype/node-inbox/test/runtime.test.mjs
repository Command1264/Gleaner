import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, withLock, maintain, run } from '../src/runtime.mjs';
import { fixture, update } from './helpers.mjs';
import { ApiError } from '../src/api.mjs';
import { existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';

test('設定缺漏一律拒絕啟動，限制單一正整數 user ID', () => {
  assert.throws(() => loadConfig({}), /missing/);
  const valid = { TELEGRAM_BOT_TOKEN: '123:fake', TELEGRAM_ALLOWED_USER_ID: '42', NOTION_TOKEN: 'fake', NOTION_DATA_SOURCE_ID: 'd9824bdc-8445-4327-be8b-5b47500af6ce' };
  assert.equal(loadConfig(valid).owner, 42);
  assert.throws(() => loadConfig({ ...valid, TELEGRAM_ALLOWED_USER_ID: '*' }), /invalid/);
  assert.throws(() => loadConfig({ ...valid, TELEGRAM_ALLOWED_USER_ID: '-3' }), /invalid/);
  assert.throws(() => loadConfig({ ...valid, NOTION_DATA_SOURCE_ID: '../../elsewhere' }), /invalid/);
});

test('持久化 target 綁定與單程序鎖，防止重複 worker 或錯庫寫入', async t => {
  const f = fixture(t);
  f.store.bind({ source: 'a', owner: 42, bot: 123 });
  assert.throws(() => f.store.bind({ source: 'b', owner: 42, bot: 123 }), /binding/);
  const lock = f.file + '.lock';
  await withLock(lock, async () => {
    assert.ok(existsSync(lock));
    await assert.rejects(withLock(lock, async () => {}), /already_running/);
  });
  assert.equal(existsSync(lock), false);
});

test('離線匯出不覆寫；uncertain 必須明確確認才可重試', async t => {
  const f = fixture(t); f.notion.failure = 'before';
  f.inbox.ingest(update(1)); await f.inbox.work();
  const id = f.store.events()[0].id;
  assert.throws(() => maintain(f.store, ['retry', id]), /confirm-absent/);
  maintain(f.store, ['retry', id, '--confirm-absent']);
  assert.equal(f.store.events()[0].state, 'pending');
  const path = join(dirname(f.file), 'export.json');
  maintain(f.store, ['export', path]);
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).events[0].raw_text, update(1).message.text);
  assert.throws(() => maintain(f.store, ['export', path]));
});

test('polling 與 worker 獨立：Notion 故障仍收進持久佇列，停止可收尾', async t => {
  const f = fixture(t);
  const stop = new AbortController();
  let polls = 0;
  const tg = {
    async poll(offset) { polls++; assert.equal(offset, polls === 1 ? 0 : 2); if (polls === 2) stop.abort(); return polls === 1 ? [update(1)] : []; },
    async send() {},
  };
  const notion = { async check() { throw new ApiError('network'); } };
  await run(f.store, tg, notion, 42, stop.signal, async () => {});
  assert.equal(f.store.events().length, 1);
  assert.equal(f.store.events()[0].state, 'pending');
});

test('預檢期間停止，預檢完成後不再建立頁面或發出回覆', async t => {
  const f = fixture(t); f.inbox.ingest(update(1));
  const stop = new AbortController();
  const notion = f.notion;
  notion.check = async () => { stop.abort(); };
  const tg = { async poll() { return []; }, async send() { throw new Error('must_not_send'); } };
  await run(f.store, tg, notion, 42, stop.signal, async () => {});
  assert.equal(notion.creates, 0);
  assert.equal(f.store.events()[0].state, 'pending');
});

test('Telegram 輪詢暫時故障會退避，失效授權會停止且不消耗更新', async t => {
  const f = fixture(t); const stop = new AbortController(); let polls = 0;
  const delays = []; const reports = [];
  const tg = { async poll() { polls++; if (polls === 1) throw new ApiError('network', 429, 8); stop.abort(); return []; }, async send() {} };
  const notion = { async check() {} };
  await run(f.store, tg, notion, 42, stop.signal, async ms => { delays.push(ms); }, code => reports.push(code));
  assert.ok(delays.includes(8000)); assert.ok(reports.includes('telegram_temporarily_unavailable'));
  const failed = { async poll() { throw new ApiError('auth', 401); }, async send() {} };
  await assert.rejects(run(f.store, failed, notion, 42, new AbortController().signal, async () => {}), /telegram_access/);
  assert.equal(f.store.offset(), 0);
});
