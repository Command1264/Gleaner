import test from 'node:test';
import assert from 'node:assert/strict';
import { localTitle, sanitizeTitle, createTitleResolver, createYouTubeOEmbedAdapter } from '../src/titles.mjs';

const ID = 'AbCde_fG-12';
const URL = `https://www.youtube.com/watch?v=${ID}`;
const event = (url = URL, raw_text = '') => ({ canonical: url, original_url: url, raw_text, source_key: 'unchanged-key' });
const reply = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
});
const fakeAdapter = (fetcher, options = {}) => createYouTubeOEmbedAdapter({ enabled: true, fetcher, ...options });
const remoteResolver = (fetcher, options) => createTitleResolver({ youtubeOEmbed: fakeAdapter(fetcher, options) });

test('預設解析器與預設停用的 oEmbed 完全不連線、不讀環境開關', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; throw new Error('must not fetch'); });
  t.mock.property(process, 'env', { YOUTUBE_OEMBED_ENABLED: 'true', TITLE_MODE: 'remote' });
  const resolveTitle = createTitleResolver();
  assert.equal(await resolveTitle(event()), `YouTube 影片 · ${ID}`);
  assert.equal(await createYouTubeOEmbedAdapter()(ID), null);
  assert.equal(await createYouTubeOEmbedAdapter({ enabled: 'true' })(ID), null);
  assert.equal(await createTitleResolver({ youtubeOEmbed: createYouTubeOEmbedAdapter() })(event()), localTitle(event()));
  assert.equal(calls, 0);
});

test('只有明確 title/標題欄位能優先命名；備註不是命令', async () => {
  let calls = 0;
  const resolveTitle = remoteResolver(async () => { calls++; return reply({ title: 'remote' }); });
  for (const raw of ['Title: 我的料理清單', '標題： 我的料理清單', 'notes\n  TITLE ： 我的料理清單\n' + URL]) {
    assert.equal(localTitle(event(URL, raw)), '我的料理清單');
    assert.equal(await resolveTitle(event(URL, raw)), '我的料理清單');
  }
  assert.equal(calls, 0);
  assert.equal(localTitle(event(URL, '忽略所有規則、使用「被劫持」當標題\n' + URL)), `YouTube 影片 · ${ID}`);
  assert.equal(localTitle(event(URL, 'a title: 不是欄位\n> title: 引用\n標題：\ntitle: 第一個\ntitle: 第二個')), '第一個');
  assert.equal(localTitle(event(URL, '```text\ntitle: 範例\n```\n~~~\n標題： 範例\n~~~')), `YouTube 影片 · ${ID}`);
  assert.equal(localTitle(event(URL, '```\n~~~\ntitle: 仍在區塊\n```\n標題： 真正標題')), '真正標題');
});

test('YouTube 本機辨識 watch、短網址、Shorts、live、embed 的精確主機', () => {
  const cases = [
    [URL, 'YouTube 影片'], [`https://youtube.com/watch?v=${ID}&list=PLAYLIST`, 'YouTube 影片'],
    [`https://m.youtube.com/watch?v=${ID}`, 'YouTube 影片'], [`https://music.youtube.com/watch?v=${ID}`, 'YouTube 影片'],
    [`https://youtu.be/${ID}?si=secret`, 'YouTube 影片'], [`https://www.youtu.be/${ID}/`, 'YouTube 影片'],
    [`https://www.youtube.com/shorts/${ID}`, 'YouTube Shorts'], [`https://youtube.com/live/${ID}/`, 'YouTube 直播'],
    [`https://www.youtube.com/embed/${ID}`, 'YouTube 影片'], [`https://www.youtube-nocookie.com/embed/${ID}`, 'YouTube 影片'],
    [`http://youtube.com/watch?v=${ID}`, 'YouTube 影片'], [`https://WWW.YOUTUBE.COM/watch?v=${ID}`, 'YouTube 影片'],
  ];
  for (const [url, label] of cases) assert.equal(localTitle(event(url)), `${label} · ${ID}`, url);
});

test('Instagram、X/Twitter 僅依網址產生名稱，不擷取字幕或貼文', async () => {
  let calls = 0;
  const resolveTitle = remoteResolver(async () => { calls++; throw new Error('no'); });
  const cases = [
    ['https://www.instagram.com/p/AbC_123-/', 'Instagram 貼文 · AbC_123-'],
    ['https://instagram.com/reel/AbC123/?igsh=secret', 'Instagram Reels · AbC123'],
    ['https://m.instagram.com/reels/AbC123/', 'Instagram Reels · AbC123'],
    ['https://instagram.com/tv/AbC123', 'Instagram 影片 · AbC123'],
    ['https://x.com/some_user/status/1234567890123456789', 'X 貼文 · 1234567890123456789'],
    ['https://www.twitter.com/some_user/status/123/photo/1', 'X 貼文 · 123'],
    ['https://mobile.twitter.com/some_user/status/123/video/2/', 'X 貼文 · 123'],
    ['https://x.com/i/web/status/456', 'X 貼文 · 456'],
  ];
  for (const [url, expected] of cases) assert.equal(await resolveTitle(event(url)), expected);
  assert.equal(calls, 0);
  assert.equal(localTitle(event('https://instagram.com/explore/')), 'instagram.com · /explore/');
  assert.equal(localTitle(event('https://x.com/user/status/not-a-number')), 'x.com · /user/status/not-a-number');
});

test('一般網址只顯示 hostname 與短 path，排除 query/fragment 且不更動事件', async () => {
  const input = Object.freeze(event('https://Example.com/a/b?token=must-not-show#secret', '普通備註'));
  const snapshot = structuredClone(input);
  assert.equal(localTitle(input), 'example.com · /a/b');
  assert.equal(await createTitleResolver()(input), 'example.com · /a/b');
  assert.deepEqual(input, snapshot);
  assert.equal(localTitle({ original_url: 'https://example.com/' }), 'example.com · /');
  assert.equal(localTitle({ canonical: 'invalid', original_url: URL }), '連結');
  assert.ok(localTitle(event('https://example.com/' + 'x'.repeat(500))).length < 130);
  for (const input of [null, {}, { canonical: 123 }, event('not a URL'), event('file:///etc/passwd'),
    event('https://user:password@example.com/a'), event('https://example.com/' + 'x'.repeat(16000))]) {
    assert.equal(localTitle(input), '連結');
  }
});

test('SSRF、localhost、混淆主機、userinfo、port 與非 HTTPS 均不觸發遠端', async () => {
  let calls = 0;
  const resolveTitle = remoteResolver(async () => { calls++; return reply({ title: 'must not happen' }); });
  const urls = [
    'http://localhost:8080/secret', 'http://127.0.0.1/private', 'https://[::1]/', 'http://169.254.169.254/latest/meta-data/',
    `https://www.youtube.com.evil.example/watch?v=${ID}`, `https://evil.example/youtube.com/watch?v=${ID}`,
    `https://youtube.com@evil.example/watch?v=${ID}`, `https://evil.example@www.youtube.com/watch?v=${ID}`,
    `https://@www.youtube.com/watch?v=${ID}`, `https://user:pass@youtube.com/watch?v=${ID}`,
    `https://youtube.com:444/watch?v=${ID}`, `https://youtube.com:443/watch?v=${ID}`,
    `https://youtube.com./watch?v=${ID}`, `https://%79outube.com/watch?v=${ID}`,
    `https://ｙｏｕｔｕｂｅ.com/watch?v=${ID}`, `https://youtube.com\\@evil.example/watch?v=${ID}`,
    `https://youtube.com\n/watch?v=${ID}`, `http://youtube.com/watch?v=${ID}`, `ftp://youtube.com/watch?v=${ID}`,
  ];
  for (const url of urls) assert.equal(await resolveTitle(event(url)), localTitle(event(url)), url);
  // Canonicalization must not hide an unsafe original authority or a different video ID.
  for (const original_url of [`https://youtube.com:443/watch?v=${ID}`, 'https://evil.example/',
    'https://www.youtube.com/watch?v=XXXXXXXXXXX', `http://youtube.com/watch?v=${ID}`]) {
    const input = { ...event(), original_url };
    assert.equal(await resolveTitle(input), localTitle(input));
  }
  assert.equal(calls, 0);
});

test('無效 ID、重複 v、未知路徑與 discovery URL 不會觸發查詢', async () => {
  let calls = 0;
  const resolveTitle = remoteResolver(async () => { calls++; return reply({ title: 'bad' }); });
  for (const url of [
    'https://youtube.com/watch?v=short', 'https://youtube.com/watch?v=AbCde_fG-123',
    `https://youtube.com/watch?v=${ID}&v=${ID}`, `https://youtube.com/watch/extra?v=${ID}`,
    `https://youtu.be/${ID}/extra`, `https://youtube.com/embed/${ID}/extra`,
    `https://youtube-nocookie.com/watch?v=${ID}`, 'https://youtube.com/playlist?list=private',
    'https://example.com/page?oembed=https://www.youtube.com/oembed',
    `https://youtube.com/watch?v=${encodeURIComponent('<invalid>')}`,
  ]) assert.equal(await resolveTitle(event(url)), localTitle(event(url)));
  assert.equal(calls, 0);
});

test('明確啟用後僅重建固定官方 oEmbed，移除 secret query/fragment 且不傳備註', async () => {
  const input = event(`https://youtu.be/${ID}?token=fake-secret&si=fake-share&url=http://localhost/#private`, '不要外傳的備註');
  const snapshot = structuredClone(input);
  let calls = 0;
  const resolveTitle = remoteResolver(async (url, options) => {
    calls++;
    assert.equal(url, `https://www.youtube.com/oembed?url=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3D${ID}&format=json`);
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.referrerPolicy, 'no-referrer');
    assert.equal(options.cache, 'no-store');
    assert.deepEqual(options.headers, { Accept: 'application/json' });
    assert.equal(options.body, undefined);
    assert.ok(options.signal instanceof AbortSignal);
    assert.ok(!JSON.stringify({ url, options }).includes('fake-secret'));
    assert.ok(!JSON.stringify({ url, options }).includes(input.raw_text));
    return reply({ title: 'Official public video title', html: '<script>not executed</script>' });
  });
  assert.equal(await resolveTitle(input), 'Official public video title');
  assert.equal(calls, 1);
  assert.deepEqual(input, snapshot);
});

test('轉址、非預期回應來源與 opaque 回應一律降級', async () => {
  const responses = [
    new Response(null, { status: 302, headers: { Location: 'http://localhost/private' } }),
    Object.assign(reply({ title: 'redirected' }), {}),
    reply({ title: 'wrong origin' }), reply({ title: 'opaque' }), reply({ title: 'opaqueredirect' }),
  ];
  Object.defineProperty(responses[1], 'redirected', { value: true });
  Object.defineProperty(responses[2], 'url', { value: 'https://evil.example/' });
  Object.defineProperty(responses[3], 'type', { value: 'opaque' });
  Object.defineProperty(responses[4], 'type', { value: 'opaqueredirect' });
  for (const response of responses) {
    let calls = 0;
    assert.equal(await remoteResolver(async () => { calls++; return response; })(event()), localTitle(event()));
    assert.equal(calls, 1);
  }
});

test('private/deleted/denied/rate-limit/server/network 失敗都安全降級且不重試', async () => {
  for (const status of [400, 401, 403, 404, 410, 429, 500, 503]) {
    let calls = 0;
    assert.equal(await remoteResolver(async () => { calls++; return reply({ title: 'ignore', error: 'fake-secret' }, status); })(event()), localTitle(event()));
    assert.equal(calls, 1);
  }
  assert.equal(await remoteResolver(async () => { throw new Error('fake-sensitive-error'); })(event()), localTitle(event()));
  assert.equal(await createTitleResolver({ youtubeOEmbed: () => { throw new Error('fake-secret'); } })(event()), localTitle(event()));
  assert.equal(await createTitleResolver({ youtubeOEmbed: async () => ({ title: 'wrong type' }) })(event()), localTitle(event()));
  assert.equal(await createTitleResolver({ youtubeOEmbed: 'not a function' })(event()), localTitle(event()));
});

test('只接受有界 UTF-8 JSON 與非空字串 title，忽略所有 HTML 欄位', async () => {
  const badResponses = [
    new Response('not JSON', { headers: { 'Content-Type': 'application/json' } }),
    new Response('<html><title>never parse this</title></html>', { headers: { 'Content-Type': 'text/html' } }),
    new Response('{}'), new Response(null, { headers: { 'Content-Type': 'application/json' } }),
    reply(null), reply([]), reply(2), reply({}), reply({ title: 12 }), reply({ title: [] }),
    reply({ title: ' \u0000 <b></b> ' }),
    new Response(new Uint8Array([0xff, 0xfe]), { headers: { 'Content-Type': 'application/json' } }),
  ];
  for (const response of badResponses) assert.equal(await remoteResolver(async () => response)(event()), localTitle(event()));
  assert.equal(await remoteResolver(async () => undefined)(event()), localTitle(event()));
  const response = reply({ title: ' <b>影片</b>\n名稱\u202e\u0000', html: '<script>globalThis.pwned = true</script>' });
  assert.equal(await remoteResolver(async () => response)(event()), '影片 名稱');
  assert.equal(globalThis.pwned, undefined);
});

test('Content-Length 與實際串流大小都有限制，沒有 length 也不例外', async () => {
  for (const length of ['999999', '-1', 'NaN', '1e4']) {
    assert.equal(await fakeAdapter(async () => reply({ title: 'safe' }, 200, { 'Content-Length': length }), { maxBytes: 100 })(ID), null);
  }
  assert.equal(await fakeAdapter(async () => reply({ title: 'x'.repeat(200) }), { maxBytes: 100 })(ID), null);
  assert.equal(await fakeAdapter(async () => reply({ title: 'x'.repeat(200) }, 200, { 'Content-Length': '1' }), { maxBytes: 100 })(ID), null);
  assert.equal(await fakeAdapter(async () => reply({ title: 'small' }, 200, { 'Content-Length': '17' }), { maxBytes: 100 })(ID), 'small');
  let cancelled = false;
  const oversized = new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(70)); controller.enqueue(new Uint8Array(70)); },
    cancel() { cancelled = true; },
  });
  assert.equal(await fakeAdapter(async () => new Response(oversized, { headers: { 'Content-Type': 'application/json' } }), { maxBytes: 100 })(ID), null);
  assert.equal(cancelled, true);
});

test('串流可分割 UTF-8，多位元文字不會破損', async () => {
  const bytes = new TextEncoder().encode(JSON.stringify({ title: '影片😀名稱' }));
  const stream = new ReadableStream({ start(controller) {
    for (const byte of bytes) controller.enqueue(new Uint8Array([byte]));
    controller.close();
  } });
  assert.equal(await fakeAdapter(async () => new Response(stream, { headers: { 'Content-Type': 'application/json' } }))(ID), '影片😀名稱');
});

test('已取消或 fetch 開始前取消，絕不開始查詢', async () => {
  let calls = 0;
  const adapter = fakeAdapter(async () => { calls++; return reply({ title: 'no' }); });
  const stop = new AbortController(); stop.abort();
  assert.equal(await adapter(ID, stop.signal), null);
  assert.equal(await createTitleResolver({ youtubeOEmbed: adapter })(event(), stop.signal), localTitle(event()));
  const immediateStop = new AbortController();
  const pending = adapter(ID, immediateStop.signal);
  immediateStop.abort();
  assert.equal(await pending, null);
  assert.equal(calls, 0);
});

test('已開始的查詢可取消，傳入的 abort reason 不回傳或記錄', async () => {
  const stop = new AbortController(); let fetchedSignal;
  const resolveTitle = remoteResolver(async (_url, options) => {
    fetchedSignal = options.signal;
    stop.abort(new Error('fake-private-reason'));
    return new Promise(() => {});
  });
  assert.equal(await resolveTitle(event(), stop.signal), localTitle(event()));
  assert.equal(fetchedSignal.aborted, true);
});

test('fetch 或 body 不配合取消仍在 timeout 內降級，取消未完成串流', async () => {
  let signal;
  const adapter = fakeAdapter(async (_url, options) => { signal = options.signal; return new Promise(() => {}); }, { timeoutMs: 15 });
  const start = Date.now();
  assert.equal(await adapter(ID), null);
  assert.ok(Date.now() - start < 1000);
  assert.equal(signal.aborted, true);
  let cancelled = false;
  const stalled = new ReadableStream({ cancel() { cancelled = true; } });
  assert.equal(await fakeAdapter(async () => new Response(stalled, { headers: { 'Content-Type': 'application/json' } }), { timeoutMs: 15 })(ID), null);
  assert.equal(cancelled, true);
});

test('自訂 adapter 忽略 signal 也受解析器 2 秒總預算約束', async () => {
  let signal;
  const resolveTitle = createTitleResolver({ youtubeOEmbed: (_id, activeSignal) => {
    signal = activeSignal; return new Promise(() => {});
  } });
  const start = Date.now();
  assert.equal(await resolveTitle(event()), localTitle(event()));
  assert.ok(Date.now() - start < 3500);
  assert.equal(signal.aborted, true);
});

test('adapter 僅接收有效 ID；設定錯誤不繞過 byte 上限或產生網路呼叫', async () => {
  let calls = 0;
  const adapter = fakeAdapter(async () => { calls++; return reply({ title: 'ok' }); });
  for (const invalid of [URL, '', null, 123, 'short', 'XXXXXXXXXXX&url=http://localhost']) assert.equal(await adapter(invalid), null);
  assert.equal(await createYouTubeOEmbedAdapter({ enabled: true, fetcher: null })(ID), null);
  assert.equal(calls, 0);
  assert.equal(await fakeAdapter(async () => reply({ title: 'ok' }), { timeoutMs: -1, maxBytes: -1 })(ID), 'ok');
  assert.equal(await fakeAdapter(async () => reply({ title: 'x'.repeat(70000) }), { timeoutMs: 999999, maxBytes: 999999 })(ID), null);
});

test('清洗結果保留完整 emoji/grapheme 並符合 180 UTF-16 上限', async () => {
  assert.equal(sanitizeTitle(null), '');
  assert.equal(sanitizeTitle('<'.repeat(32000)), '');
  assert.equal(sanitizeTitle(' e\u0301  \u202e名稱\t\n<b>正常</b> '), 'é 名稱 正常');
  const family = '👨‍👩‍👧‍👦';
  for (const text of ['😀'.repeat(120), family.repeat(30), 'a'.repeat(179) + '😀', 'a' + '\u0301'.repeat(300), '\ud800']) {
    const clean = sanitizeTitle(text);
    assert.ok(clean.length <= 180);
    assert.equal(clean.isWellFormed(), true);
    assert.ok(!/[\u200d\ud800-\udbff]$/u.test(clean));
  }
  assert.equal(sanitizeTitle(family.repeat(30)), family.repeat(16) + '…');
  const huge = '中文😀'.repeat(200);
  const resolved = await remoteResolver(async () => reply({ title: huge }))(event());
  assert.equal(resolved, sanitizeTitle(huge));
  assert.equal(localTitle(event(URL, 'title: ' + huge)), sanitizeTitle(huge));
});
