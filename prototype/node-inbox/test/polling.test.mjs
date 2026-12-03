import test from 'node:test';
import assert from 'node:assert/strict';
import { PollCursor } from '../src/polling.mjs';
import { Store } from '../src/store.mjs';
import { Inbox } from '../src/inbox.mjs';
import { fixture, update } from './helpers.mjs';
import { run } from '../src/runtime.mjs';
import { ApiError } from '../src/api.mjs';
import { spawnSync } from 'node:child_process';

const WEEK = 7 * 24 * 3600000;
function clocked() {
  let wall = 1800000000000, mono = 1000;
  return { cursor: new PollCursor(() => wall, () => mono),
    advance(ms, monotonicMs = ms) { wall += ms; mono += monotonicMs; } };
}
function deliver(cursor, inbox, batch, expected) {
  const request = cursor.begin();
  assert.equal(request.offset, expected);
  cursor.commit(request, batch, inbox);
  return request;
}

test('lower and higher random generations after idle; no timestamps needed for legacy database', t => {
  const f = fixture(t), c = clocked();
  f.store.set('offset', 900000); // Legacy high-water mark, no cursor timestamp.
  deliver(c.cursor, f.inbox, [update(10)], 0);
  assert.equal(f.store.offset(), 11);
  deliver(c.cursor, f.inbox, [], 11);
  c.advance(WEEK);
  deliver(c.cursor, f.inbox, [update(3)], 0);
  deliver(c.cursor, f.inbox, [], 4);
  c.advance(WEEK);
  deliver(c.cursor, f.inbox, [update(999999)], 0);
  assert.equal(f.store.events().length, 3);
  assert.equal(f.store.offset(), 1000000);
});

test('sleep after commit, sleep awaiting response, either clock rollback, and slow request recover at head', t => {
  const f = fixture(t);
  for (const [wall, mono, duringRequest] of [
    [WEEK, WEEK, false], [WEEK, WEEK, true],
    [-1, 100, false], [100, -1, false], [WEEK, 0, false], [0, WEEK, false],
    [3600000, 3600000, true],
  ]) {
    const c = clocked();
    const request = c.cursor.begin();
    if (duringRequest) c.advance(wall, mono);
    c.cursor.commit(request, [update(100)], f.inbox);
    if (!duringRequest) c.advance(wall, mono);
    deliver(c.cursor, f.inbox, [update(2)], 0);
  }
  assert.equal(f.store.events().length, 2);
});

test('stale/reused requests and invalid/out-of-order batches cannot change data or regress offset', t => {
  const f = fixture(t), c = clocked().cursor;
  assert.throws(() => c.commit(null, [], f.inbox), /stale_poll/);
  const stale = c.begin();
  deliver(c, f.inbox, [update(20)], 0);
  assert.throws(() => c.commit(stale, [update(1)], f.inbox), /stale_poll/);
  const request = c.begin();
  for (const batch of [[update(22), update(21)], [update(21), update(21)],
    [{ update_id: -1 }], [{ update_id: Number.MAX_SAFE_INTEGER }], [{}], null]) {
    assert.throws(() => c.commit(request, batch, f.inbox), /invalid_poll/);
    assert.equal(f.store.offset(), 21);
    assert.equal(f.store.events().length, 1);
  }
  c.commit(request, [update(21)], f.inbox);
  assert.throws(() => c.commit(request, [update(21)], f.inbox), /stale_poll/);
  assert.throws(() => f.inbox.ingestBatch([], -1), /invalid_poll/);
  c.recover();
  deliver(c, f.inbox, [update(21)], 0);
  assert.equal(f.store.events().length, 2);
});

test('batch failure before offset commit rolls back messages/events/replies; restart replays once', t => {
  const f = fixture(t), c = clocked().cursor;
  f.store.set('offset', 900);
  const originalAccept = f.inbox.accept;
  f.inbox.accept = function(m) { originalAccept.call(this, m); if (m.message_id === 2) throw new Error('simulated_crash'); };
  assert.throws(() => deliver(c, f.inbox, [update(1), update(2)], 0), /simulated_crash/);
  assert.equal(f.store.offset(), 900);
  for (const table of ['messages', 'events', 'replies', 'sources']) assert.equal(f.store.db.prepare(`SELECT count(*) n FROM ${table}`).get().n, 0);
  f.inbox.accept = originalAccept;
  const set = f.store.set;
  f.store.set = function(key, value) { set.call(this, key, value); if (key === 'offset') throw new Error('before_commit'); };
  assert.throws(() => deliver(c, f.inbox, [update(1), update(2)], 0), /before_commit/);
  assert.equal(f.store.offset(), 900);
  assert.equal(f.store.events().length, 0);
  f.store.set = set;
  deliver(c, f.inbox, [update(1), update(2)], 0);
  // Simulate crash after commit, before the next request confirms the batch.
  const reopened = new Store(f.file);
  try {
    const inbox = new Inbox(reopened, f.telegram, f.notion, 42);
    const restarted = new PollCursor();
    deliver(restarted, inbox, [update(1), update(2)], 0);
    assert.equal(reopened.events().length, 2);
    assert.equal(reopened.db.prepare('SELECT count(*) n FROM replies').get().n, 2);
    deliver(restarted, inbox, [], 3);
  } finally { reopened.close(); }
});

test('queue with >100 lower IDs drains fully; acknowledgements never precede durable acceptance', t => {
  const f = fixture(t), cursor = new PollCursor();
  f.store.set('offset', 50000);
  let queue = Array.from({ length: 253 }, (_, i) => update(i + 1));
  const offsets = [];
  while (queue.length) {
    const request = cursor.begin(); offsets.push(request.offset);
    if (request.offset) {
      for (const u of queue.filter(u => u.update_id < request.offset)) {
        assert.ok(f.store.db.prepare('SELECT id FROM messages WHERE id=?').get(`42:${u.message.message_id}`));
      }
      queue = queue.filter(u => u.update_id >= request.offset);
    }
    cursor.commit(request, queue.slice(0, 100), f.inbox);
  }
  assert.deepEqual(offsets, [0, 101, 201, 254]);
  assert.equal(f.store.events().length, 253);
  assert.equal(cursor.begin().offset, 0);
});

test('fresh positive-offset response may legitimately fall back to lower queue head', t => {
  const f = fixture(t), cursor = new PollCursor();
  deliver(cursor, f.inbox, [update(50000)], 0);
  const queue = Array.from({ length: 205 }, (_, i) => update(i + 1));
  deliver(cursor, f.inbox, queue.slice(0, 100), 50001);
  assert.equal(f.store.offset(), 101);
  deliver(cursor, f.inbox, queue.slice(100, 200), 101);
  deliver(cursor, f.inbox, queue.slice(200), 201);
  deliver(cursor, f.inbox, [], 206);
  assert.equal(f.store.events().length, 206);
});

test('unknown and unauthorized updates advance durable batch without retaining content', t => {
  const f = fixture(t), c = new PollCursor();
  const group = update(3); group.message.chat.type = 'group';
  deliver(c, f.inbox, [{ update_id: 1, callback_query: { data: 'not retained' } }, update(2, 'secret', 99), group], 0);
  assert.equal(f.store.offset(), 4);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM messages').get().n, 0);
  deliver(c, f.inbox, [], 4);
});

test('live polling path ignores persisted high offset and recovers at head after API error', async t => {
  const f = fixture(t), stop = new AbortController(), offsets = [];
  f.store.set('offset', 90000);
  const telegram = { ...f.telegram, async poll(offset) {
    offsets.push(offset);
    if (offsets.length === 1) return [update(100)];
    if (offsets.length === 2) throw new ApiError('network');
    if (offsets.length === 3) return [update(100)];
    stop.abort(); return [];
  } };
  await run(f.store, telegram, { async check() { throw new ApiError('network'); } }, 42, stop.signal, async () => {}, () => {});
  assert.deepEqual(offsets, [0, 101, 0, 101]);
  assert.equal(f.store.events().length, 1);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM replies').get().n, 1);
});

test('abrupt process exit halfway through transaction or just after commit safely replays', t => {
  const f = fixture(t);
  for (const phase of ['partial', 'committed']) {
    const code = `
      import { Store } from ${JSON.stringify(new URL('../src/store.mjs', import.meta.url).href)};
      import { Inbox } from ${JSON.stringify(new URL('../src/inbox.mjs', import.meta.url).href)};
      const store = new Store(${JSON.stringify(f.file)});
      const inbox = new Inbox(store, {}, {}, 42);
      const original = inbox.accept;
      inbox.accept = function(m) {
        original.call(this, m);
        if (${JSON.stringify(phase)} === 'partial') process.exit(17);
      };
      inbox.ingestBatch(${JSON.stringify([update(1), update(2)])}, 0);
      process.exit(18);
    `;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', timeout: 10000 });
    assert.equal(result.status, phase === 'partial' ? 17 : 18, result.stderr);
    assert.equal(f.store.events().length, phase === 'partial' ? 0 : 2);
    assert.equal(f.store.offset(), phase === 'partial' ? 0 : 3);
  }
  deliver(new PollCursor(), f.inbox, [update(1), update(2)], 0);
  assert.equal(f.store.events().length, 2);
});
