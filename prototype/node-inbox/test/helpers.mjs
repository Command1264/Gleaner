import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { Inbox } from '../src/inbox.mjs';
import { ApiError } from '../src/api.mjs';

export function update(id, text = '想試試 https://example.com/post?utm_source=ig&id=7', user = 42) {
  return { update_id: id, message: { message_id: id, date: 1700000000,
    from: { id: user }, chat: { id: user, type: 'private' }, text } };
}

export class FakeNotion {
  pages = new Map(); creates = 0; appends = 0; failure = null;
  async find(key) { return this.pages.get(key)?.id ?? null; }
  async hasEvent(id, marker) { return [...this.pages.values()].find(p => p.id === id).markers.has(marker); }
  async create(event) {
    this.creates++;
    const id = `page-${this.creates}`;
    if (this.failure === 'before') throw new ApiError('network');
    this.pages.set(event.source_key, { id, markers: new Set([event.id]), events: [event] });
    if (this.failure === 'after') throw new ApiError('network');
    if (this.failure === 'rate') { this.pages.delete(event.source_key); throw new ApiError('rate', 429, 30); }
    return id;
  }
  async append(id, event) {
    this.appends++;
    const p = [...this.pages.values()].find(p => p.id === id);
    p.markers.add(event.id); p.events.push(event);
    if (this.failure === 'after') throw new ApiError('network');
  }
}

export function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'inbox-test-'));
  const file = join(directory, 'queue.sqlite');
  const store = new Store(file);
  const notion = new FakeNotion();
  const sent = [];
  const edits = [];
  const telegram = {
    async send(chat, text, replyToMessageId) { const messageId = sent.length + 1000; sent.push({ chat, text, replyToMessageId, messageId }); return messageId; },
    async edit(chat, text, messageId) { edits.push({ chat, text, messageId }); const reply = sent.find(row => row.messageId === messageId); if (!reply) throw new ApiError('reply_missing', 400); reply.text = text; return messageId; },
  };
  let time = 1800000000;
  const inbox = new Inbox(store, telegram, notion, 42, () => time);
  t.after(() => { store.close(); rmSync(directory, { recursive: true }); });
  return { store, notion, sent, edits, telegram, inbox, file, advance(seconds = 10000) { time += seconds; } };
}
