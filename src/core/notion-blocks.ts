// Notion 頁面中的一個事件區塊。移植自 prototype/node-inbox/src/api.mjs 的 eventBlocks；
// 媒體保存（架構第 3 節）另加附件：圖片直接顯示、其他檔案放成檔案區塊、沒下載的寫一行原因。
// 標記 `inbox-event:<事件 ID>` 用來在寫入結果不明時查證事件是否已寫入（架構第 1 節 #5）。
import { paragraphs, rich } from "./notion-text.ts";
import type { NotionBlock } from "./notion-text.ts";

/** 寫進 Notion 的事件（欄位名稱與 SQLite 的事件資料列相同）。 */
export interface EventBlockInput {
  id: string;
  original_url?: string | null;
  attachment_kind?: string | null;
  attachment_size?: number | null;
  attachment_note?: string | null;
  attachment_state?: string | null;
  attachment_mime?: string | null;
  attachment_name?: string | null;
  media_elsewhere?: string | null;
  upload_id?: string | null;
  received_at: string;
  shared_at: string;
  raw_text: string;
}

export const eventMarker = (eventId: string): string => `inbox-event:${eventId}`;

const KIND_NAMES: Record<string, string> = { photo: '照片', video: '影片', animation: 'GIF', document: '檔案' };

/** 位元組 → 「195 KB」「12.3 MB」（1 MB = 1024 KB，與 Notion 的 MiB 上限一致）。 */
export function formatBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '大小不明';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function attachmentLine(event: EventBlockInput): string | null {
  if (event.attachment_kind) {
    return `附件：${KIND_NAMES[event.attachment_kind] ?? '檔案'}（${formatBytes(event.attachment_size)}）`;
  }
  if (event.attachment_note) return `附件：${event.attachment_note}（未保存）`;
  if (event.media_elsewhere) return `附件在 ${event.media_elsewhere} 的頁面`;
  return null;
}

const SKIPPED: Record<string, string> = {
  too_large: '超過 Notion 單檔 5 MiB 上限，沒有下載',
  too_large_telegram: '超過 Telegram Bot 20 MB 下載上限',
  unavailable: 'Telegram 無法提供下載（可能超過 20 MB，或檔案已失效）',
  rejected: 'Notion 不接受這種檔案',
};

function attachmentBlocks(event: EventBlockInput): NotionBlock[] {
  const state = event.attachment_state;
  if (state === 'uploaded' && event.upload_id) {
    const upload = { type: 'file_upload', file_upload: { id: event.upload_id } };
    const image = event.attachment_kind === 'photo' || /^image\//u.test(event.attachment_mime ?? '');
    return [image
      ? { object: 'block', type: 'image', image: upload }
      : { object: 'block', type: 'file', file: { ...upload, name: event.attachment_name ?? 'file' } }];
  }
  if (state && SKIPPED[state]) {
    const text = `未下載：${event.attachment_name ?? '檔案'}，${formatBytes(event.attachment_size)}，${SKIPPED[state]}。`;
    return [{ object: 'block', type: 'callout', callout: { rich_text: rich(text) } }];
  }
  return [];
}

export function eventBlocks(event: EventBlockInput): NotionBlock[] {
  const lines = [];
  if (event.original_url) lines.push(`原始網址：${event.original_url}`);
  const attachment = attachmentLine(event);
  if (attachment) lines.push(attachment);
  lines.push(`收件時間：${event.received_at}`, `分享時間：${event.shared_at}`, `原始分享文字（包含備註）：\n${event.raw_text}`);
  const content = lines.join('\n');
  // A single toggle is the event envelope. Its marker and full children travel in ONE request.
  // Each rich_text part uses <=1800 UTF-16 units, below Notion's 2000-character limit.
  const chunks = paragraphs(content);
  // 附件區塊放在收合區塊下方，和事件標記在同一個請求裡寫入；打開頁面就看得到圖片。
  return [{ object: 'block', type: 'toggle', toggle: { rich_text: rich(eventMarker(event.id)), children: chunks } },
    ...attachmentBlocks(event)];
}
