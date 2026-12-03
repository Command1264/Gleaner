import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { Inbox } from '../src/inbox.mjs';
import { canonicalize, extractUrls } from '../src/urls.mjs';
import { ApiError } from '../src/api.mjs';
import { fixture, update } from './helpers.mjs';

test('保守去追蹤參數，不混併內容、順序、fragment、http/https', () => {
  assert.equal(canonicalize('https://EXAMPLE.com/p?utm_source=x&id=3#part'), 'https://example.com/p?id=3#part');
  assert.notEqual(canonicalize('https://x.com/p?a=1&b=2'), canonicalize('https://x.com/p?b=2&a=1'));
  assert.notEqual(canonicalize('https://x.com/p?id=1'), canonicalize('https://x.com/p?id=2'));
  assert.notEqual(canonicalize('http://x.com/'), canonicalize('https://x.com/'));
  assert.notEqual(canonicalize('https://x.com/a'), canonicalize('https://x.com/a/'));
  assert.equal(canonicalize('file:///etc/passwd'), null);
  assert.equal(canonicalize('https://user:secret@x.com/'), null);
});

test('一般分享、多網址、中文標點、括號、UTF16 entity 和 text_link', () => {
  assert.deepEqual(extractUrls({ text: '看看：https://example.com/a。\nhttps://x.com/a_(b)' }),
    ['https://example.com/a', 'https://x.com/a_(b)']);
  assert.deepEqual(extractUrls({ text: '😀 連結', entities: [{ type: 'text_link', offset: 3, length: 2, url: 'https://example.com/hidden' }] }), ['https://example.com/hidden']);
  assert.deepEqual(extractUrls({ caption: '😀 https://x.com/p', caption_entities: [{ type: 'url', offset: 3, length: 15 }] }), ['https://x.com/p']);
});

test('完整流程：同訊息多 URL、原文時間保留，重送去重，重新分享附註', async t => {
  const f = fixture(t);
  const first = update(1, '我的備註 https://example.com/p?utm_source=ig https://x.com/b');
  f.inbox.ingest(first); f.inbox.ingest(first);
  assert.equal(f.store.events().length, 2);
  assert.equal(f.store.offset(), 2);
  await f.inbox.work(); await f.inbox.work();
  assert.equal(f.notion.creates, 2);
  f.inbox.ingest(update(2, '新的備註 https://example.com/p?utm_source=fb'));
  await f.inbox.work(); await f.inbox.flush();
  assert.equal(f.notion.creates, 2); assert.equal(f.notion.appends, 1);
  const events = f.store.events();
  assert.equal(events[0].raw_text, first.message.text);
  assert.equal(events[2].raw_text, '新的備註 https://example.com/p?utm_source=fb');
  assert.equal(events[0].shared_at, '2023-11-14T22:13:20.000Z');
  assert.ok(events.every(e => e.state === 'done'));
  assert.equal(f.sent.length, 2);
  assert.ok(f.sent.every(m => m.text.includes('Notion')));

});

test('無網址保存原文且清楚回覆；陌生人和群組不保存、不回覆', async t => {
  const f = fixture(t);
  f.inbox.ingest(update(1, '只有備註'));
  f.inbox.ingest(update(2, 'secret https://x.com', 99));
  const group = update(3); group.message.chat.type = 'group';
  f.inbox.ingest(group);
  assert.equal(f.store.events().length, 0);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM messages').get().n, 1);
  assert.equal(f.store.offset(), 4);
  await f.inbox.flush();
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].text, /沒有找到/);
});

test('Notion 429 遵守 Retry-After；重啟後繼續', async t => {
  const f = fixture(t); f.notion.failure = 'rate';
  f.inbox.ingest(update(1)); await f.inbox.work();
  assert.equal(f.store.events()[0].state, 'pending');
  assert.equal(f.store.events()[0].next_at, 1800000030);
  f.notion.failure = null;
  const reopened = new Store(f.file);
  const runner = new Inbox(reopened, f.telegram, f.notion, 42, () => 1800000040);
  await runner.work(); reopened.close();
  assert.equal(f.store.events()[0].state, 'done');
});

test('建立成功但回應丟失：重新查核找回頁面，絕不再建立', async t => {
  const f = fixture(t); f.notion.failure = 'after';
  f.inbox.ingest(update(1)); await f.inbox.work();
  assert.equal(f.store.events()[0].state, 'uncertain');
  f.advance(); await f.inbox.work();
  assert.equal(f.store.events()[0].state, 'done');
  assert.equal(f.notion.creates, 1);
});

test('建立逾時且查不到：保持 uncertain，不自動重建也不丟資料', async t => {
  const f = fixture(t); f.notion.failure = 'before';
  f.inbox.ingest(update(1)); await f.inbox.work();
  f.advance(); await f.inbox.work(); f.advance(); await f.inbox.work();
  assert.equal(f.notion.creates, 1);
  assert.equal(f.store.events()[0].state, 'uncertain');
  assert.ok(f.store.events()[0].raw_text);
});

test('追加成功但回應丟失：檢查 marker，備註僅出現一次', async t => {
  const f = fixture(t);
  f.inbox.ingest(update(1)); await f.inbox.work();
  f.notion.failure = 'after'; f.inbox.ingest(update(2)); await f.inbox.work();
  f.advance(); await f.inbox.work();
  assert.equal(f.notion.appends, 1);
  assert.equal(f.store.events()[1].state, 'done');
});

test('Telegram 回覆失敗仍持久保留，不阻擋 Notion 收件', async t => {
  const f = fixture(t);
  f.telegram.send = async () => { throw new ApiError('network'); };
  f.inbox.ingest(update(1)); await f.inbox.work(); await f.inbox.flush();
  assert.equal(f.store.events()[0].state, 'done');
  assert.ok(f.store.db.prepare("SELECT count(*) AS n FROM replies WHERE state='review'").get().n > 0);
  f.telegram.send = async (chat, text) => f.sent.push({ chat, text });
  f.advance(); await f.inbox.flush();
  assert.equal(f.sent.length, 0, 'ambiguous initial send must not automatically replay');
});

test('529 過載且寫入可能成功：查詢暫不可見時不能重建', async t => {
  const f = fixture(t);
  let creates = 0;
  f.notion.create = async () => { creates++; throw new ApiError('overload', 529, 2); };
  f.inbox.ingest(update(1)); await f.inbox.work();
  f.advance(); await f.inbox.work();
  assert.equal(creates, 1);
  assert.equal(f.store.events()[0].state, 'uncertain');
});

test('收到停止訊號後不開始新的外部寫入或回覆', async t => {
  const f = fixture(t); const stop = new AbortController();
  f.inbox.ingest(update(1));
  f.notion.find = async () => { stop.abort(); return null; };
  await f.inbox.work(stop.signal); await f.inbox.flush(stop.signal);
  assert.equal(f.notion.creates, 0);
  assert.equal(f.sent.length, 0);
  assert.equal(f.store.events()[0].state, 'pending');
});

test('SQLite 寫入失敗會 rollback，不前進 offset；同訊息換 update_id 仍不重複', t => {
  const f = fixture(t);
  f.store.db.exec("CREATE TRIGGER fail_test BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'test disk failure'); END;");
  assert.throws(() => f.inbox.ingest(update(1)));
  assert.equal(f.store.offset(), 0);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM messages').get().n, 0);
  f.store.db.exec('DROP TRIGGER fail_test');
  f.inbox.ingest(update(1));
  const repeated = update(20); repeated.message.message_id = 1;
  f.inbox.ingest(repeated);
  assert.equal(f.store.events().length, 1);
  assert.equal(f.store.offset(), 21);
});

test('blocked 權限錯誤保留原文，不影響別的 URL；help/status 可用', async t => {
  const f = fixture(t); const find = f.notion.find.bind(f.notion);
  let bad = true;
  f.notion.find = async key => { if (bad) { bad = false; throw new ApiError('permission', 403); } return find(key); };
  f.inbox.ingest(update(1)); f.inbox.ingest(update(2, 'https://example.com/other'));
  await f.inbox.work(); await f.inbox.work();
  assert.equal(f.store.events()[0].state, 'blocked');
  assert.equal(f.store.events()[1].state, 'done');
  f.inbox.ingest(update(3, '/help')); f.inbox.ingest(update(4, '/status'));
  await f.inbox.flush(); await f.inbox.flush();
  assert.ok(f.sent.some(m => m.text.includes('本機同步狀態')));
});

test('Telegram Retry-After 暫停整個回覆佇列，不能繞到下一則', async t => {
  const f = fixture(t); let sends = 0;
  f.telegram.send = async () => { sends++; throw new ApiError('rate', 429, 120); };
  f.inbox.ingest(update(1)); f.inbox.ingest(update(2));
  f.advance(16);
  await f.inbox.flush(); await f.inbox.flush();
  assert.equal(sends, 1);
  f.advance(121); await f.inbox.flush(); assert.equal(sends, 2);
});

test('明確尚未發出請求即停止，恢復 pending 並可下次處理', async t => {
  const f = fixture(t);
  f.notion.create = async () => { throw new ApiError('stopped_before_send'); };
  f.inbox.ingest(update(1)); await f.inbox.work();
  assert.equal(f.store.events()[0].state, 'pending');
  assert.equal(f.store.events()[0].reason, 'stopped_before_send');
});
