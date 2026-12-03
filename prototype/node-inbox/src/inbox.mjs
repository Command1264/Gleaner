import { createHash } from 'node:crypto';
import { canonicalize, extractUrls } from './urls.mjs';
import { ApiError } from './api.mjs';

const MAX_ATTEMPTS = 12;
const backoff = attempts => Math.min(3600, 2 ** Math.min(attempts, 12)) + Math.random();

export class Inbox {
  constructor(store, telegram, notion, owner, clock = () => Date.now() / 1000) {
    Object.assign(this, { store, telegram, notion, owner, clock });
  }
  ingest(update) {
    if (!Number.isSafeInteger(update?.update_id)) throw new Error('invalid_update');
    this.store.tx(() => {
      const m = update.message;
      // Unknown update types, groups and unauthorized users are acknowledged without retaining their content.
      if (m?.from?.id === this.owner && m?.chat?.id === this.owner && m.chat.type === 'private' && Number.isSafeInteger(m.message_id) && m.message_id > 0) {
        this.accept(m);
      }
      this.store.set('offset', Math.max(this.store.offset(), update.update_id + 1));
    });
  }
  ingestBatch(batch, requestedOffset) {
    if (!Array.isArray(batch) || !Number.isSafeInteger(requestedOffset) || requestedOffset < 0) throw new Error('invalid_poll_batch');
    // Telegram may legitimately fall back to queue head for an out-of-range offset.
    let previous = -1;
    for (const update of batch) {
      if (!Number.isSafeInteger(update?.update_id) || update.update_id < 0 ||
          update.update_id >= Number.MAX_SAFE_INTEGER || update.update_id <= previous) throw new Error('invalid_poll_batch');
      previous = update.update_id;
    }
    this.store.tx(() => {
      for (const update of batch) {
        const m = update.message;
        if (m?.from?.id === this.owner && m?.chat?.id === this.owner && m.chat.type === 'private' && Number.isSafeInteger(m.message_id) && m.message_id > 0) this.accept(m);
      }
      // Empty response confirms the previous batch. Return to queue-head discovery.
      // Never compare independent Telegram update_id generations with Math.max.
      this.store.set('offset', batch.length ? previous + 1 : 0);
    });
  }
  accept(m) {
    const id = `${m.chat.id}:${m.message_id}`;
    const text = m.text ?? m.caption ?? '';
    const received = new Date(this.clock() * 1000).toISOString();
    const shared = new Date((Number.isFinite(m.date) ? m.date : this.clock()) * 1000).toISOString();
    const urls = extractUrls(m);
    const command = text.trim().split(/\s+/)[0];
    const kind = command === '/status' ? 'status' : command === '/start' || command === '/help' ? 'help' : urls.length ? 'links' : 'no_url';
    const inserted = this.store.db.prepare('INSERT OR IGNORE INTO messages VALUES (?,?,?,?,?,?)').run(id, text, received, shared, m.chat.id, kind);
    if (!inserted.changes) return;
    if (kind === 'help') {
      this.store.notify(`ack:${id}`, m.chat.id, '把網址與備註分享給我即可；可一次傳多個網址。可另加「標題：你的名稱」指定名稱。相同網址會保留每次分享的原文與時間。/status 查看同步狀態。不下載影片，也不呼叫 AI。');
      return;
    }
    if (kind === 'status') {
      const notificationReview = this.store.db.prepare("SELECT count(*) n FROM replies WHERE state IN ('review','blocked')").get().n;
      const counts = this.store.summary().map(row => `${row.state}: ${row.count}`).join('；') || '尚無網址';
      this.store.notify(`ack:${id}`, m.chat.id, `本機同步狀態：${counts}。pending 等待重試；uncertain 查核中；blocked/review 需在本機處理。通知待處理：${notificationReview}。`);
      return;
    }
    if (!urls.length) {
      this.store.notify(`ack:${id}`, m.chat.id, '沒有找到有效的 http/https 網址。原文已留在本機，尚未寫入 Notion；請重新分享含網址的訊息。');
      return;
    }
    const seen = new Set();
    for (const url of urls) {
      const canonical = canonicalize(url);
      const key = createHash('sha256').update(canonical).digest('hex');
      if (seen.has(key)) continue;
      seen.add(key);
      this.store.db.prepare('INSERT OR IGNORE INTO sources(key,canonical) VALUES (?,?)').run(key, canonical);
      this.store.db.prepare('INSERT INTO events(id,message_id,source_key,original_url) VALUES (?,?,?,?)').run(`${id}:${seen.size}`, id, key, url);
    }
    this.store.queueReply(id, m.chat.id, '', this.clock() + 15);
  }
  async work(signal) {
    if (signal?.aborted) return false;
    if (Number(this.store.get('notion_pause') ?? 0) > this.clock()) return false;
    const e = this.store.ready(this.clock());
    if (!e) return false;
    let writing = false;
    let page = e.page_id;
    const attempt = e.attempts + 1;
    this.store.db.prepare('UPDATE events SET attempts=? WHERE id=?').run(attempt, e.id);
    try {
      page ??= await this.notion.find(e.source_key);
      if (page && await this.notion.hasEvent(page, e.id, signal)) {
        this.done(e, page, '已確認 Notion 收件'); return true;
      }
      if (e.state === 'uncertain') {
        const state = attempt >= MAX_ATTEMPTS ? 'review' : 'uncertain';
        this.store.change(e.id, state, this.clock() + backoff(attempt), 'write_unconfirmed');
        return true;
      }
      if (signal?.aborted) return false;
      // Commit the uncertain state BEFORE any non-idempotent network call.
      this.store.change(e.id, 'uncertain', this.clock() + 30, 'write_in_flight');
      writing = true;
      if (page) await this.notion.append(page, e, signal);
      else page = await this.notion.create(e, signal);
      this.done(e, page, e.page_id ? '已將本次分享追加至既有頁面' : '已加入 Notion');
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      if (error.code === 'stopped_before_send') {
        this.store.change(e.id, e.state, 0, error.code);
        return false;
      }
      const knownRejected = error.status >= 400 && error.status < 500 && error.status !== 408;
      const transient = error.status === 429 || error.status === 529 || error.status === 409 || error.status === 0 || error.status >= 500;
      let state = (writing && !knownRejected) || e.state === 'uncertain' ? 'uncertain' : transient ? 'pending' : 'blocked';
      if (attempt >= MAX_ATTEMPTS) state = state === 'uncertain' ? 'review' : 'blocked';
      const delay = error.retryAfter ?? backoff(attempt);
      this.store.change(e.id, state, this.clock() + delay, error.code);
      // Rate limits apply to the whole connection, not just this event.
      if (error.status === 429 || error.status === 529) this.store.set('notion_pause', this.clock() + delay);
    }
    return true;
  }
  done(event, page, text) {
    this.store.tx(() => {
      this.store.db.prepare('UPDATE sources SET page_id=? WHERE key=?').run(page, event.source_key);
      this.store.change(event.id, 'done', 0);
    });
  }
  refreshReplies() {
    const rows = this.store.db.prepare(`SELECT r.* FROM replies r JOIN messages m ON m.id=r.message_id
      WHERE m.kind='links' AND r.state NOT IN ('review','blocked','sending','suppressed')`).all();
    for (const row of rows) {
      const events = this.store.db.prepare(`SELECT e.state,e.reason,
        EXISTS(SELECT 1 FROM events prev WHERE prev.source_key=e.source_key AND prev.seq<e.seq
          AND prev.state IN ('blocked','review')) AS dependency_blocked
        FROM events e WHERE e.message_id=?`).all(row.message_id);
      if (!events.length) continue;
      const done = events.filter(e => e.state === 'done').length;
      const total = events.length;
      const count = total > 1 ? `（${done}/${total}）` : '';
      const blocked = events.some(e => ['blocked','review'].includes(e.state) || e.dependency_blocked);
      const uncertain = events.some(e => e.state === 'uncertain');
      const preflight = this.store.get('notion_preflight');
      const failed = events.some(e => e.reason && e.reason !== 'stopped_before_send') || preflight;
      let text;
      if (done === total) text = `已存入 Notion${total > 1 ? `（${total}/${total}）` : ''}。`;
      else if (blocked || preflight === 'blocked') text = `Notion 尚未完成${count}；已存本機，需人工檢查。`;
      else if (uncertain) text = `Notion 結果待確認${count}；已存本機，將自動查核。`;
      else if (failed) text = `Notion 暫時無法同步${count}；已存本機，稍後自動重試。`;
      else {
        if (row.telegram_id === null && this.clock() < row.grace_at) continue;
        text = `Notion 同步中${count}；已存本機。`;
      }
      if (text === row.text && !(row.state === 'sent' && row.sent_text !== text)) continue;
      this.store.db.prepare(`UPDATE replies SET text=?,state=CASE WHEN state='sent' AND sent_text!=? THEN 'pending' ELSE state END
        WHERE message_id=?`).run(text, text, row.message_id);
    }
  }
  async flush(signal) {
    if (signal?.aborted) return;
    this.refreshReplies();
    if (Number(this.store.get('telegram_pause') ?? 0) > this.clock()) return;
    const rows = this.store.db.prepare("SELECT * FROM replies WHERE state='pending' AND text!='' AND next_at<=? ORDER BY rowid LIMIT 5").all(this.clock());
    for (const row of rows) {
      if (signal?.aborted) break;
      if (row.attempts >= MAX_ATTEMPTS) {
        this.store.db.prepare("UPDATE replies SET state='blocked',reason='reply_attempts_exhausted' WHERE message_id=?").run(row.message_id);
        continue;
      }
      const editing = row.telegram_id !== null;
      const attempts = row.attempts + 1;
      // Persist before the non-idempotent initial send, never blindly replay it.
      this.store.db.prepare("UPDATE replies SET state='sending',attempts=?,reason=NULL WHERE message_id=?").run(attempts, row.message_id);
      try {
        const replyToMessageId = this.store.replyTarget(row);
        if (replyToMessageId === null) throw new ApiError('invalid_reply_target', 400);
        if (signal?.aborted) throw new ApiError('stopped_before_send');
        const id = editing
          ? await this.telegram.edit(row.chat_id, row.text, row.telegram_id, signal)
          : await this.telegram.send(row.chat_id, row.text, replyToMessageId, signal);
        if (!Number.isSafeInteger(id) || id <= 0 || (editing && id !== row.telegram_id)) throw new ApiError('invalid_response');
        this.store.db.prepare("UPDATE replies SET state='sent',telegram_id=?,sent_text=?,attempts=0,next_at=0,reason=NULL WHERE message_id=?").run(id, row.text, row.message_id);
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        const stopped = error.code === 'stopped_before_send';
        const rejected = error.status >= 400 && error.status < 500 && error.status !== 408;
        const permanent = rejected && error.status !== 429;
        const state = stopped ? 'pending' : !editing && !rejected ? 'review' : permanent || attempts >= MAX_ATTEMPTS ? 'blocked' : 'pending';
        const nextAt = this.clock() + (error.retryAfter ?? backoff(attempts));
        const reason = state === 'review' ? 'send_outcome_unknown' : error.code;
        this.store.db.prepare('UPDATE replies SET state=?,attempts=?,next_at=?,reason=? WHERE message_id=?')
          .run(state, stopped ? row.attempts : attempts, stopped ? row.next_at : nextAt, reason, row.message_id);
        if (error.status === 429) this.store.set('telegram_pause', nextAt);
        break;
      }
    }
  }
}
