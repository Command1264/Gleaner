import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { ApiError } from '../src/api.mjs';
import { Inbox } from '../src/inbox.mjs';
import { maintain, run, withLock } from '../src/runtime.mjs';
import { Store } from '../src/store.mjs';
import { FakeNotion, update } from './helpers.mjs';

// All records, identities, URLs and remote responses in this file are synthetic.
// Never load .env, start cli.mjs, or open the project's data directory here.
const INITIAL_TIME = 1800000000;
const BINDING = { bot: 123, owner: 42, source: 'offline-test-source' };
const deferred = () => Promise.withResolvers();
const plain = value => JSON.parse(JSON.stringify(value));
const childOptions = () => ({
  encoding: 'utf8', windowsHide: true, timeout: 10000, killSignal: 'SIGKILL',
  env: { SystemRoot: process.env.SystemRoot ?? 'C:\\Windows', WINDIR: process.env.WINDIR ?? 'C:\\Windows' },
});

function setup(t) {
  t.mock.method(globalThis, 'fetch', () => assert.fail('Unexpected network request in offline reliability tests'));
  const root = mkdtempSync(join(tmpdir(), 'inbox-reliability-'));
  const file = join(root, 'active', 'queue.sqlite');
  const opened = new Set();
  const notion = new FakeNotion();
  notion.check = async () => {};
  const sent = [];
  const edits = [];
  const telegram = {
    async send(chat, text, replyToMessageId) { const messageId = sent.length + 1000; sent.push({ chat, text, replyToMessageId, messageId }); return messageId; },
    async edit(chat, text, messageId) { edits.push({ chat, text, messageId }); const reply = sent.find(row => row.messageId === messageId); if (!reply) throw new ApiError('reply_missing', 400); reply.text = text; return messageId; },
  };
  let now = INITIAL_TIME;
  const close = store => { if (opened.has(store)) { store.close(); opened.delete(store); } };
  t.after(() => {
    for (const store of opened) close(store);
    // Only remove the unique directory this fixture created, never a supplied path.
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep));
    assert.ok(root.split(sep).at(-1).startsWith('inbox-reliability-'));
    rmSync(root, { recursive: true, force: true });
    assert.equal(existsSync(root), false);
  });
  return {
    root, file, notion, telegram, sent, edits, close,
    open(path = file) { const store = new Store(path); opened.add(store); return store; },
    inbox(store) { return new Inbox(store, telegram, notion, 42, () => now); },
    advance(seconds = 10000) { now += seconds; },
  };
}

function snapshot(store) {
  return plain(Object.fromEntries(['meta', 'messages', 'sources', 'events', 'outbox', 'replies', 'sqlite_sequence']
    .map(table => [table, store.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()])));
}

function integrity(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    assert.deepEqual(db.prepare('PRAGMA integrity_check').all().map(row => row.integrity_check), ['ok']);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
  } finally { db.close(); }
}

async function flushAll(inbox, store) {
  for (let i = 0; i < 20; i++) {
    await inbox.flush();
    if (!store.db.prepare("SELECT count(*) AS n FROM replies WHERE state='pending'").get().n) return;
  }
  assert.fail('Synthetic reply queue did not drain within 20 batches');
}

test('closed SQLite restart preserves pending events, metadata, offset and replies', async t => {
  const f = setup(t);
  let store = f.open();
  store.bind(BINDING);
  const incoming = update(401, 'Synthetic note A https://example.com/a?utm_source=test https://example.com/b');
  incoming.message.message_id = 17;
  f.inbox(store).ingest(incoming);
  const saved = snapshot(store);
  f.close(store);
  integrity(f.file);
  store = f.open();
  assert.deepEqual(snapshot(store), saved);
  assert.equal(store.offset(), 402);
  assert.equal(store.events()[0].raw_text, incoming.message.text);
  assert.equal(store.events()[0].received_at, new Date(INITIAL_TIME * 1000).toISOString());
  assert.equal(store.events()[0].shared_at, new Date(incoming.message.date * 1000).toISOString());
  const inbox = f.inbox(store);
  await inbox.flush();
  assert.equal(f.sent.length, 0, 'pending status waits for its grace period');
  assert.equal(await inbox.work(), true);
  assert.equal(await inbox.work(), true);
  assert.equal(await inbox.work(), false);
  await flushAll(inbox, store);
  assert.equal(f.notion.creates, 2);
  assert.equal(f.sent.length, 1);
  assert.ok(f.sent.every(reply => reply.chat === 42 && reply.replyToMessageId === 17));
  f.close(store);
  store = f.open();
  await f.inbox(store).flush();
  assert.equal(await f.inbox(store).work(), false);
  assert.equal(f.sent.length, 1, 'completed replies must not replay on another restart');
});

test('same message replay across restart is ignored; same URL with a new note appends once', async t => {
  const f = setup(t);
  let store = f.open();
  const first = update(501, 'Synthetic note A https://example.com/shared?utm_source=first&id=7');
  first.message.message_id = 21;
  f.inbox(store).ingest(first);
  await f.inbox(store).work();
  await flushAll(f.inbox(store), store);
  f.close(store);
  store = f.open();
  const inbox = f.inbox(store);
  const replay = structuredClone(first);
  replay.update_id = 601;
  replay.message.text = 'A duplicate delivery must not overwrite the stored original https://example.com/shared?id=7';
  inbox.ingest(replay);
  inbox.ingest(first); // Old update IDs must not move the polling offset backwards.
  f.advance(60);
  const second = update(602, 'Synthetic note B https://example.com/shared?utm_source=second&id=7');
  second.message.message_id = 22;
  second.message.date += 60;
  inbox.ingest(second);
  inbox.ingest(second);
  await inbox.work();
  await flushAll(inbox, store);
  assert.equal(store.offset(), 603);
  assert.equal(f.notion.creates, 1);
  assert.equal(f.notion.appends, 1);
  assert.equal(store.events().length, 2);
  assert.deepEqual(store.events().map(event => event.raw_text), [first.message.text, second.message.text]);
  assert.ok(store.events().every(event => event.state === 'done'));
  const page = [...f.notion.pages.values()][0];
  assert.deepEqual(page.events.map(event => event.raw_text), [first.message.text, second.message.text]);
  assert.deepEqual([...page.markers], ['42:21:1', '42:22:1']);
  assert.equal(f.sent.length, 2);
  assert.notEqual(store.events()[0].received_at, store.events()[1].received_at);
  assert.notEqual(store.events()[0].shared_at, store.events()[1].shared_at);
});

test('Notion and Telegram rate-limit pauses survive restart and resume only when due', async t => {
  const f = setup(t);
  let store = f.open();
  let sendAttempts = 0;
  const send = f.telegram.send.bind(f.telegram);
  f.telegram.send = async (...args) => {
    sendAttempts++;
    if (sendAttempts === 1) throw new ApiError('synthetic_rate_limit', 429, 30);
    return send(...args);
  };
  f.notion.failure = 'rate';
  f.inbox(store).ingest(update(31));
  await f.inbox(store).work();
  await f.inbox(store).flush();
  assert.equal(store.events()[0].state, 'pending');
  assert.equal(Number(store.get('notion_pause')), INITIAL_TIME + 30);
  assert.equal(Number(store.get('telegram_pause')), INITIAL_TIME + 30);
  f.close(store);
  store = f.open();
  f.notion.failure = null;
  assert.equal(await f.inbox(store).work(), false);
  await f.inbox(store).flush();
  assert.equal(f.notion.creates, 1);
  assert.equal(sendAttempts, 1);
  f.advance(31);
  await f.inbox(store).work();
  await flushAll(f.inbox(store), store);
  assert.equal(f.notion.pages.size, 1);
  assert.equal(store.events()[0].state, 'done');
  assert.equal(store.events()[0].attempts, 2);
  assert.equal(sendAttempts, 2, 'one rejected send followed by one aggregate notification');
});

test('accepted create with lost response reconciles after restart without another create', async t => {
  const f = setup(t);
  let store = f.open();
  f.notion.failure = 'after';
  f.inbox(store).ingest(update(41));
  await f.inbox(store).work();
  assert.equal(store.events()[0].state, 'uncertain');
  assert.equal(f.notion.creates, 1);
  f.close(store);
  store = f.open();
  f.notion.failure = null;
  f.advance();
  await f.inbox(store).work();
  await flushAll(f.inbox(store), store);
  assert.equal(store.events()[0].state, 'done');
  assert.equal(f.notion.creates, 1);
  assert.equal(f.notion.appends, 0);
  assert.equal([...f.notion.pages.values()][0].events.length, 1);
});

test('accepted append with lost response preserves later notes and serializes the same URL', async t => {
  const f = setup(t);
  let store = f.open();
  f.inbox(store).ingest(update(51, 'First note https://example.com/same'));
  await f.inbox(store).work();
  f.notion.failure = 'after';
  f.inbox(store).ingest(update(52, 'Second note https://example.com/same'));
  await f.inbox(store).work();
  f.inbox(store).ingest(update(53, 'Third note https://example.com/same'));
  f.inbox(store).ingest(update(54, 'Independent note https://example.com/other'));
  f.notion.failure = null;
  await f.inbox(store).work();
  assert.deepEqual(store.events().map(event => event.state), ['done', 'uncertain', 'pending', 'done']);
  assert.equal(f.notion.appends, 1);
  f.close(store);
  store = f.open();
  f.advance();
  await f.inbox(store).work();
  assert.equal(f.notion.appends, 1, 'reconciliation must not append the second note again');
  await f.inbox(store).work();
  assert.equal(f.notion.appends, 2);
  assert.equal(f.notion.creates, 2);
  assert.ok(store.events().every(event => event.state === 'done'));
  const page = f.notion.pages.get(store.events()[0].source_key);
  assert.deepEqual(page.events.map(event => event.id), ['42:51:1', '42:52:1', '42:53:1']);
});

test('unconfirmed create never auto-replays across restarts and eventually requires review', async t => {
  const f = setup(t);
  let store = f.open();
  f.notion.failure = 'before';
  f.inbox(store).ingest(update(61, 'Unconfirmed note https://example.com/unconfirmed'));
  await f.inbox(store).work();
  f.inbox(store).ingest(update(62, 'Later note https://example.com/unconfirmed'));
  for (let attempt = 2; attempt <= 12; attempt++) {
    f.close(store);
    store = f.open();
    f.advance();
    await f.inbox(store).work();
  }
  assert.equal(f.notion.creates, 1);
  assert.deepEqual(store.events().map(event => event.state), ['review', 'pending']);
  assert.equal(store.events()[0].attempts, 12);
  assert.equal(await f.inbox(store).work(), false);
  assert.throws(() => maintain(store, ['retry', '42:61:1']), /confirm-absent/);
  assert.equal(store.events()[0].state, 'review');
  assert.ok(store.events().every(event => event.raw_text.includes('note')));
});

test('blocked reply survives restart; retry-replies sends only the unfinished notification', async t => {
  const f = setup(t);
  let store = f.open();
  f.inbox(store).ingest(update(71));
  await f.inbox(store).work();
  const send = f.telegram.send.bind(f.telegram);
  let attempts = 0;
  f.telegram.send = async (...args) => {
    attempts++;
    if (attempts === 1) throw new ApiError('synthetic_chat_blocked', 403);
    return send(...args);
  };
  await f.inbox(store).flush();
  assert.deepEqual(store.db.prepare('SELECT state FROM replies ORDER BY rowid').all().map(row => row.state), ['blocked']);
  f.close(store);
  store = f.open();
  await f.inbox(store).flush();
  assert.equal(attempts, 1);
  maintain(store, ['retry-replies']);
  await f.inbox(store).flush();
  await f.inbox(store).flush();
  assert.equal(attempts, 2);
  assert.equal(f.sent.length, 1);
  assert.ok(f.sent.every(reply => reply.replyToMessageId === 71));
  assert.equal(f.notion.creates, 1);
  assert.ok(store.db.prepare('SELECT state FROM replies').all().every(row => row.state === 'sent'));
});

test('one-shot abrupt exit leaves recoverable WAL and uncertain write before reconciliation', async t => {
  const f = setup(t);
  const incoming = update(81, 'Synthetic crash recovery note https://example.com/crash');
  const script = `
    import assert from 'node:assert/strict';
    import { writeSync } from 'node:fs';
    import { Store } from ${JSON.stringify(new URL('../src/store.mjs', import.meta.url).href)};
    import { Inbox } from ${JSON.stringify(new URL('../src/inbox.mjs', import.meta.url).href)};
    globalThis.fetch = () => { throw new Error('offline_test_network_forbidden'); };
    const store = new Store(process.argv[1]);
    store.bind(${JSON.stringify(BINDING)});
    const notion = {
      async find() { return null; },
      async create(event) {
        const state = store.events()[0].state;
        assert.equal(state, 'uncertain');
        writeSync(1, JSON.stringify({ event, state }));
        process.exit(0); // Deliberately skip Store.close(), after the durable write-in-flight marker.
      }
    };
    const inbox = new Inbox(store, { async send() { throw new Error('unexpected_send'); } }, notion, 42, () => ${INITIAL_TIME});
    inbox.ingest(${JSON.stringify(incoming)});
    await inbox.work();
    throw new Error('Expected controlled exit was not reached');
  `;
  // Explicitly omit NODE_OPTIONS, credentials, and --env-file. This finite child
  // never starts the bot and has a hard timeout; spawnSync reaps it before return.
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', script, f.file], childOptions());
  assert.ifError(child.error);
  assert.equal(child.signal, null);
  assert.equal(child.status, 0, child.stderr);
  const receipt = JSON.parse(child.stdout);
  assert.equal(receipt.state, 'uncertain');
  assert.ok(existsSync(f.file + '-wal'), 'the test must exercise an unclosed WAL database');
  const store = f.open();
  assert.equal(store.offset(), 82);
  assert.equal(store.events()[0].state, 'uncertain');
  assert.equal(store.events()[0].raw_text, incoming.message.text);
  assert.equal(store.get('binding'), JSON.stringify(BINDING));
  // The mock remote accepted this exact envelope before the simulated crash.
  // Keep that receipt outside SQLite, as a real service would keep its page.
  await f.notion.create(receipt.event);
  f.advance();
  await f.inbox(store).work();
  assert.equal(store.events()[0].state, 'done');
  assert.equal(f.notion.creates, 1);
  assert.equal(f.notion.appends, 0);
  f.close(store);
  integrity(f.file);
});

test('closed-database backup restores to a new path with exact metadata and no duplicate writes', async t => {
  const f = setup(t);
  const store = f.open();
  store.bind(BINDING);
  const first = update(91, 'Backup note A https://example.com/backup?utm_source=a&id=7');
  const second = update(92, 'Backup note B https://example.com/backup?utm_source=b&id=7');
  f.inbox(store).ingest(first);
  await f.inbox(store).work();
  await flushAll(f.inbox(store), store);
  f.advance(60);
  f.inbox(store).ingest(second);
  f.notion.failure = 'after';
  await f.inbox(store).work();
  f.notion.failure = null;
  f.inbox(store).ingest(update(93, 'Backup pending note https://example.com/new'));
  f.inbox(store).ingest(update(94, 'Backup note with no URL'));
  const send = f.telegram.send;
  f.telegram.send = async () => { throw new ApiError('synthetic_rate_limit', 429, 90); };
  await f.inbox(store).flush();
  f.telegram.send = send;
  const before = snapshot(store);
  f.close(store); // The documented backup procedure requires a stopped writer.
  const sourceHash = createHash('sha256').update(readFileSync(f.file)).digest('hex');
  const backupDirectory = join(f.root, 'backup');
  const restoredDirectory = join(f.root, 'restored-new-location');
  assert.equal(existsSync(backupDirectory), false);
  assert.equal(existsSync(restoredDirectory), false);
  cpSync(dirname(f.file), backupDirectory, { recursive: true, force: false, errorOnExist: true });
  cpSync(backupDirectory, restoredDirectory, { recursive: true, force: false, errorOnExist: true });
  const restoredFile = join(restoredDirectory, 'queue.sqlite');
  assert.notEqual(resolve(restoredFile), resolve(f.file));
  integrity(restoredFile);
  const restored = f.open(restoredFile);
  assert.deepEqual(snapshot(restored), before);
  assert.throws(() => restored.bind({ ...BINDING, source: 'different-offline-source' }), /binding_mismatch/);
  restored.bind(BINDING);
  f.advance();
  const inbox = f.inbox(restored);
  await inbox.work(); // Reconcile already accepted second note.
  assert.equal(f.notion.appends, 1);
  await inbox.work(); // Create only the genuinely pending, different URL.
  await flushAll(inbox, restored);
  inbox.ingest({ ...first, update_id: 1001 });
  inbox.ingest({ ...second, update_id: 1002 });
  assert.equal(await inbox.work(), false);
  await inbox.flush();
  assert.equal(f.notion.creates, 2);
  assert.equal(f.notion.appends, 1);
  assert.equal(restored.events().length, 3);
  assert.equal(restored.db.prepare('SELECT count(*) AS n FROM messages').get().n, 4);
  assert.ok(restored.events().every(event => event.state === 'done'));
  assert.equal(f.sent.length, 4);
  assert.equal(f.sent.filter(reply => reply.replyToMessageId === 91).length, 1, 'restore must not resend the completed first message replies');
  assert.equal(createHash('sha256').update(readFileSync(f.file)).digest('hex'), sourceHash, 'restore and resume must not modify the source database');
  assert.equal(createHash('sha256').update(readFileSync(join(backupDirectory, 'queue.sqlite'))).digest('hex'), sourceHash);
  f.close(restored);
  integrity(restoredFile);
});

test('unauthorized senders, chat mismatches, groups and edited updates retain no content or replies', async t => {
  const f = setup(t);
  const store = f.open();
  const inbox = f.inbox(store);
  const rejected = [
    ['other-user', message => { message.from.id = 99; message.chat.id = 99; }],
    ['owner-wrong-chat', message => { message.chat.id = 99; }],
    ['other-user-owner-chat', message => { message.from.id = 99; }],
    ['group', message => { message.chat.type = 'group'; }],
    ['supergroup', message => { message.chat.type = 'supergroup'; message.chat.id = -100123; }],
    ['missing-sender', message => { delete message.from; }],
    ['missing-chat', message => { delete message.chat; }],
    ['edited-message', null, 'edited_message'],
    ['channel-post', null, 'channel_post'],
    ['edited-channel-post', null, 'edited_channel_post'],
  ];
  const sentinels = [];
  for (const [index, [name, change, field = 'message']] of rejected.entries()) {
    const sentinel = `REJECTED_SYNTHETIC_${name}_CONTENT`;
    sentinels.push(sentinel);
    const incoming = update(200 + index, `${sentinel} https://example.com/rejected/${name}`);
    change?.(incoming.message);
    if (field !== 'message') { incoming[field] = incoming.message; delete incoming.message; }
    inbox.ingest(incoming);
    assert.equal(store.offset(), incoming.update_id + 1);
  }
  const invalid = update(300); delete invalid.update_id;
  assert.throws(() => inbox.ingest(invalid), /invalid_update/);
  assert.equal(store.offset(), 210);
  assert.equal(await inbox.work(), false);
  await inbox.flush();
  for (const table of ['messages', 'events', 'sources', 'outbox', 'replies']) {
    assert.equal(store.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0, `${table} must remain empty`);
  }
  assert.equal(f.sent.length, 0);
  assert.equal(f.notion.creates, 0);
  f.close(store);
  const bytes = readFileSync(f.file);
  for (const sentinel of sentinels) assert.equal(bytes.includes(Buffer.from(sentinel)), false);
  const reopened = f.open();
  assert.equal(reopened.events().length, 0);
  await f.inbox(reopened).flush();
  assert.equal(f.sent.length, 0);
});

test('active exclusive lock rejects a second operation and is released on success and failure', async t => {
  const f = setup(t);
  const store = f.open();
  const lock = f.file + '.lock';
  let entered = false;
  await withLock(lock, async () => {
    const bytes = readFileSync(lock, 'utf8');
    const metadata = JSON.parse(bytes);
    assert.equal(metadata.pid, process.pid);
    assert.ok(Number.isFinite(Date.parse(metadata.startedAt)));
    await assert.rejects(withLock(lock, async () => { entered = true; }), /already_running_or_stale_lock/);
    assert.equal(readFileSync(lock, 'utf8'), bytes);
  });
  assert.equal(entered, false);
  assert.equal(existsSync(lock), false);
  await assert.rejects(withLock(lock, async () => { throw new Error('synthetic_action_failure'); }), /synthetic_action_failure/);
  assert.equal(existsSync(lock), false);
  await withLock(lock, async () => store.set('lock-test', 'reacquired'));
  assert.equal(store.get('lock-test'), 'reacquired');
});

test('old and malformed lock files fail closed without deletion or action execution', async t => {
  const f = setup(t);
  f.open();
  const lock = f.file + '.lock';
  for (const content of [JSON.stringify({ pid: 2147483647, startedAt: '2000-01-01T00:00:00.000Z' }), 'synthetic malformed lock']) {
    writeFileSync(lock, content);
    let entered = false;
    await assert.rejects(withLock(lock, async () => { entered = true; }), /already_running_or_stale_lock/);
    assert.equal(entered, false);
    assert.equal(readFileSync(lock, 'utf8'), content);
  }
});

test('a second offline CLI process refuses maintenance while the database lock is active', async t => {
  const f = setup(t);
  const store = f.open();
  f.inbox(store).ingest(update(101, 'Synthetic lock contention note https://example.com/locked'));
  const before = snapshot(store);
  const lock = f.file + '.lock';
  await withLock(lock, async () => {
    const lockBytes = readFileSync(lock, 'utf8');
    const options = childOptions();
    options.env.DB_PATH = f.file;
    const child = spawnSync(process.execPath, [fileURLToPath(new URL('../src/cli.mjs', import.meta.url)), 'status'], options);
    assert.ifError(child.error);
    assert.equal(child.signal, null);
    assert.equal(child.status, 1);
    assert.match(child.stderr, /already_running_or_stale_lock/);
    assert.equal(child.stdout, '');
    assert.equal(readFileSync(lock, 'utf8'), lockBytes);
    assert.deepEqual(snapshot(store), before);
  });
  assert.equal(existsSync(lock), false);
});

test('graceful stop waits for an in-flight poll and retains the returned batch without sending', { timeout: 5000 }, async t => {
  const f = setup(t);
  const store = f.open();
  const stop = new AbortController();
  const poll = deferred();
  const entered = deferred();
  let polls = 0;
  const telegram = { ...f.telegram, async poll() { polls++; entered.resolve(); return poll.promise; } };
  let settled = false;
  const running = run(store, telegram, f.notion, 42, stop.signal).finally(() => { settled = true; });
  try {
    await entered.promise;
    stop.abort();
    await nextTurn();
    assert.equal(settled, false, 'shutdown must wait for the already-started poll');
    poll.resolve([update(111, 'Late poll result https://example.com/late')]);
    await running;
    assert.equal(polls, 1);
    assert.equal(store.offset(), 112);
    assert.equal(store.events()[0].state, 'pending');
    assert.equal(f.notion.creates, 0);
    assert.equal(f.sent.length, 0);
  } finally { stop.abort(); poll.resolve([]); await running; }
  f.close(store);
  const reopened = f.open();
  await f.inbox(reopened).work();
  await flushAll(f.inbox(reopened), reopened);
  assert.equal(reopened.events()[0].state, 'done');
});

for (const outcome of ['success', 'lost-response']) {
  test(`graceful stop during Notion create waits for ${outcome} and preserves the remaining queue`, { timeout: 5000 }, async t => {
    const f = setup(t);
    const store = f.open();
    f.inbox(store).ingest(update(121, 'First shutdown note https://example.com/stop-first'));
    f.inbox(store).ingest(update(122, 'Second shutdown note https://example.com/stop-second'));
    const stop = new AbortController();
    const poll = deferred();
    const write = deferred();
    const entered = deferred();
    const create = f.notion.create.bind(f.notion);
    f.notion.create = async event => {
      assert.equal(store.events()[0].state, 'uncertain');
      const page = await create(event);
      entered.resolve();
      await write.promise;
      if (outcome === 'lost-response') throw new ApiError('synthetic_response_lost');
      return page;
    };
    let settled = false;
    const running = run(store, { ...f.telegram, async poll() { return poll.promise; } }, f.notion, 42, stop.signal)
      .finally(() => { settled = true; });
    try {
      await entered.promise;
      stop.abort();
      await nextTurn();
      assert.equal(settled, false);
      write.resolve();
      await nextTurn();
      assert.equal(settled, false, 'the outstanding poll must also settle');
      poll.resolve([]);
      await running;
      assert.deepEqual(store.events().map(event => event.state), [outcome === 'success' ? 'done' : 'uncertain', 'pending']);
      assert.equal(f.notion.creates, 1);
      assert.equal(f.sent.length, 0);
    } finally { stop.abort(); write.resolve(); poll.resolve([]); await running; }
    f.notion.create = create;
    f.close(store);
    const reopened = f.open();
    f.advance();
    if (outcome === 'lost-response') await f.inbox(reopened).work();
    await f.inbox(reopened).work();
    await flushAll(f.inbox(reopened), reopened);
    assert.ok(reopened.events().every(event => event.state === 'done'));
    assert.equal(f.notion.creates, 2);
    assert.equal(f.notion.appends, 0);
  });
}

test('graceful stop during Telegram send finishes that reply and leaves later replies for restart', { timeout: 5000 }, async t => {
  const f = setup(t);
  const store = f.open();
  f.inbox(store).ingest(update(131));
  f.inbox(store).ingest(update(132, 'https://example.com/second-stop'));
  await f.inbox(store).work();
  await f.inbox(store).work();
  const stop = new AbortController();
  const poll = deferred();
  const sendGate = deferred();
  const entered = deferred();
  const send = f.telegram.send.bind(f.telegram);
  let sends = 0;
  const telegram = {
    async poll() { return poll.promise; },
    async send(...args) { sends++; entered.resolve(); await sendGate.promise; return send(...args); },
  };
  const running = run(store, telegram, f.notion, 42, stop.signal);
  try {
    await entered.promise;
    stop.abort();
    sendGate.resolve();
    poll.resolve([]);
    await running;
    assert.equal(sends, 1);
    assert.deepEqual(store.db.prepare('SELECT state FROM replies ORDER BY rowid').all().map(row => row.state), ['sent', 'pending']);
  } finally { stop.abort(); sendGate.resolve(); poll.resolve([]); await running; }
  f.close(store);
  const reopened = f.open();
  await flushAll(f.inbox(reopened), reopened);
  assert.equal(f.sent.length, 2);
  assert.deepEqual(f.sent.map(reply => reply.replyToMessageId), [131, 132]);
  assert.equal(f.notion.creates, 2);
});

test('fallback edit survives response loss and restart without a second Telegram message', async t => {
  const f = setup(t);
  let store = f.open();
  f.notion.failure = 'rate';
  f.inbox(store).ingest(update(141));
  await f.inbox(store).work();
  await f.inbox(store).flush();
  assert.equal(f.sent.length, 1);
  const messageId = f.sent[0].messageId;
  const edit = f.telegram.edit.bind(f.telegram);
  let editAttempts = 0;
  f.telegram.edit = async (...args) => {
    editAttempts++;
    await edit(...args);
    if (editAttempts === 1) throw new ApiError('synthetic_edit_response_lost');
    return args[2];
  };
  f.notion.failure = null;
  f.advance();
  await f.inbox(store).work();
  await f.inbox(store).flush();
  assert.equal(store.db.prepare('SELECT state FROM replies').get().state, 'pending');
  f.close(store);
  store = f.open();
  f.advance();
  await f.inbox(store).flush();
  assert.equal(f.sent.length, 1);
  assert.equal(editAttempts, 2);
  assert.ok(f.edits.every(row => row.messageId === messageId));
  assert.equal(store.db.prepare('SELECT state FROM replies').get().state, 'sent');
});

test('abrupt exit during initial Telegram send never automatically sends a second copy', async t => {
  const f = setup(t);
  const script = `
    import assert from 'node:assert/strict';
    import { writeSync } from 'node:fs';
    import { Store } from ${JSON.stringify(new URL('../src/store.mjs', import.meta.url).href)};
    import { Inbox } from ${JSON.stringify(new URL('../src/inbox.mjs', import.meta.url).href)};
    globalThis.fetch = () => { throw new Error('offline_test_network_forbidden'); };
    const store = new Store(process.argv[1]);
    const telegram = { async send() {
      const reply = store.db.prepare('SELECT state,telegram_id FROM replies').get();
      assert.equal(reply.state, 'sending'); assert.equal(reply.telegram_id, null);
      writeSync(1, 'synthetic_remote_accepted');
      process.exit(0);
    } };
    const inbox = new Inbox(store, telegram, {}, 42, () => ${INITIAL_TIME});
    inbox.ingest(${JSON.stringify(update(151, '/help'))});
    await inbox.flush();
    throw new Error('Expected controlled exit was not reached');
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', script, f.file], childOptions());
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, 'synthetic_remote_accepted');
  const store = f.open();
  assert.equal(store.db.prepare('SELECT state FROM replies').get().state, 'review');
  maintain(store, ['retry-replies']);
  f.advance();
  await f.inbox(store).flush();
  assert.equal(f.sent.length, 0, 'unknown send outcome cannot be automatically retried');
  assert.equal(store.db.prepare('SELECT state FROM replies').get().state, 'review');
});
