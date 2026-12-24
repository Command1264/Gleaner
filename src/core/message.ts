// 把一個 Telegram update 解析成「分享」與其「事件」（用語見 GLOSSARY.md）。
// 移植自 prototype/node-inbox/src/inbox.mjs 的 ingest／accept，只保留純粹的判斷，不碰儲存。
import { canonicalize, extractUrls } from './urls.ts';
import type { UrlMessage } from './urls.ts';
import { sourceKey } from './keys.ts';

/** Telegram 的檔案物件（photo 的一個尺寸、video、document 等），只列會讀的欄位。 */
export interface TelegramFile {
  file_id?: string;
  file_unique_id?: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
  duration?: number;
  width?: number;
  height?: number;
}

/** Telegram 訊息（只列會讀的欄位；傳進來的資料可能缺欄位，所以多半是選填）。 */
export interface TelegramMessage extends UrlMessage {
  message_id?: number;
  from?: { id?: number };
  chat?: { id?: number; type?: string };
  date?: number;
  edit_date?: number;
  media_group_id?: string;
  photo?: TelegramFile[];
  animation?: TelegramFile;
  video?: TelegramFile;
  document?: TelegramFile;
  voice?: unknown;
  audio?: unknown;
  sticker?: unknown;
  video_note?: unknown;
}

export interface TelegramUpdate {
  update_id?: number;
  message?: TelegramMessage;
  edited_message?: TelegramMessage;
  callback_query?: TelegramCallback;
}

/** 使用者按下回覆下方的按鈕（只列會讀的欄位）。 */
export interface TelegramCallback {
  id?: unknown;
  from?: { id?: unknown };
  data?: unknown;
  message?: { message_id?: unknown; chat?: { id?: unknown } };
}

/**
 * 擁有者按下的按鈕：回傳 callback ID 與按鈕資料；不是擁有者、不是私人聊天裡 Bot 的訊息、或資料格式不對時回 null。
 */
export function ownerCallback(update: TelegramUpdate | null | undefined, ownerId: number): { id: string; data: string } | null {
  const q = update?.callback_query;
  if (!q || typeof q.id !== "string" || !q.id || q.from?.id !== ownerId || q.message?.chat?.id !== ownerId) return null;
  if (typeof q.data !== "string" || q.data.length > 64) return null;
  return { id: q.id, data: q.data };
}

/** 通過 isOwnerMessage 之後保證有這些欄位。 */
export type OwnerMessage = TelegramMessage & { chat: { id: number; type: 'private' }; message_id: number };

/** 下載與保存用的附件資訊。 */
export interface MessageMedia {
  kind: string;
  fileId: string;
  uniqueId: string;
  name: string;
  mime: string | null;
  size: number | null;
  seconds: number | null;
  unsupported?: undefined;
}
/** 不存檔的附件種類（只記一行）。 */
export interface UnsupportedMedia { unsupported: string }
export type MessageAttachmentInfo = MessageMedia | UnsupportedMedia;

/** 一個分享裡的事件（一個網址或一個媒體）。 */
export interface ParsedEvent {
  id: string;
  key: string;
  canonical: string | null;
  originalUrl: string;
  attachment: MessageMedia | null;
  mediaElsewhere: string | null;
  media?: boolean;
}

export interface ParsedShare {
  id: string;
  chatId: number;
  text: string;
  kind: string;
  attachmentNote?: string | null;
  mediaGroupId?: string | null;
  receivedAt: string;
  sharedAt: string;
  events: ParsedEvent[];
}

// 媒體保存（架構第 3 節「媒體保存」）：免費 Notion workspace 單檔 5 MiB；Telegram Bot 只能下載 20 MB 以內。
export const MAX_NOTION_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_TELEGRAM_DOWNLOAD_BYTES = 20 * 1000 * 1000;
// 不存檔的附件種類（只記一行或在回覆說明）。
const UNSUPPORTED = [['voice', '語音'], ['audio', '音樂'], ['sticker', '貼圖'], ['video_note', '圓形影片']] as const;
const DEFAULT_NAMES: Record<string, string> = { photo: 'photo.jpg', video: 'video.mp4', animation: 'animation.mp4', document: 'file' };
const text = (value: unknown, max = 200): string | null => (typeof value === 'string' && value ? value.slice(0, max) : null);
const size = (value: unknown): number | null => (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null);

/**
 * 訊息帶的附件。每則 Telegram 訊息最多一個；照片取最大的尺寸。
 */
export function messageAttachment(m: TelegramMessage | null | undefined): MessageAttachmentInfo | null {
  let kind: string | null = null;
  let file: TelegramFile | null | undefined = null;
  if (Array.isArray(m?.photo) && m.photo.length) {
    kind = 'photo';
    file = m.photo.reduce((best, p) => ((p.width ?? 0) * (p.height ?? 0) >= (best.width ?? 0) * (best.height ?? 0) ? p : best));
  } else {
    // Telegram 傳 GIF 時 animation 與 document 同時出現，animation 先比對。
    for (const candidate of ['animation', 'video', 'document'] as const) {
      if (m?.[candidate]) { kind = candidate; file = m[candidate]; break; }
    }
  }
  if (!kind) {
    const found = UNSUPPORTED.find(([field]) => m?.[field]);
    return found ? { unsupported: found[1] } : null;
  }
  if (typeof file?.file_id !== 'string' || !file.file_id || typeof file.file_unique_id !== 'string' || !file.file_unique_id) {
    return null;
  }
  return { kind, fileId: file.file_id, uniqueId: file.file_unique_id,
    name: text(file.file_name) ?? DEFAULT_NAMES[kind], mime: kind === 'photo' ? 'image/jpeg' : text(file.mime_type, 100),
    size: size(file.file_size), seconds: kind === 'video' || kind === 'animation' ? size(file.duration) : null };
}

const isMedia = (info: MessageAttachmentInfo | null): info is MessageMedia => info !== null && !info.unsupported;

/** 媒體分享的 Key：相簿依 media_group_id（同組進同一頁），單一檔案依 file_unique_id（重傳不變）。 */
export function mediaKey(attachment: Pick<MessageMedia, 'uniqueId'>, mediaGroupId: string | null = null): Promise<string> {
  return sourceKey(mediaGroupId ? `telegram-album:${mediaGroupId}` : `telegram-file:${attachment.uniqueId}`);
}

/** 只接受擁有者私人聊天的一般訊息；編輯、頻道、群組與陌生人一律不保留內容。 */
export function isOwnerMessage(message: TelegramMessage | null | undefined, ownerId: number): message is OwnerMessage {
  return message?.from?.id === ownerId && message?.chat?.id === ownerId &&
    message.chat.type === 'private' && typeof message.message_id === 'number' && Number.isSafeInteger(message.message_id) && message.message_id > 0;
}

export function messageKind(text: string, urls: readonly string[], attachment: MessageAttachmentInfo | null = null): string {
  // 從指令選單點選時可能帶 Bot 名稱（/status@MyBot），去掉後再比對。
  const command = text.trim().split(/\s+/u)[0].replace(/@\w+$/u, '');
  if (command === '/status') return 'status';
  if (command === '/usage') return 'usage';
  if (command === '/pause') return 'pause';
  if (command === '/resume') return 'resume';
  if (command === '/retry') return 'retry';
  if (command === '/export') return 'export';
  if (command === '/backfill') return 'backfill';
  if (command === '/block') return 'block';
  if (command === '/audit') return 'audit';
  if (command === '/find') return 'find';
  if (command === '/start' || command === '/help') return 'help';
  if (urls.length) return 'links';
  return attachment && !attachment.unsupported ? 'media' : 'no_url';
}

/**
 * 編輯過的訊息：不重新收件（原本的分享已經寫入），只提醒一次「編輯不會更新收件匣」。
 * ID 加上「:edit」與原訊息區分；同一則訊息編輯多次只會有一筆、只提醒一次。
 */
function editedShare(m: OwnerMessage, nowSeconds: number): ParsedShare {
  return {
    id: `${m.chat.id}:${m.message_id}:edit`,
    chatId: m.chat.id,
    text: '',
    kind: 'edited',
    receivedAt: new Date(nowSeconds * 1000).toISOString(),
    sharedAt: new Date((typeof m.edit_date === 'number' && Number.isFinite(m.edit_date) ? m.edit_date : nowSeconds) * 1000).toISOString(),
    events: [],
  };
}

/**
 * @param update Telegram update
 * @param ownerId 允許的 Telegram 使用者 ID
 * @param nowSeconds 收件時間（Unix 秒）
 * @returns share 為 null 代表確認收到但不保留
 */
export async function parseUpdate(update: TelegramUpdate | null | undefined, ownerId: number, nowSeconds: number):
  Promise<{ updateId: number; share: ParsedShare | null }> {
  if (typeof update?.update_id !== 'number' || !Number.isSafeInteger(update.update_id) || update.update_id < 0) throw new Error('invalid_update');
  if (!update.message && update.edited_message) {
    const edited = update.edited_message;
    if (!isOwnerMessage(edited, ownerId)) return { updateId: update.update_id, share: null };
    return { updateId: update.update_id, share: editedShare(edited, nowSeconds) };
  }
  const m = update.message;
  if (!isOwnerMessage(m, ownerId)) return { updateId: update.update_id, share: null };

  const id = `${m.chat.id}:${m.message_id}`;
  const text = m.text ?? m.caption ?? '';
  const urls = extractUrls(m);
  const found = messageAttachment(m);
  const attachment = isMedia(found) ? found : null;
  const kind = messageKind(text, urls, found);
  const mediaGroupId = typeof m.media_group_id === 'string' && m.media_group_id ? m.media_group_id.slice(0, 100) : null;
  const events: ParsedEvent[] = [];
  if (kind === 'links') {
    const seen = new Set();
    for (const originalUrl of urls) {
      const canonical = canonicalize(originalUrl);
      const key = await sourceKey(canonical);
      if (seen.has(key)) continue;
      seen.add(key);
      events.push({ id: `${id}:${seen.size}`, key, canonical, originalUrl, attachment: null, mediaElsewhere: null });
    }
    // 附件只跟著第一個網址；其他網址的事件記下附件在哪一頁（上傳一次，不重複佔空間）。
    if (attachment) {
      events[0].attachment = attachment;
      for (const event of events.slice(1)) event.mediaElsewhere = events[0].originalUrl;
    }
  } else if (kind === 'media' && attachment) {
    const key = await mediaKey(attachment, mediaGroupId);
    events.push({ id: `${id}:1`, key, canonical: `telegram:${key}`, originalUrl: '', attachment, mediaElsewhere: null,
      media: true });
  }
  return {
    updateId: update.update_id,
    share: {
      id,
      chatId: m.chat.id,
      text,
      kind,
      attachmentNote: found?.unsupported ?? null,
      mediaGroupId,
      receivedAt: new Date(nowSeconds * 1000).toISOString(),
      sharedAt: new Date((typeof m.date === 'number' && Number.isFinite(m.date) ? m.date : nowSeconds) * 1000).toISOString(),
      events,
    },
  };
}
