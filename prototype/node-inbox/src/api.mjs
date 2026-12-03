import { setTimeout as sleep } from 'node:timers/promises';
import { createTitleResolver, localTitle, sanitizeTitle } from './titles.mjs';

export class ApiError extends Error {
  constructor(code, status = 0, retryAfter = null) {
    // Never keep API response bodies, request URLs (Telegram embeds the token), or raw errors.
    super(code); Object.assign(this, { code, status, retryAfter });
  }
}

export async function request(url, options = {}, fetcher = fetch) {
  try {
    const { telegramEdit = false, ...requestOptions } = options;
    const response = await fetcher(url, {
      ...requestOptions, redirect: 'error', signal: AbortSignal.timeout(options.timeout ?? 20000),
      headers: { 'Content-Type': 'application/json', ...options.headers },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    let data;
    try { data = await response.json(); } catch { throw new ApiError('invalid_response', response.ok ? 0 : response.status); }
    if (!response.ok || data.ok === false) {
      // Only the exact Telegram edit no-op is safe to treat as success.
      const notModified = new Set([
        'Bad Request: message is not modified',
        'Bad Request: message is not modified: specified new message content and reply markup are exactly the same as a current content and reply markup of the message',
      ]);
      if (telegramEdit && response.status === 400 && data.error_code === 400 && notModified.has(data.description)) {
        throw new ApiError('telegram_not_modified', 400);
      }
      const retry = Number(response.headers.get('retry-after') ?? data.parameters?.retry_after);
      throw new ApiError('remote_error', response.status >= 400 ? response.status : data.error_code ?? 0,
        Number.isFinite(retry) && retry >= 0 ? retry : null);
    }
    return data;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError('network');
  }
}

export class Telegram {
  constructor(token, fetcher = fetch, wait = sleep) { this.base = `https://api.telegram.org/bot${token}/`; this.fetcher = fetcher; this.wait = wait; }
  async call(method, body = {}, signal) {
    if (signal?.aborted) throw new ApiError('stopped_before_send');
    return (await request(this.base + method, { method: 'POST', body, telegramEdit: method === 'editMessageText', timeout: method === 'getUpdates' ? 40000 : 20000 }, this.fetcher)).result;
  }
  async check() {
    const me = await this.call('getMe');
    const hook = await this.call('getWebhookInfo');
    if (hook.url) throw new ApiError('webhook_exists', 400);
    if (!Number.isSafeInteger(me?.id)) throw new ApiError('invalid_response');
    return me.id;
  }
  async poll(offset) {
    const result = await this.call('getUpdates', { offset, timeout: 25, allowed_updates: ['message'] });
    if (!Array.isArray(result)) throw new ApiError('invalid_response');
    return result;
  }
  validateTarget(chat, messageId) {
    if (!Number.isSafeInteger(chat) || chat <= 0 || !Number.isSafeInteger(messageId) || messageId <= 0) {
      throw new ApiError('invalid_reply_target', 400);
    }
  }
  validateMessage(result, chat, expectedId) {
    if (!Number.isSafeInteger(result?.message_id) || result.message_id <= 0 ||
        (expectedId !== undefined && result.message_id !== expectedId) ||
        (result.chat !== undefined && result.chat?.id !== chat)) throw new ApiError('invalid_response');
    return result.message_id;
  }
  async send(chat, text, replyToMessageId, signal) {
    this.validateTarget(chat, replyToMessageId);
    if (signal?.aborted) throw new ApiError('stopped_before_send');
    // Pace before sending so the receipt can be persisted without a post-send delay.
    await this.wait(1100);
    const result = await this.call('sendMessage', { chat_id: chat, text, link_preview_options: { is_disabled: true },
      reply_parameters: { message_id: replyToMessageId, allow_sending_without_reply: false } }, signal);
    return this.validateMessage(result, chat);
  }
  async edit(chat, text, messageId, signal) {
    this.validateTarget(chat, messageId);
    if (signal?.aborted) throw new ApiError('stopped_before_send');
    await this.wait(1100);
    try {
      const result = await this.call('editMessageText', { chat_id: chat, message_id: messageId, text,
        link_preview_options: { is_disabled: true } }, signal);
      return this.validateMessage(result, chat, messageId);
    } catch (error) {
      if (error instanceof ApiError && error.code === 'telegram_not_modified') return messageId;
      throw error;
    }
  }
}

export const SCHEMA = { Name: 'title', URL: 'url', OriginalURL: 'rich_text', Key: 'rich_text', ReceivedAt: 'date', Status: 'select' };
const rich = text => [{ type: 'text', text: { content: text } }];
export function eventBlocks(event) {
  const content = `原始網址：${event.original_url}\n收件時間：${event.received_at}\n分享時間：${event.shared_at}\n原始分享文字（包含備註）：\n${event.raw_text}`;
  // A single toggle is the event envelope. Its marker and full children travel in ONE request.
  // Each rich_text part uses <=1800 UTF-16 units, below Notion's 2000-character limit.
  const chunks = [];
  for (let i = 0; i < content.length;) {
    let end = Math.min(i + 1800, content.length);
    if (end < content.length && /[\uD800-\uDBFF]/u.test(content[end - 1])) end--;
    chunks.push({ object: 'block', type: 'paragraph', paragraph: { rich_text: rich(content.slice(i, end)) } }); i = end;
  }
  return [{ object: 'block', type: 'toggle', toggle: { rich_text: rich(`inbox-event:${event.id}`), children: chunks } }];
}

export class Notion {
  constructor(token, source, fetcher = fetch, wait = sleep, resolveTitle = createTitleResolver()) {
    Object.assign(this, { token, source, fetcher, wait, resolveTitle });
  }
  async call(path, method = 'GET', body, signal) {
    if (signal?.aborted) throw new ApiError('stopped_before_send');
    await this.wait(400);
    if (signal?.aborted) throw new ApiError('stopped_before_send');
    return request(`https://api.notion.com/v1/${path}`, {
      method, body, headers: { Authorization: `Bearer ${this.token}`, 'Notion-Version': '2026-03-11' },
    }, this.fetcher);
  }
  async check() {
    const schema = await this.call(`data_sources/${this.source}`);
    for (const [name, type] of Object.entries(SCHEMA)) {
      if (schema.properties?.[name]?.type !== type) throw new ApiError('schema_mismatch', 400);
    }
    if (!schema.properties.Status.select.options.some(o => o.name === '待整理')) throw new ApiError('status_option_missing', 400);
  }
  async find(key) {
    const data = await this.call(`data_sources/${this.source}/query`, 'POST', { filter: { property: 'Key', rich_text: { equals: key } }, page_size: 2 });
    if (!Array.isArray(data.results)) throw new ApiError('invalid_response');
    if (data.results.length > 1 || data.has_more) throw new ApiError('duplicate_source_pages', 400);
    return data.results[0]?.id ?? null;
  }
  async hasEvent(page, marker, signal) {
    let cursor;
    do {
      if (signal?.aborted) return false;
      const data = await this.call(`blocks/${page}/children?page_size=100${cursor ? `&start_cursor=${encodeURIComponent(cursor)}` : ''}`, 'GET', undefined, signal);
      if (!Array.isArray(data.results)) throw new ApiError('invalid_response');
      for (const block of data.results) {
        const text = (block.toggle?.rich_text ?? []).map(part => part.plain_text ?? part.text?.content ?? '').join('');
        if (text === `inbox-event:${marker}`) return true;
      }
      cursor = data.has_more ? data.next_cursor : null;
      if (data.has_more && !cursor) throw new ApiError('invalid_pagination');
    } while (cursor);
    return false;
  }
  async create(event, signal) {
    if (signal?.aborted) throw new ApiError('stopped_before_send');
    let name = localTitle(event);
    try {
      const candidate = sanitizeTitle(await this.resolveTitle(event, signal));
      if (candidate) name = candidate;
    } catch {
      // Metadata is optional: a failed provider must not lose the incoming link.
    }
    if (signal?.aborted) throw new ApiError('stopped_before_send');
    const original = [];
    for (let i = 0; i < event.original_url.length; i += 1800) original.push(...rich(event.original_url.slice(i, i + 1800)));
    const properties = {
      Name: { title: rich(name) },
      // Very long URLs remain complete in OriginalURL/children; Notion URL properties cap at 2000.
      URL: { url: event.canonical.length <= 2000 ? event.canonical : null },
      OriginalURL: { rich_text: original }, Key: { rich_text: rich(event.source_key) },
      ReceivedAt: { date: { start: event.received_at } }, Status: { select: { name: '待整理' } },
    };
    const data = await this.call('pages', 'POST', { parent: { type: 'data_source_id', data_source_id: this.source }, properties, children: eventBlocks(event) }, signal);
    if (typeof data.id !== 'string') throw new ApiError('invalid_response');
    return data.id;
  }
  async append(page, event, signal) { await this.call(`blocks/${page}/children`, 'PATCH', { children: eventBlocks(event) }, signal); }
}
