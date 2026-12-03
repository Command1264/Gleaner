// 讀取附件內容（階段 (c) 第 2 步，架構第 3 節「讀取附件內容」）的純函式：哪些附件要讀、閱讀範圍怎麼寫、
// 給模型看的內容、寫進 Notion 的區塊。實際呼叫 Whisper、Media Transformations 與看圖模型在 src/reader.ts。
import { paragraphs, rich } from "./notion-text.ts";
import type { NotionBlock } from "./notion-text.ts";

/** 判斷附件怎麼讀所需的事件欄位（欄位名稱與 SQLite 的事件資料列相同）。 */
export interface ReadableEvent {
  attachment_kind?: string | null;
  attachment_mime?: string | null;
}

/** 一個附件讀到的內容（欄位名稱與 SQLite 的事件資料列相同）。 */
export interface ReadItem {
  id: string;
  read_kind?: string | null;
  transcript?: string | null;
  transcript_seconds?: number | null;
  visual?: string | null;
  visual_images: number;
  understand_state?: string | null;
}

/** 每個來源最多讀幾個附件（相簿取前幾張）；每個附件約 2 個 Telegram 請求加 1～3 次模型呼叫。 */
export const MAX_READ_ITEMS = 4;
/** 超過這個長度的影片不轉逐字稿（每分鐘約 47 Neurons，每日免費 10,000）。 */
export const MAX_VIDEO_SECONDS = 600;
/** 逐字稿少於這麼多字，視為沒有旁白，改抽畫面看圖。 */
export const MIN_TRANSCRIPT_CHARS = 30;
/**
 * Whisper 遇到只有音樂或環境聲的影片，常生出重複的句子（2026-11-29 實測一支 9 秒的 X 影片，得到同一句問句重複 7 次）。
 * 切成句子後至少 4 句、而且不重複的句子不到一半，就當成沒有旁白。
 */
export function looksHallucinated(text: unknown): boolean {
  const sentences = String(text ?? "").split(/[。！？!?.,，、；;\s]+/u).filter(Boolean);
  return sentences.length >= 4 && new Set(sentences).size / sentences.length <= 0.5;
}

/** 沒有旁白的影片抽幾張畫面。 */
export const FRAME_COUNT = 3;
/** 給分類模型看的逐字稿總長度上限；Notion 頁面裡保留全文。 */
const MAX_PROMPT_TRANSCRIPT = 3000;
const MAX_PROMPT_VISUAL = 600;

export const readingMarker = (eventId: string): string => `inbox-reading:${eventId}`;

/** 這個附件要怎麼讀：影片轉逐字稿、GIF 看畫面、圖片看圖；其他檔案（PDF 等）不讀。 */
export function readKind(event: ReadableEvent): "video" | "gif" | "image" | null {
  const mime = event.attachment_mime ?? "";
  if (event.attachment_kind === "video" || (event.attachment_kind === "document" && mime.startsWith("video/"))) return "video";
  if (event.attachment_kind === "animation") return "gif";
  if (event.attachment_kind === "photo" || (event.attachment_kind === "document" && mime.startsWith("image/"))) return "image";
  return null;
}

/** 「45 秒」「1 分 05 秒」。 */
export function formatDuration(seconds: unknown): string {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  if (total < 60) return `${total} 秒`;
  return `${Math.floor(total / 60)} 分 ${String(total % 60).padStart(2, "0")} 秒`;
}

/** 抽畫面的時間點：長度已知時取 1/4、1/2、3/4；不知道時取前幾秒。 */
export function frameTimes(seconds: number | null | undefined): string[] {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) return ["0s", "1s", "2s"].slice(0, FRAME_COUNT);
  return Array.from({ length: FRAME_COUNT }, (_, i) => `${Math.max(0, Math.floor((seconds * (i + 1)) / (FRAME_COUNT + 1)))}s`);
}

/** 讀到的內容摘成「閱讀範圍」的一段，例如「影片逐字稿（1 分 05 秒）＋圖片內容（2 張）」；沒讀到任何東西時是 null。 */
export function readingParts(items: ReadItem[]): string | null {
  const parts: string[] = [];
  const transcripts = items.filter((i) => i.transcript);
  if (transcripts.length) {
    const seconds = transcripts.reduce((sum, i) => sum + (i.transcript_seconds ?? 0), 0);
    parts.push(`影片逐字稿（${transcripts.length > 1 ? `${transcripts.length} 支，` : ""}${formatDuration(seconds)}）`);
  }
  const frames = items.filter((i) => i.visual && i.read_kind !== "image").reduce((sum, i) => sum + i.visual_images, 0);
  if (frames) parts.push(`影片畫面（${frames} 張）`);
  const images = items.filter((i) => i.visual && i.read_kind === "image").length;
  if (images) parts.push(`圖片內容（${images} 張）`);
  return parts.length ? parts.join("＋") : null;
}

/** 沒讀到的附件與原因，接在閱讀範圍後面，例如「1 支影片超過 10 分鐘未讀」。 */
export function unreadNote(items: ReadItem[], skippedCount = 0): string {
  const notes: string[] = [];
  const count = (state: string) => items.filter((i) => i.understand_state === state).length;
  if (count("too_long")) notes.push(`${count("too_long")} 支影片超過 ${MAX_VIDEO_SECONDS / 60} 分鐘未讀`);
  const failed = count("failed") + count("unavailable");
  if (failed) notes.push(`${failed} 個附件讀取失敗`);
  if (skippedCount) notes.push(`另有 ${skippedCount} 個附件未讀`);
  return notes.join("，");
}

const truncate = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** 給分類模型看的附件內容，每行一段；逐字稿合計最多 3,000 字。 */
export function promptLines(items: ReadItem[]): string[] {
  const lines: string[] = [];
  let budget = MAX_PROMPT_TRANSCRIPT;
  items.forEach((item, index) => {
    const n = index + 1;
    if (item.transcript && budget > 0) {
      const text = truncate(item.transcript, budget);
      budget -= text.length;
      lines.push(`影片 ${n} 逐字稿（${formatDuration(item.transcript_seconds)}）：${text}`);
    }
    if (item.visual) {
      lines.push(`${item.read_kind === "image" ? `圖片 ${n}` : `影片 ${n} 畫面`}：${truncate(item.visual, MAX_PROMPT_VISUAL)}`);
    }
  });
  return lines;
}

/** 一個附件讀到的內容寫進頁面的收合區塊；標記 `inbox-reading:<事件 ID>` 用來避免重寫。沒有內容時回 null。 */
export function readingBlock(item: ReadItem): NotionBlock | null {
  const sections: string[] = [];
  if (item.transcript) sections.push(`影片逐字稿（${formatDuration(item.transcript_seconds)}，Whisper 自動轉寫）：\n${item.transcript}`);
  if (item.visual) {
    const label = item.read_kind === "image" ? "圖片內容" : `影片畫面（${item.visual_images} 張）`;
    sections.push(`${label}（看圖模型描述）：\n${item.visual}`);
  }
  if (!sections.length) return null;
  return { object: "block", type: "toggle",
    toggle: { rich_text: rich(readingMarker(item.id)), children: paragraphs(sections.join("\n\n")) } };
}
