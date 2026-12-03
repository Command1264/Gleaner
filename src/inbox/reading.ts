// 讀附件與網址影片的內容（階段 (c)，架構第 3 節「讀取附件內容」；issue #53 從 InboxDO 拆出）。
// 讀到的結果存在事件上（補讀舊頁存在 backfill 表），重試與重新分類時不重讀；寫進 Notion 頁面前一律先查標記。
import { linkReadingBlock, linkReadingMarker } from "../core/classify.ts";
import { MAX_TELEGRAM_DOWNLOAD_BYTES } from "../core/message.ts";
import { MAX_READ_ITEMS, MAX_VIDEO_SECONDS, MIN_TRANSCRIPT_CHARS, looksHallucinated, readKind, readingBlock, readingMarker }
  from "../core/understand.ts";
import { ApiError } from "../http.ts";
import { log } from "../log.ts";
import { MEDIA_PAUSED } from "../reader.ts";
import type { InboxHost, LinkMeta, LinkVideo, Reader, ReadingItem, ReadResult } from "./host.ts";

// 讀附件連續失敗這麼多次，就不再讀那個附件，用其他資料照常分類（讀不到不擋分類）。
export const READ_ATTEMPTS = 3;

/** 事件上讀取相關的欄位（readableEvents、linkEvent 的查詢結果）。 */
type ReadingRow = {
  id: string;
  understand_state: string | null;
  transcript: string | null;
  transcript_seconds: number | null;
  visual: string | null;
  visual_images: number;
  reading_written: number;
};

type AttachmentRow = ReadingRow & {
  attachment_kind: string | null;
  attachment_mime: string | null;
  file_id: string | null;
  attachment_seconds: number | null;
};

type LinkRow = ReadingRow & { original_url: string };

export class Reading {
  private readonly host: InboxHost;

  constructor(host: InboxHost) {
    this.host = host;
  }

  /** 讀內容要用的 reader；只在 reader 存在時才會走到這裡（拆分前直接用 this.reader）。 */
  private reader(): Reader {
    const { reader } = this.host;
    if (!reader) throw new TypeError("reader_missing");
    return reader;
  }

  /** 來源裡可以讀的附件（已寫進 Notion、Telegram 拿得到檔案、是影片／GIF／圖片），依分享順序。 */
  readableEvents(key: string): ReadingItem[] {
    return this.host.sql.exec<AttachmentRow>(`SELECT id, attachment_kind, attachment_mime, file_id, attachment_seconds, understand_state,
        transcript, transcript_seconds, visual, visual_images, reading_written FROM events
      WHERE source_key = ? AND state = 'done' AND file_id IS NOT NULL
        AND (attachment_state IS NULL OR attachment_state NOT IN ('too_large_telegram', 'unavailable'))
      ORDER BY seq`, key).toArray()
      .map((e) => ({ ...e, read_kind: readKind(e) })).filter((e) => e.read_kind);
  }

  /**
   * 讀一個來源的附件（最多 MAX_READ_ITEMS 個）；讀到的結果存在事件上，分類重試時不重讀。
   * 讀取失敗先交給分類重試；連續 READ_ATTEMPTS 次失敗就記為 failed，用其他資料照常分類。
   */
  async understand(key: string, attempt: number): Promise<{ items: ReadingItem[]; skipped: number }> {
    const all = this.readableEvents(key);
    const items = all.slice(0, MAX_READ_ITEMS);
    for (const item of items) {
      if (!item.understand_state) await this.readAndStore(item, attempt, () => this.readItem(item));
    }
    return { items, skipped: all.length - items.length };
  }

  /** 讀一個項目並把結果存在事件上；連續 READ_ATTEMPTS 次失敗就記為 failed，不再擋分類。 */
  async readAndStore(item: ReadingItem, attempt: number, read: () => Promise<ReadResult>): Promise<void> {
    let result: ReadResult;
    try {
      result = await read();
    } catch (error) {
      // 抽畫面熔斷：不算讀取失敗，交給分類延到額度重置（#58）。
      if (!(error instanceof ApiError) || attempt < READ_ATTEMPTS || error.code === MEDIA_PAUSED) throw error;
      log("WARN", "read_failed", { status: error.status, attempt });
      result = { understand_state: "failed" };
    }
    Object.assign(item, { transcript: null, transcript_seconds: null, visual: null, visual_images: 0 }, result);
    // 補讀舊頁的項目（有 page_id）存在 backfill 表，其他存在事件上。
    const [table, column, id] = item.page_id ? ["backfill", "page_id", item.page_id] : ["events", "id", item.id];
    this.host.sql.exec(`UPDATE ${table} SET understand_state = ?, transcript = ?, transcript_seconds = ?, visual = ?,
        visual_images = ? WHERE ${column} = ?`,
    item.understand_state, item.transcript, item.transcript_seconds, item.visual, item.visual_images, id);
  }

  /** 來源裡第一個「網址分享」事件（沒有附件）；網址分享的影片（X、IG）讀取結果存在它上面。 */
  linkEvent(key: string): LinkRow | null {
    return this.host.sql.exec<LinkRow>(`SELECT id, original_url, understand_state, transcript, transcript_seconds, visual, visual_images,
        reading_written FROM events
      WHERE source_key = ? AND state = 'done' AND original_url IS NOT NULL AND file_id IS NULL
      ORDER BY seq LIMIT 1`, key).toArray()[0] ?? null;
  }

  /**
   * 讀網址分享的影片（X 貼文、IG Reels）：超過 10 分鐘不讀；下載最多 20 MB；之後同轉傳的影片。
   * 讀過的結果存在事件上，重新分類時不重讀。沒有網址事件時回 null。
   */
  async understandLink(key: string, video: LinkVideo, attempt: number): Promise<ReadingItem | null> {
    const event = this.linkEvent(key);
    if (!event) return null;
    const item: ReadingItem = { ...event, read_kind: video.gif ? "gif" : "video", attachment_seconds: video.seconds };
    if (!item.understand_state) await this.readAndStore(item, attempt, () => this.readLinkVideo(item, video));
    return item;
  }

  /** 下載網址分享的影片並讀取內容；拿不到檔案記為 unavailable，其他錯誤丟出暫時性錯誤。 */
  async readLinkVideo(item: ReadingItem, video: LinkVideo): Promise<ReadResult> {
    if (item.read_kind === "video" && Number(video.seconds) > MAX_VIDEO_SECONDS) return { understand_state: "too_long" };
    let bytes: Uint8Array;
    try {
      bytes = await this.host.downloadVideo(video.url, MAX_TELEGRAM_DOWNLOAD_BYTES);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      if ([400, 403, 404, 410, 413].includes(error.status)) return { understand_state: "unavailable" };
      throw new ApiError("video_download_error", 503);
    }
    return this.readBytes(item, bytes);
  }

  /** 下載一個附件並讀取內容。Telegram 明確拿不到檔案時記為 unavailable；其他錯誤丟出暫時性錯誤。 */
  async readItem(item: ReadingItem): Promise<ReadResult> {
    if (item.read_kind === "video" && Number(item.attachment_seconds) > MAX_VIDEO_SECONDS) return { understand_state: "too_long" };
    let bytes: Uint8Array;
    try {
      const file = await this.host.files.getFile(item.file_id ?? null);
      bytes = await this.host.files.download(file.path, MAX_TELEGRAM_DOWNLOAD_BYTES);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      if ([400, 404, 413].includes(error.status)) return { understand_state: "unavailable" };
      throw new ApiError("telegram_file_error", 503, error.retryAfter);
    }
    return this.readBytes(item, bytes);
  }

  /** 讀已下載的檔案：圖片看圖；影片轉逐字稿，沒有旁白時抽畫面看圖；GIF 直接看畫面。 */
  async readBytes(item: ReadingItem, bytes: Uint8Array): Promise<ReadResult> {
    const reader = this.reader();
    const read: ReadResult = { understand_state: "done" };
    if (item.read_kind === "image") {
      const mime = item.attachment_mime?.startsWith("image/") ? item.attachment_mime : "image/jpeg";
      return { ...read, visual: await reader.describe([bytes], mime), visual_images: 1 };
    }
    let seconds = item.attachment_seconds ?? null;
    if (item.read_kind === "video") {
      const { text, seconds: heard } = await reader.transcribe(bytes);
      seconds = heard ?? seconds;
      // 重複句子多半是 Whisper 對非語音的幻覺，不當逐字稿，改看畫面。
      const usable = looksHallucinated(text) ? "" : text;
      if (usable) Object.assign(read, { transcript: usable, transcript_seconds: seconds });
      if (usable.length >= MIN_TRANSCRIPT_CHARS) return read;
    }
    // GIF 與沒有旁白的影片：抽幾張畫面看圖。熔斷時不記成「讀完但沒有內容」，等額度重置後再讀（#58）。
    if (reader.mediaPaused) throw new ApiError(MEDIA_PAUSED, 503);
    if (reader.canExtractFrames) {
      const frames = await reader.frames(bytes, seconds);
      if (frames.length) Object.assign(read, { visual: await reader.describe(frames, "image/jpeg", true),
        visual_images: frames.length });
    }
    return read;
  }

  /** 把讀到的內容追加到收件匣頁面，每個附件一個收合區塊；重試時先查證，不重複寫入。 */
  async writeReadings(page: string, items: ReadingItem[]): Promise<void> {
    const { host } = this;
    for (const item of items) {
      if (item.understand_state !== "done" || item.reading_written) continue;
      const block = readingBlock(item);
      // 一律先查標記：/retry、再次分享與 /backfill 都會把嘗試次數歸零，上一次可能已寫進去、只是沒記到 reading_written（#48）。
      if (block && !(await host.notion.hasToggle(page, readingMarker(item.id)))) {
        await host.notion.appendBlocks(page, [block]);
      }
      if (item.page_id) host.sql.exec("UPDATE backfill SET reading_written = 1 WHERE page_id = ?", item.page_id);
      else host.sql.exec("UPDATE events SET reading_written = 1 WHERE id = ?", item.id);
      item.reading_written = 1;
    }
  }

  /** 網址讀到的內容追加到收件匣頁面（一個收合區塊）；先查標記，重試與重新分類都不重複寫。 */
  async writeLinkReading(page: string, key: string, meta: LinkMeta | null): Promise<void> {
    const block = linkReadingBlock(meta, key);
    if (!block || (await this.host.notion.hasToggle(page, linkReadingMarker(key)))) return;
    await this.host.notion.appendBlocks(page, [block]);
  }
}
