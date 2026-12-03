import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export class Store {
  constructor(path) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY, raw_text TEXT NOT NULL, received_at TEXT NOT NULL,
        shared_at TEXT NOT NULL, chat_id INTEGER NOT NULL, kind TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sources (
        key TEXT PRIMARY KEY, canonical TEXT NOT NULL UNIQUE, page_id TEXT);
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL,
        message_id TEXT NOT NULL REFERENCES messages(id), source_key TEXT NOT NULL REFERENCES sources(key),
        original_url TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
        next_at REAL NOT NULL DEFAULT 0, reason TEXT);
      CREATE TABLE IF NOT EXISTS outbox (
        id TEXT PRIMARY KEY, chat_id INTEGER NOT NULL, text TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, next_at REAL NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS events_ready ON events(state,next_at);
      `);
    try { this.migrateReplies(); }
    catch (error) { this.db.close(); throw error; }
  }
  migrateReplies() {
    const version = this.db.prepare('PRAGMA user_version').get().user_version;
    if (version > 2) throw new Error('unsupported_schema_version');
    this.tx(() => {
      this.db.exec(`CREATE TABLE IF NOT EXISTS replies (
        message_id TEXT PRIMARY KEY REFERENCES messages(id), chat_id INTEGER NOT NULL,
        text TEXT NOT NULL DEFAULT '', sent_text TEXT, telegram_id INTEGER,
        state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
        next_at REAL NOT NULL DEFAULT 0, grace_at REAL NOT NULL DEFAULT 0, reason TEXT);
        CREATE INDEX IF NOT EXISTS replies_ready ON replies(state,next_at);`);
      if (version < 2) {
        for (const m of this.db.prepare('SELECT * FROM messages').all()) {
          const notifications = this.db.prepare(`SELECT * FROM outbox WHERE id=? OR id IN (
            SELECT kind || ':' || e.id FROM events e CROSS JOIN
            (SELECT 'done' kind UNION ALL SELECT 'failure' UNION ALL SELECT 'review' UNION ALL SELECT 'terminal')
            WHERE e.message_id=?)`).all(`ack:${m.id}`, m.id);
          const events = this.db.prepare('SELECT state FROM events WHERE message_id=?').all(m.id);
          // v1 never saved response IDs; an attempted send may already exist.
          const text = m.kind === 'links' ? '' : notifications.find(r => r.id === `ack:${m.id}`)?.text ?? '';
          const completed = (m.kind === 'links' && events.length > 0 && events.every(e => e.state === 'done')) ||
            (m.kind !== 'links' && notifications.some(r => r.state === 'done'));
          // Even pending/attempts=0 in v1 can mean delivery followed by a crash.
          // Coalesce records, but require review for every unknown legacy ID.
          const state = completed ? 'suppressed' : 'review';
          this.db.prepare('INSERT INTO replies(message_id,chat_id,text,state,reason) VALUES (?,?,?,?,?)')
            .run(m.id, m.chat_id, text, state, state === 'suppressed' ? 'legacy_completed' : state === 'review' ? 'legacy_reply_id_unknown' : null);
        }
        this.db.exec("UPDATE outbox SET state='superseded' WHERE state!='done'; PRAGMA user_version=2;");
      }
      this.db.exec(`UPDATE replies SET state=CASE WHEN telegram_id IS NULL THEN 'review' ELSE 'pending' END,
        reason=CASE WHEN telegram_id IS NULL THEN 'send_outcome_unknown' ELSE 'edit_interrupted' END WHERE state='sending';`);
    });
  }
  queueReply(id, chat, text = '', graceAt = 0) {
    this.db.prepare('INSERT OR IGNORE INTO replies(message_id,chat_id,text,grace_at) VALUES (?,?,?,?)').run(id, chat, text, graceAt);
  }
  tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  get(key) { return this.db.prepare('SELECT value FROM meta WHERE key=?').get(key)?.value; }
  set(key, value) { this.db.prepare('INSERT OR REPLACE INTO meta VALUES (?,?)').run(key, String(value)); }
  offset() { return Number(this.get('offset') ?? 0); }
  bind(identity) {
    const value = JSON.stringify(identity);
    if (this.get('binding') && this.get('binding') !== value) throw new Error('binding_mismatch');
    this.set('binding', value);
  }
  notify(id, chat, text) {
    if (!id.startsWith('ack:')) throw new Error('unsupported_notification');
    this.queueReply(id.slice(4), chat, text);
  }
  replyTarget(row) {
    // Validate the persisted relationship, never fall back to an unthreaded send.
    const message = this.db.prepare('SELECT id,chat_id FROM messages WHERE id=?').get(row.message_id);
    if (!message || message.chat_id !== row.chat_id) return null;
    const match = /^([1-9]\d*):([1-9]\d*)$/u.exec(message.id);
    if (!match || Number(match[1]) !== row.chat_id) return null;
    const id = Number(match[2]);
    return Number.isSafeInteger(id) ? id : null;
  }
  events() {
    return this.db.prepare(`SELECT e.*,m.raw_text,m.received_at,m.shared_at,m.chat_id,s.canonical,s.page_id
      FROM events e JOIN messages m ON m.id=e.message_id JOIN sources s ON s.key=e.source_key ORDER BY e.seq`).all();
  }
  ready(now) {
    return this.db.prepare(`SELECT e.*,m.raw_text,m.received_at,m.shared_at,m.chat_id,s.canonical,s.page_id
      FROM events e JOIN messages m ON m.id=e.message_id JOIN sources s ON s.key=e.source_key
      WHERE e.state IN ('pending','uncertain') AND e.next_at<=?
      AND NOT EXISTS(SELECT 1 FROM events prev WHERE prev.source_key=e.source_key AND prev.seq<e.seq AND prev.state!='done')
      ORDER BY e.next_at,e.seq LIMIT 1`).get(now);
  }
  change(id, state, nextAt, reason = null) {
    this.db.prepare('UPDATE events SET state=?,next_at=?,reason=? WHERE id=?').run(state, nextAt, reason, id);
  }
  summary() {
    return this.db.prepare('SELECT state,count(*) AS count FROM events GROUP BY state').all();
  }
  close() { this.db.close(); }
}
