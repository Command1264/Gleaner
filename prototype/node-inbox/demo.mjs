import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from './src/store.mjs';
import { Inbox } from './src/inbox.mjs';
import { Notion, Telegram } from './src/api.mjs';

// All HTTP is replaced here. This demo never uses global fetch or credentials.
const pages = [];
const replies = [];
const messages = [
  { user: 42, text: '研究用：這篇談設計 https://example.com/design?utm_source=instagram' },
  { user: 42, text: '補充：下週再看 https://example.com/design?utm_source=telegram' },
  { user: 42, text: '同時收藏 https://example.com/a?id=1 https://example.com/a?id=2' },
  { user: 99, text: '陌生人的 https://example.com/ignored' },
  { user: 42, text: '只有備註，沒有網址' },
];
const updates = messages.map((m, i) => ({ update_id: i + 1, message: { message_id: i + 1, date: 1700000000 + i,
  from: { id: m.user }, chat: { id: m.user, type: 'private' }, text: m.text } }));
let delivered = false;
const fetchFake = async (rawUrl, options) => {
  const url = new URL(rawUrl); const body = JSON.parse(options.body ?? '{}');
  let response;
  if (url.hostname === 'api.telegram.org') {
    if (url.pathname.endsWith('/getUpdates')) { response = { ok: true, result: delivered ? [] : updates }; delivered = true; }
    else if (url.pathname.endsWith('/sendMessage')) { replies.push({ chat_id: body.chat_id, text: body.text }); response = { ok: true, result: { message_id: replies.length } }; }
    else if (url.pathname.endsWith('/editMessageText')) { const reply = replies[body.message_id - 1]; if (!reply) throw new Error('missing_fake_reply'); reply.text = body.text; response = { ok: true, result: { message_id: body.message_id } }; }
    else throw new Error('unexpected_fake_telegram_call');
  } else if (url.hostname === 'api.notion.com') {
    if (url.pathname.endsWith('/query')) response = { results: pages.filter(p => p.properties.Key.rich_text[0].text.content === body.filter.rich_text.equals).map(p => ({ id: p.id })), has_more: false };
    else if (url.pathname === '/v1/pages' && options.method === 'POST') {
      const page = { id: `fake-page-${pages.length + 1}`, ...body }; pages.push(page); response = { id: page.id };
    } else if (url.pathname.endsWith('/children')) {
      const page = pages.find(p => p.id === url.pathname.split('/')[3]);
      if (!page) throw new Error('missing_fake_page');
      if (options.method === 'PATCH') page.children.push(...body.children);
      response = { results: page.children, has_more: false };
    } else throw new Error('unexpected_fake_notion_call');
  } else throw new Error('network_disabled');
  return new Response(JSON.stringify(response), { status: 200 });
};

const directory = mkdtempSync(join(tmpdir(), 'inbox-demo-'));
const store = new Store(join(directory, 'demo.sqlite'));
try {
  const telegram = new Telegram('fake-demo-only', fetchFake, async () => {});
  const notion = new Notion('fake-demo-only', 'fake-source', fetchFake, async () => {});
  const inbox = new Inbox(store, telegram, notion, 42);
  for (const update of await telegram.poll(0)) inbox.ingest(update);
  // Simulate Telegram delivering the first update again.
  inbox.ingest(updates[0]);
  while (await inbox.work()) { /* drain only this synthetic queue */ }
  await inbox.flush(); await inbox.flush();
  const result = { mode: 'offline-fake-services', generatedAt: new Date().toISOString(),
    summary: { notionPages: pages.length, preservedShares: store.events().length, unauthorizedReplies: replies.filter(r => r.chat_id !== 42).length },
    state: store.summary(), replies, pages };
  mkdirSync(new URL('./docs/', import.meta.url), { recursive: true });
  writeFileSync(new URL('./docs/demo-result.json', import.meta.url), JSON.stringify(result, null, 2));
  console.log('離線模擬完成；沒有連線 Telegram／Notion，也沒有呼叫模型。');
  console.log(`建立 ${pages.length} 個模擬頁面，保留 ${store.events().length} 次網址分享；第二次分享的備註追加至同頁。`);
  console.log('陌生人沒有收件或回覆。無網址的原文保留在模擬本機資料庫。');
  for (const reply of replies) console.log(`Bot：${reply.text}`);
  console.log('完整模擬結果：docs/demo-result.json。模擬暫存資料庫會移除。');
} finally { store.close(); rmSync(directory, { recursive: true }); }
