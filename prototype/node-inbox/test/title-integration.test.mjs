import test from 'node:test';
import assert from 'node:assert/strict';
import { Notion } from '../src/api.mjs';
import { localTitle, sanitizeTitle } from '../src/titles.mjs';
import { fixture, update } from './helpers.mjs';

const event = { id: '42:7:1', source_key: 'unchanged-key', canonical: 'https://example.com/article',
  original_url: 'https://example.com/article?utm_source=share', raw_text: 'title: My own title\nhttps://example.com/article?utm_source=share',
  received_at: '2026-11-07T00:00:00.000Z', shared_at: '2026-11-07T00:00:00.000Z' };
const response = () => new Response(JSON.stringify({ id: 'test-page' }));

test('Notion creation uses a local explicit name without changing identity or adding update requests', async () => {
  const requests = [];
  const notion = new Notion('FAKE_TOKEN', 'test-source', async (url, options) => {
    requests.push({ url, method: options.method, body: JSON.parse(options.body) }); return response();
  }, async () => {});
  await notion.create(event);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://api.notion.com/v1/pages');
  assert.equal(requests[0].method, 'POST');
  const properties = requests[0].body.properties;
  assert.equal(properties.Name.title[0].text.content, 'My own title');
  assert.equal(properties.URL.url, event.canonical);
  assert.equal(properties.OriginalURL.rich_text[0].text.content, event.original_url);
  assert.equal(properties.Key.rich_text[0].text.content, event.source_key);
  assert.equal(requests[0].body.children[0].toggle.rich_text[0].text.content, `inbox-event:${event.id}`);
});

test('optional resolver success, exceptions and invalid values always retain a valid name', async () => {
  for (const result of ['Provider title', '\u0000  Provider   title  ', new Error('fake provider failure'), '', null, 123, 'x'.repeat(2001)]) {
    let body; let attempts = 0;
    const notion = new Notion('FAKE_TOKEN', 'test-source', async (_url, options) => {
      body = JSON.parse(options.body); return response();
    }, async () => {}, async candidate => {
      attempts++; assert.equal(candidate, event); if (result instanceof Error) throw result; return result;
    });
    assert.equal(await notion.create(event), 'test-page');
    assert.equal(attempts, 1);
    assert.equal(body.properties.Name.title[0].text.content, sanitizeTitle(result) || localTitle(event));
    assert.equal(body.properties.Key.rich_text[0].text.content, event.source_key);
  }
});

test('cancellation before or during name resolution never writes to Notion', async () => {
  for (const stopBefore of [true, false]) {
    const controller = new AbortController(); let resolutions = 0; let requests = 0;
    if (stopBefore) controller.abort();
    const notion = new Notion('FAKE_TOKEN', 'test-source', async () => { requests++; return response(); },
      async () => {}, async () => { resolutions++; controller.abort(); return 'late title'; });
    await assert.rejects(notion.create(event, controller.signal), error => error.code === 'stopped_before_send');
    assert.equal(requests, 0); assert.equal(resolutions, stopBefore ? 0 : 1);
  }
});

test('default YouTube naming stays offline and sharing again never overwrites an existing Name', async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('Metadata network must remain disabled by default'));
  const f = fixture(t); const requests = [];
  const notion = new Notion('FAKE_TOKEN', 'test-source', async (url, options) => {
    const body = options.body ? JSON.parse(options.body) : undefined;
    requests.push({ url, method: options.method, body });
    if (url.endsWith('/query')) return new Response(JSON.stringify({ results: [], has_more: false }));
    if (options.method === 'GET') return new Response(JSON.stringify({ results: [], has_more: false }));
    return response();
  }, async () => {});
  f.inbox.notion = notion;
  const url = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
  f.inbox.ingest(update(61, `title: My saved name\n${url}`)); await f.inbox.work();
  f.inbox.ingest(update(62, `title: A later note\n${url}`)); await f.inbox.work();
  const creates = requests.filter(request => request.url.endsWith('/pages'));
  assert.equal(creates.length, 1);
  assert.equal(creates[0].body.properties.Name.title[0].text.content, 'My saved name');
  assert.ok(requests.filter(request => request.method === 'PATCH').every(request => request.url.includes('/blocks/')));
  assert.deepEqual(f.store.events().map(item => item.state), ['done', 'done']);
  const youtubeEvent = { ...event, canonical: url, raw_text: url };
  await notion.create(youtubeEvent);
  assert.equal(requests.at(-1).body.properties.Name.title[0].text.content, localTitle(youtubeEvent));
  assert.ok(requests.every(request => request.url.startsWith('https://api.notion.com/v1/')));
});
