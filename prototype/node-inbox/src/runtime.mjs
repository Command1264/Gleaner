import { openSync, closeSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Inbox } from './inbox.mjs';
import { ApiError } from './api.mjs';
import { PollCursor } from './polling.mjs';

export function loadConfig(env = process.env) {
  for (const key of ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_ALLOWED_USER_ID', 'NOTION_TOKEN', 'NOTION_DATA_SOURCE_ID']) {
    if (!env[key]?.trim()) throw new Error(`missing_${key}`);
  }
  const owner = Number(env.TELEGRAM_ALLOWED_USER_ID);
  if (!Number.isSafeInteger(owner) || owner <= 0 || !/^\d+$/u.test(env.TELEGRAM_ALLOWED_USER_ID)) throw new Error('invalid_owner');
  const source = env.NOTION_DATA_SOURCE_ID;
  if (!/^(?:[\da-f]{32}|[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})$/iu.test(source)) throw new Error('invalid_data_source_id');
  return { owner, source: source.replaceAll('-', '').toLowerCase(), telegramToken: env.TELEGRAM_BOT_TOKEN, notionToken: env.NOTION_TOKEN };
}

export async function withLock(path, action) {
  let fd;
  try { fd = openSync(path, 'wx', 0o600); }
  catch (error) { if (error.code === 'EEXIST') throw new Error('already_running_or_stale_lock'); throw error; }
  try { writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })); return await action(); }
  finally { closeSync(fd); unlinkSync(path); }
}

export function maintain(store, args) {
  const [command, target, confirmation] = args;
  if (command === 'status') {
    return { counts: store.summary(), offset: store.offset(), outbox: store.db.prepare('SELECT state,count(*) AS count FROM outbox GROUP BY state').all(),
      replies: store.db.prepare('SELECT message_id,telegram_id,state,attempts,next_at,reason FROM replies ORDER BY rowid').all(),
      unresolved: store.db.prepare("SELECT id,state,reason,attempts,next_at FROM events WHERE state!='done' ORDER BY seq").all() };
  }
  if (command === 'export' && target) {
    const data = { schemaVersion: 2, exportedAt: new Date().toISOString(), messages: store.db.prepare('SELECT * FROM messages').all(), events: store.events(), replies: store.db.prepare('SELECT * FROM replies').all() };
    writeFileSync(resolve(target), JSON.stringify(data, null, 2), { flag: 'wx', mode: 0o600 });
    return { exported: true };
  }
  if (command === 'retry' && target) {
    const event = store.db.prepare('SELECT state FROM events WHERE id=?').get(target);
    if (!event) throw new Error('event_not_found');
    if (event.state === 'done') throw new Error('already_done');
    if (['uncertain', 'review'].includes(event.state) && confirmation !== '--confirm-absent') throw new Error('requires_--confirm-absent_after_manual_notion_check');
    store.db.prepare("UPDATE events SET state='pending',attempts=0,next_at=0,reason=NULL WHERE id=?").run(target);
    return { retryQueued: true };
  }
  if (command === 'retry-replies') {
    store.db.exec("UPDATE replies SET state='pending',attempts=0,next_at=0 WHERE state='blocked'");
    return { repliesQueued: true };
  }
  throw new Error('usage_status_export_retry_retry-replies');
}

export async function run(store, telegram, notion, owner, signal, wait = sleep, report = code => console.error(code)) {
  const controller = new AbortController();
  const stopped = AbortSignal.any([signal, controller.signal]);
  const inbox = new Inbox(store, telegram, notion, owner);
  const pause = async ms => { try { await wait(ms, undefined, { signal: stopped }); } catch (error) { if (error.name !== 'AbortError') throw error; } };
  let notionReady = false;
  let checkAt = 0;
  const poller = async () => {
    let failures = 0;
    const cursor = new PollCursor();
    while (!stopped.aborted) {
      try {
        const request = cursor.begin();
        const batch = await telegram.poll(request.offset);
        cursor.commit(request, batch, inbox);
        failures = 0;
        if (!batch.length) await pause(200);
      } catch (error) {
        cursor.recover();
        if (!(error instanceof ApiError)) throw error;
        if ([400, 401, 403, 409].includes(error.status)) throw new Error('telegram_access_or_polling_conflict');
        report('telegram_temporarily_unavailable');
        await pause(1000 * (error.retryAfter ?? Math.min(60, 2 ** Math.min(++failures, 6))));
      }
    }
  };
  const worker = async () => {
    while (!stopped.aborted) {
      const now = Date.now() / 1000;
      if (!notionReady && now >= checkAt) {
        try { await notion.check(); notionReady = true; store.set('notion_preflight', ''); }
        catch (error) {
          if (!(error instanceof ApiError)) throw error;
          report(`notion_preflight_${error.code}`);
          store.set('notion_preflight', [400,401,403].includes(error.status) ? 'blocked' : 'temporary');
          checkAt = now + Math.max(60, error.retryAfter ?? 0);
        }
      }
      if (stopped.aborted) break;
      if (notionReady) await inbox.work(stopped);
      if (stopped.aborted) break;
      await inbox.flush(stopped);
      await pause(500);
    }
  };
  const jobs = [poller(), worker()];
  try { await Promise.all(jobs); }
  finally { controller.abort(); await Promise.allSettled(jobs); }
}
