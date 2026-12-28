// 自動整理（階段 (e) 第 4 步第 2 段，ADR 0005）：分類完成後由下一次 alarm 把收件寫成卡片。
// 新卡片：Opus 起草 → 檢查（標題太長縮短一次）→ 建立卡片 → 讀回 → 記錄 → 刪除收件匣頁面（移到垃圾桶）。
// 同一個來源 Key 已經有卡片：不呼叫模型，在原卡片的來源底下加分享紀錄、更新日期，再刪除收件匣頁面。
// 內容太少（分類是「待補資料」）：收件匣頁面標「待人工補充」，不呼叫模型。
// X 長文或文章只讀到開頭（2026-12-06）：照常建卡片，但收件匣頁面保留並標「待人工補充」；使用者貼上原文（人工補充）後，
// 下一次整理這個來源時把原文加進同一張卡片，才刪收件匣頁面。
// 任何一步失敗都退避重試，用完 ORGANIZE_MAX_ATTEMPTS 次轉 blocked，收件匣頁面留給 Claude Code 的 /gleaner-organize。
import type { CardSyncGap } from "../core/card-sync-gap.ts";
import { UNKNOWN_CATEGORY } from "../core/classify.ts";
import { UNFINISHED_POST } from "../core/unfinished.ts";
import type { IncompleteKind } from "../core/reply-text.ts";
import { TITLE_MAX } from "../core/card-rules.ts";
import { OTHER_TAG, cardSourceUrl, shareLine, validateCard } from "../core/cards.ts";
import type { Card, CardShare, CardTranscript } from "../core/cards.ts";
import { noteText } from "../core/classify.ts";
import { canonicalize, landedUrl, sameSource } from "../core/urls.ts";
import { failureKind } from "../core/failure.ts";
import { MAX_RELATED, RECENT_CARDS, RECENT_CARD_SECONDS, SIMILAR_CARDS, buildOrganizePrompt, draftToCard, parseDraft, relatedIds, sameTopicId,
  similarText } from "../core/organize.ts";
import { TOPIC_MAX_SOURCES, buildTopicPrompt, isInserted, parseTopic, sectionHeading } from "../core/topic.ts";
import type { NotionBlock } from "../core/notion-text.ts";
import type { TopicRewrite } from "../core/topic.ts";
import { topicSourceBlocks, topicSectionBlocks } from "../core/card-blocks.ts";
import type { CardSummary, OrganizeInput } from "../core/organize.ts";
import { formatLocal, localIso } from "../core/time.ts";
import { resetAt } from "../core/usage.ts";
import { MAX_NOTION_FILE_BYTES } from "../core/message.ts";
import { readKind } from "../core/understand.ts";
import type { CardImages } from "../core/card-blocks.ts";
import { ApiError } from "../http.ts";
import { PROVIDER_LABEL } from "../core/openai-config.ts";
import { type DraftOutput, chargedCaches, chargedCost } from "../llm.ts";
import { log } from "../log.ts";
import { blueskyPost, isPostUrl } from "../metadata.ts";
import { released } from "../rpc.ts";
import { STATUS_OPT_OUT } from "../notion.ts";
import { xStatusId } from "../platforms/x.ts";
import { MEDIA_WAIT_REASON } from "../reader.ts";
import { type FetchProblem, SITE_WAIT_REASON, problemText, siteWaitText } from "../core/fetch-problem.ts";
import type { InboxHost } from "./host.ts";
import { EVENT_DONE, type AtRow, retryDelay } from "./store.ts";
import { QueueOrder } from "./queue-order.ts";

export const ORGANIZE_MAX_ATTEMPTS = 5;
/** 整理途中又有同一個來源的分享時，隔多久再整理一次（等它寫進收件匣、併進卡片，#134）。 */
export const RESHARE_WAIT_SECONDS = 30;
/** 加在卡片最後的原文標題：使用者貼的人工補充，或重讀到的全文（#169）。 */
export const SUPPLEMENT_HEADING = "人工補充";
export const FULL_TEXT_HEADING = "全文";
/** 部署後補齊重讀（#169）做過的紀錄（meta）與每則的間隔（秒）。 */
export const REREAD_SWEEP_KEY = "organize_reread_sweep";
export const REREAD_SWEEP_SPACING = 60;
/** 部署後補讀因 404 轉人工的 X 貼文（sweepGoneX）做過的紀錄（meta）。 */
export const X_GONE_SWEEP_KEY = "x_gone_reread_sweep";
/**
 * 建立卡片的結果不明、又查不到卡片時，等多久再查一次（Notion 的查詢可能晚幾秒才看得到新頁面，#138）。
 * 等過這段時間仍查不到才重建。
 */
export const CREATE_INDEX_WAIT_SECONDS = 120;
const CREATE_MARKER = /^create:pending@(\d+(?:\.\d+)?)$/u;
// 每張卡片最多放幾張圖片：每張要向 Telegram 取檔、下載，再上傳 Notion（約 4 個 subrequest），每次 alarm 最多 50 個。
export const MAX_CARD_IMAGES = 4;
/** 卡片資料庫有沒有「可能同主題」「分類信心」欄位：多久重新查一次。 */
const COLUMNS_MAX_AGE_SECONDS = 86400;
/** 「復原」的有效期：Notion 垃圾桶保留 30 天，超過就還原不了（ADR 0005）。 */
export const UNDO_SECONDS = 30 * 86400;
/** 回覆按鈕的 callback_data：undo:<organized.id>。 */
export const UNDO_PREFIX = "undo:";
/** undoCheck 的「正在復原」與 cancelUndo 的「已取消」：按鈕不跳提示（#213）。 */
export const UNDO_IN_PROGRESS = "正在復原，請稍候。";
export const UNDO_CANCELLED = "已取消，沒有復原。";
/** undoCheck 的「已經復原過」：按鈕不跳提示，回覆重新整理成目前的狀態（2026-12-17）。 */
export const UNDO_DONE = "已經復原過了。";
/** redoCheck 的「正在重新整理」：按鈕不跳提示，回覆上的「⏳ 整理中…」就是回饋（#215）。 */
export const REDO_IN_PROGRESS = "正在重新整理，請稍候。";
/** redoCheck 的「紀錄已經不在」：重新整理做完後連按，不跳提示（2026-12-17）。 */
export const REDO_GONE_RECORD = "找不到這次整理的紀錄。";
/** 「重新整理」的有效期：從復原的時間算 30 天，和「復原」相同（#215）。 */
export const REDO_SECONDS = 30 * 86400;
/** 讀到的內容依保留期清掉之後不能重新分類（classify 的 reading_pruned），也就不能自動重新整理。 */
/** Notion 限流中：按鈕說明稍後再按（按鈕照樣顯示）。 */
const NOTION_PAUSED = "Notion 暫時限流，請過幾分鐘再按一次。";
const PRUNED_NOTE = "讀到的內容已過保留期清掉，無法自動重新整理；可以用 Claude Code 的 /gleaner-organize 整理。";

/** 一批分享裡某個來源的整理結果（回覆文字用）。 */
export type OrganizeStatus =
  | { kind: "waiting"; ahead?: number }
  | { kind: "queued"; ahead?: number }
  | { kind: "media_wait"; resume: string }
  | { kind: "video_wait" }
  | { kind: "budget_wait"; resume: string }
  | { kind: "credit_wait"; resume: string; auth?: boolean }
  | { kind: "setup_wait" }
  | { kind: "new" | "merge"; id: number; title: string; undone: boolean; undoable: boolean; uncertain?: boolean; incomplete?: IncompleteKind;
    /** 併入的是同主題的另一張卡片（ADR 0009），不是同一個來源再分享。 */
    topic?: boolean;
    /** 使用者按了「復原」、正在等「確定復原」或「取消」（#213）。 */
    confirming?: boolean;
    /** 正在復原（按了「確定復原」，#213）。 */
    busy?: boolean;
    /** 卡片寫好了，但搜尋或匯出還沒更新的部分（#266）。 */
    gaps?: CardSyncGap[] }
  | { kind: "site_wait"; text: string }
  | { kind: "needs_info"; reason?: string }
  | { kind: "incomplete"; incomplete: IncompleteKind | "either" }
  | { kind: "reading" }
  | { kind: "fallback" }
  | { kind: "redo_gone" };

/** 按「重新整理」時收件匣頁面已經不在（#215）：記在 sources.organize_reason（organize_state 留空，不排整理）；
 * 再分享、分類完成排入整理時（enqueue）清掉。 */
export const REDO_GONE_REASON = "redo_gone";

/** 第一次用到才算，之後沿用同一個結果。 */
function once<T>(read: () => T): () => T {
  let value: { is: T } | null = null;
  return () => (value ??= { is: read() }).is;
}

/** 分類當下存下的整理素材（organize_input）；分享日期與多次分享在整理時從事件算。 */
export type OrganizeSeed = Omit<OrganizeInput, "sharedAt" | "shares" | "today"> & {
  /** 網址沒讀成功：url 可能停在登入頁之類的地方，不一定代表這個來源（landedUrl）。 */
  unread?: boolean };

/** organized.card 的內容：卡片摘要、寫卡片時用的網址，以及已經記進卡片的最後一個事件。 */
interface OrganizedCard { title?: string; category?: string; tags?: string[]; keys?: string[]; urls?: string[]; lastSeq?: number;
  /** 分類沒把握（#107）：回覆說明可以到 Notion 確認。 */
  uncertain?: boolean;
  /** 卡片建好了、收件匣頁面留著等使用者補充：true 是 X 長文或文章只讀到開頭（2026-12-06），"unfinished" 是貼文看起來沒講完（#336）。 */
  incomplete?: IncompleteKind;
  /** 使用者貼的原文（人工補充）已經加進卡片。 */
  supplemented?: boolean;
  /** 加進卡片的不是人工補充，是重讀到的全文（#169）。 */
  reread?: boolean;
  /** 主題卡併入（ADR 0009）：併入前的樣子，復原時改回去（Q73）。 */
  topic?: TopicUndo }

/** 主題卡併入前的卡片：標題、主題摘要（段落區塊 ID 與文字）、來源 Key 與網址；renamed：這次併入改了標題。 */
interface TopicUndo { title: string; summaryId: string; summary: string; keys: string[]; urls: string[]; renamed: boolean }

/** 主題卡併入的進度（存在 meta，重試時不重做已完成的步驟，架構第 1 節 #5 不盲目重試）。 */
interface TopicProgress {
  card: string;
  draft: Card;
  old?: { title: string; summaryId: string; summary: string; lastSource: string; sources: number; keys: string[]; urls: string[] };
  rewrite?: TopicRewrite & { renamed: boolean };
  source?: string[];
  section?: string[];
  /** 已經送出插入（結果可能不明）：重試前先讀卡片查證，插入過就沿用，不再插一次。 */
  tried?: { source?: boolean; section?: boolean };
}

type SourceRow = {
  key: string;
  canonical: string;
  notion_page_id: string;
  organize_attempts: number;
  organize_input: string | null;
  organize_reason: string | null;
};
type EventRow = { seq: number; original_url: string; raw_text: string; shared_at: string; message_id: string };
/** 圖片附件的事件欄位。 */
type ImageRow = { attachment_kind: string | null; attachment_mime: string | null; attachment_state: string | null;
  file_id: string | null; attachment_name: string | null };
type OrganizedRow = { id: number; card_page_id: string; card: string; notice_state: string | null };
type Finish = (state: string, reason?: string | null, nextAt?: number) => void;

export class Organize {
  private readonly host: InboxHost;
  /** 正在復原的整理紀錄 ID（途中再按一次「復原」時不重做，#93）。 */
  private readonly undoing = new Set<number>();
  /** 正在「重新整理」的整理紀錄 ID（#215）：按下後到改完 Notion 之間，再按沒有作用。 */
  private readonly redoing = new Set<number>();

  constructor(host: InboxHost) {
    this.host = host;
  }

  /** 開關打開（有寫卡片的模型與卡片資料庫）、Notion 設定完整，而且本月還沒到預算上限。 */
  ready(): boolean {
    const { host } = this;
    return Boolean(host.cardWriter && host.cards) && host.writer.notionReady() && host.governor.paidAllowed(host.cardWriter ?? {});
  }

  /** 分類完成時排入（只在開關打開時）：記下整理素材。 */
  enqueue(key: string, seed: OrganizeSeed): void {
    const { host } = this;
    if (!host.cardWriter) return;
    host.sql.exec(`UPDATE sources SET organize_state = 'pending', organize_attempts = 0, organize_next_at = ?,
      organize_reason = NULL, organize_input = ? WHERE key = ?`, host.clock(), JSON.stringify(seed), key);
  }

  /**
   * 收件寫進收件匣頁面時呼叫：這個來源之前已經自動整理過，而目前的頁面還沒整理過（舊頁面已刪除、這是新頁面）時排入併入。
   * 單純轉傳不會重新分類，所以由收件寫入（writer.done）排入；帶了新備註時分類完成會再排一次（含素材）。
   * X 長文或文章的頁面留著等原文（skipped／incomplete）時也排入：分享紀錄併進卡片，補了原文就一起併入（2026-12-06）。
   */
  enqueueReshare(key: string): void {
    const { host } = this;
    if (!host.cardWriter) return;
    host.sql.exec(`UPDATE sources SET organize_state = 'pending', organize_attempts = 0, organize_next_at = ?,
      organize_reason = NULL WHERE key = ? AND ((organize_state = 'done'
        AND NOT EXISTS (SELECT 1 FROM organized o WHERE o.source_key = sources.key AND o.inbox_page_id = sources.notion_page_id))
        OR (organize_state = 'skipped' AND organize_reason = 'incomplete'))`,
    host.clock(), key);
  }

  /**
   * 再分享寫進新的收件匣頁面（舊頁面已經不在）時呼叫：按過「復原」的來源當成新的分享（2026-12-21 使用者決定）。
   * 「不自動整理」標在收件匣頁面上，頁面不在了標記也就不在；做法同「重新整理」遇到頁面不在時：
   * 重新打開舊回覆、刪掉已復原的紀錄（舊回覆拿掉「已復原」那行與「重新整理」按鈕），之後由 writer.done 排入分類、整理。
   */
  forgetUndone(key: string): void {
    const { host } = this;
    const undone = host.sql.exec("SELECT 1 FROM organized WHERE source_key = ? AND undone_at IS NOT NULL LIMIT 1", key).toArray().length
      || host.sql.exec("SELECT 1 FROM sources WHERE key = ? AND organize_reason = 'undone'", key).toArray().length;
    if (!undone) return;
    host.replies.reopen(key);
    host.sql.exec("DELETE FROM organized WHERE source_key = ? AND undone_at IS NOT NULL", key);
    host.sql.exec(`UPDATE sources SET organize_state = NULL, organize_reason = NULL, organize_input = NULL
      WHERE key = ? AND organize_reason = 'undone'`, key);
    log("INFO", "organize_undo_forgotten", { state: "reshare" });
  }

  /**
   * 自動整理關閉時（2026-12-06）：X 長文或文章只讀到開頭的來源記成 skipped／incomplete，回覆提醒貼上原文；
   * 補了人工補充、重新分類後清掉。自動整理打開時由整理這一步處理，這裡不記。
   */
  noteIncomplete(key: string, incomplete: boolean): void {
    const { host } = this;
    if (host.cardWriter) return;
    if (incomplete) {
      host.sql.exec("UPDATE sources SET organize_state = 'skipped', organize_reason = 'incomplete' WHERE key = ?", key);
    } else {
      host.sql.exec(`UPDATE sources SET organize_state = NULL, organize_reason = NULL
        WHERE key = ? AND organize_state = 'skipped' AND organize_reason = 'incomplete'`, key);
    }
  }

  /**
   * 部署後補齊一次（#169，2026-12-13 使用者決定）：自動整理留著等人工補充的 X 長文或文章，排入整理，
   * 整理時重讀全文（settleKept）。每則間隔 REREAD_SWEEP_SPACING 秒，不在短時間內連續問 fxtwitter（平台查證 G8 低頻）。
   * 做過就記在 meta，不再做；自動整理關閉時不做、也不記，打開後下次啟動再做。回傳排入幾則。
   */
  sweepIncomplete(): number {
    const { host } = this;
    if (!host.cardWriter || host.store.metaText(REREAD_SWEEP_KEY)) return 0;
    const now = host.clock();
    const keys = host.sql.exec<{ key: string }>(`SELECT key FROM sources WHERE organize_state = 'skipped' AND organize_reason = 'incomplete'
      AND notion_page_id IS NOT NULL ORDER BY key`).toArray();
    keys.forEach(({ key }, i) => host.sql.exec(`UPDATE sources SET organize_state = 'pending', organize_attempts = 0, organize_next_at = ?,
      organize_reason = NULL WHERE key = ?`, now + i * REREAD_SWEEP_SPACING, key));
    host.store.setMeta(REREAD_SWEEP_KEY, now);
    log("INFO", "organize_reread_sweep", { count: keys.length });
    return keys.length;
  }

  /**
   * 部署後補讀一次（2026-12-27 使用者決定）：X 貼文因為網址帶 /video/1、/photo/1 等被當成 404 而轉人工的，重新讀取、分類，
   * 讀到就整理成卡片，原本的回覆也改成新的結果；還是讀不到就照樣標「待人工補充」。
   * 間隔與只做一次的規則同 sweepIncomplete。收件匣頁面已經不在的，分類那一步會略過。回傳排入幾則。
   */
  sweepGoneX(): number {
    const { host } = this;
    if (!host.cardWriter || !host.classifier || host.store.metaText(X_GONE_SWEEP_KEY)) return 0;
    const now = host.clock();
    const keys = host.sql.exec<{ key: string }>(`SELECT key FROM sources WHERE organize_state = 'skipped' AND organize_reason = 'needs_info'
      AND classify_state = 'done' AND notion_page_id IS NOT NULL AND json_extract(fetch_problem, '$.kind') = 'gone'
      AND json_extract(fetch_problem, '$.host') IN ('x.com', 'twitter.com', 'mobile.twitter.com') ORDER BY key`).toArray();
    keys.forEach(({ key }, i) => {
      host.replies.reopen(key);
      host.sql.exec(`UPDATE sources SET organize_state = NULL, organize_reason = NULL, organize_input = NULL, classify_state = 'pending',
        classify_attempts = 0, classify_next_at = ?, classify_reason = 'reread' WHERE key = ?`, now + i * REREAD_SWEEP_SPACING, key);
    });
    host.store.setMeta(X_GONE_SWEEP_KEY, now);
    log("INFO", "x_gone_reread_sweep", { count: keys.length });
    return keys.length;
  }

  /** 整理一個等待中的來源，寫好的卡片接著交給 VaultDO 立刻更新（#266）；有處理（成功、略過或失敗）時回 true。 */
  async organizeNext(only: string | null = null): Promise<boolean> {
    try {
      return await this.organizeOne(only);
    } finally {
      await this.host.cardSync.flush();
    }
  }

  /** 整理一個等待中的來源。分類還在等的來源先不整理。 */
  private async organizeOne(only: string | null): Promise<boolean> {
    const { host } = this;
    const now = host.clock();
    if (!this.ready() || host.store.pausedUntil("notion_pause") > now) return false;
    // 卡片資料庫沒連上、沒有權限或欄位不對（#224）：先不整理，到了重新檢查的時間再試。
    if (!await host.cardsSetup.usable(now)) return false;
    const row = host.sql.exec<SourceRow>(`SELECT key, canonical, notion_page_id, organize_attempts, organize_input, organize_reason
      FROM sources WHERE organize_state = 'pending' AND organize_next_at <= ? AND notion_page_id IS NOT NULL
        AND (classify_state IS NULL OR classify_state != 'pending') AND (? IS NULL OR key = ?)
      ORDER BY organize_next_at LIMIT 1`, now, only, only).toArray()[0];
    if (!row) return false;
    const attempt = row.organize_attempts + 1;
    host.sql.exec("UPDATE sources SET organize_attempts = ? WHERE key = ?", attempt, row.key);
    const finish = (state: string, reason: string | null = null, nextAt = 0): void => {
      // 完成或不再整理時清掉素材；還要重試時保留。
      // 只在還是 pending 時寫：整理途中使用者按了「復原」（skipped:undone）就不覆寫（審查 ⑨）。
      host.sql.exec(`UPDATE sources SET organize_state = ?, organize_reason = ?, organize_next_at = ?,
        organize_input = CASE WHEN ? = 'pending' THEN organize_input ELSE NULL END WHERE key = ? AND organize_state = 'pending'`,
      state, reason, nextAt, state, row.key);
    };
    let step = "inbox_page";
    try {
      const page = row.notion_page_id;
      // 上一次已經寫好卡片、只差刪除收件匣頁面：直接刪。
      const done = host.sql.exec<OrganizedRow>(`SELECT id, card_page_id, card, notice_state FROM organized
        WHERE source_key = ? AND inbox_page_id = ? AND undone_at IS NULL`, row.key, page).toArray()[0];
      // 寫好卡片之後又有同一個來源的分享寫進這一頁（#134）：先等它寫完、併進卡片，才能刪頁面。
      const newer = done ? this.newerEvents(row.key) : null;
      if (done && newer?.waiting) {
        this.defer(row.key, finish, now);
        return true;
      }
      // X 長文或文章：卡片建好了、收件匣頁面留著等使用者貼原文（2026-12-06），不直接刪頁面。
      const kept = done ? this.awaitingSupplement(row.key, page) : null;
      if (done && !newer?.done && !kept) {
        step = "trash";
        await host.notion.trashPage(page);
        await this.notice(done, row.key);
        finish("done");
        return true;
      }
      // 使用者已經用 Claude Code 整理掉（或刪除）這一頁：不再處理。標「不自動整理」的頁面也不處理。
      const fields = await host.notion.pageFields(page);
      if (fields.gone) {
        finish("skipped", "inbox_page_gone");
        return true;
      }
      if (fields.status === STATUS_OPT_OUT) {
        finish("skipped", "opted_out");
        return true;
      }
      if (kept && !newer?.done) {
        await this.settleKept(row, page, fields.supplement, finish, (s) => { step = s; }, true);
        return true;
      }
      const seed = row.organize_input ? JSON.parse(row.organize_input) as OrganizeSeed : null;
      const events = host.sql.exec<EventRow>(`SELECT e.seq, e.original_url, m.raw_text, m.shared_at, m.id AS message_id
        FROM events e JOIN messages m ON m.id = e.message_id WHERE e.source_key = ? AND e.state = 'done' ORDER BY e.seq`,
      row.key).toArray();
      if (!events.length) {
        finish("skipped", "no_events");
        return true;
      }
      step = "find_card";
      const cards = this.cards();
      let found = await cards.findCardsByKey(row.key);
      if (found.length > 1) {
        finish("blocked", "duplicate_cards");
        return true;
      }
      // 上一次建立的結果不明（建立前記下的「建立中」還在：中途被中斷或回應遺失）、又查不到卡片：
      // Notion 可能還沒索引到，先等一下再查，不立刻重建（#138，架構第 1 節 #5 不盲目重試）。
      const marker = CREATE_MARKER.exec(row.organize_reason ?? "");
      if (!found.length && marker && now - Number(marker[1]) < CREATE_INDEX_WAIT_SECONDS) {
        finish("pending", row.organize_reason, Number(marker[1]) + CREATE_INDEX_WAIT_SECONDS);
        host.sql.exec("UPDATE sources SET organize_attempts = ? WHERE key = ?", attempt - 1, row.key);
        return true;
      }
      // 上一次在建立或讀回時失敗（或建立途中被中斷）：那張卡片是這裡建的、還沒記錄，先移到垃圾桶再重寫，不把它當成既有卡片併入。
      let trashed: string | null = null;
      if (found.length === 1 && /^(create|verify):/u.test(row.organize_reason ?? "")) {
        step = "cleanup";
        trashed = found[0];
        await cards.trashPage(trashed);
        found = [];
      }
      // 主題卡併入做到一半（ADR 0009）：接著做完，不重新起草（來源 Key 可能已經寫進那張卡片，不能當成同一個來源再分享）。
      const topic = this.topicProgress(row.key);
      // 同一個來源的另一種網址（短網址、YouTube 的其他寫法）已經有卡片：和同一個網址再分享一樣併入。
      const same = topic || found.length ? null : await this.sameSourceCards(row, seed, trashed);
      if (same && same.cards.length > 1) {
        finish("blocked", "duplicate_cards");
        return true;
      }
      if (topic && await this.topicMerge(row, topic.draft, topic.card, events, (s) => { step = s; })) {
        // 併入完成，接著刪收件匣頁面。
      } else if (found.length === 1) {
        await this.merge(row, found[0], events, (s) => { step = s; });
      } else if (same?.cards.length) {
        await this.merge(row, same.cards[0], events, (s) => { step = s; }, same.url);
      } else {
        if (!seed) {
          finish("skipped", "no_input");
          return true;
        }
        // 內容太少：分類是「待補資料」，或什麼都沒讀到（沒有網頁內容、備註與逐字稿）。分類模型有時在沒讀到內容時
        // 仍給出分類（2026-12-02 本機驗收），所以整理這一步也檢查，不讓模型寫出空卡片。
        if (seed.category === UNKNOWN_CATEGORY || (!seed.content.trim() && !seed.note.trim() && !seed.transcripts.length)) {
          step = "mark_needs_info";
          await host.notion.markNeedsInfo(page);
          finish("skipped", "needs_info");
          return true;
        }
        await this.create(row, seed, events, (s) => { step = s; });
      }
      // 整理途中（等模型、建立卡片的幾十秒內）同一個網址又分享進這一頁（#134）：先不刪頁面，
      // 下一輪把新的分享併進卡片再刪；否則新備註會跟著收件匣頁面進垃圾桶。
      const later = this.newerEvents(row.key);
      if (later.done || later.waiting) {
        this.defer(row.key, finish, now);
        return true;
      }
      if (this.awaitingSupplement(row.key, page)) {
        // 卡片是這次之前建的（再分享或補齊）才重讀；剛建好的卡片在分類時才讀過，不再問一次。
        await this.settleKept(row, page, fields.supplement, finish, (s) => { step = s; }, Boolean(done));
        return true;
      }
      step = "trash";
      await host.notion.trashPage(page);
      const recorded = host.sql.exec<OrganizedRow>(`SELECT id, card_page_id, card, notice_state FROM organized
        WHERE source_key = ? AND inbox_page_id = ? AND undone_at IS NULL`, row.key, page).toArray()[0];
      if (recorded) await this.notice(recorded, row.key);
      finish("done");
      log("INFO", "organized", { attempt });
    } catch (error) {
      // Claude API 額度用完（#151）：暫停付費模型，這一則等暫停到期再整理，不算失敗次數。
      // key 失效或沒有權限（401／403，#140）也一樣：暫停付費模型，不讓每一則各失敗 5 次。
      // Notion 的 401／403 不是 Claude 的問題（#224）：error.service 標記了是 Notion。
      const paidDown = error instanceof ApiError && !error.service
        && ((error.status === 402 && error.code === "credit_exhausted") || error.status === 401 || error.status === 403);
      if (paidDown) {
        const provider = host.cardWriter?.provider;
        this.charge(error);
        host.governor.creditExhausted(error.status, provider);
        finish("pending", "model:credit", host.governor.retryAt(provider));
        host.sql.exec("UPDATE sources SET organize_attempts = ? WHERE key = ?", attempt - 1, row.key);
        log("WARN", "organize_credit_exhausted", {});
        return true;
      }
      // 卡片資料庫的權限或設定問題（#224）：先不算失敗，暫停整理、通知一次，修好後自動繼續。
      if (await this.cardsSetupProblem(error)) {
        finish("pending", `${step}:setup`, host.cardsSetup.recheckAt());
        host.sql.exec("UPDATE sources SET organize_attempts = ? WHERE key = ?", attempt - 1, row.key);
        return true;
      }
      const { state, reason, nextAt } = this.failure(error, attempt, step, now);
      finish(state, reason, nextAt);
    }
    return true;
  }

  /**
   * 卡片資料庫的呼叫被拒（401／403／404）時，讀一次資料庫確認是不是設定問題：讀不到或欄位不對就是；
   * 讀得到卻不能寫（403）也是，integration 少了寫入能力。單一頁面不見的 404（卡片被刪）不是，照一般失敗處理。
   */
  private async cardsSetupProblem(error: unknown): Promise<boolean> {
    if (!(error instanceof ApiError) || error.service !== "notion_cards" || ![400, 401, 403, 404].includes(error.status)) return false;
    const setup = this.host.cardsSetup;
    const result = await setup.check().catch(() => null);
    if (!result || result.state === "rate_limited" || result.state === "unreachable") return false;
    if (result.state === "ok" && error.status === 403) setup.record(403);
    return setup.problem() !== 0;
  }

  /**
   * 已整理進卡片的最後一個事件之後，這個來源又有幾個事件：done 已寫進收件匣頁面、還沒併進卡片；
   * waiting 還在寫入（pending）或結果不明（uncertain）。review／blocked 沒寫進頁面，不影響刪頁面（#134）。
   */
  private newerEvents(key: string): { done: number; waiting: number } {
    const { sql } = this.host;
    const covered = this.coveredSeq(key);
    const rows = sql.exec<{ state: string; n: number }>(`SELECT state, count(*) AS n FROM events
      WHERE source_key = ? AND seq > ? AND state IN ('done', 'pending', 'uncertain') GROUP BY state`, key, covered).toArray();
    const count = (state: string): number => rows.find((r) => r.state === state)?.n ?? 0;
    return { done: count("done"), waiting: count("pending") + count("uncertain") };
  }

  /** 已整理進卡片的最後一個事件（沒有時 -1）。 */
  private coveredSeq(key: string): number {
    return Math.max(-1, ...this.host.sql.exec<{ card: string }>(
      "SELECT card FROM organized WHERE source_key = ? AND undone_at IS NULL", key).toArray()
      .map((r) => (JSON.parse(r.card) as OrganizedCard).lastSeq ?? -1));
  }

  /** 這一頁建過內容不完整的卡片（X 長文只讀到開頭，或貼文看起來沒講完），使用者補的內容還沒加進卡片；不是時回 null。 */
  private awaitingSupplement(key: string, page: string | null): IncompleteKind | null {
    const cards = this.host.sql.exec<{ card: string }>(`SELECT card FROM organized WHERE source_key = ? AND inbox_page_id = ?
      AND undone_at IS NULL`, key, page).toArray().map((r) => JSON.parse(r.card) as OrganizedCard);
    return cards.some((c) => c.supplemented) ? null : cards.find((c) => c.incomplete)?.incomplete ?? null;
  }

  /**
   * X 長文或文章的卡片已建好、收件匣頁面留著（2026-12-06 使用者決定）。還沒有人工補充：頁面保留並標「待人工補充」。
   * 使用者貼了原文（人工補充）：把原文加進同一張卡片（同一個來源 Key），記錄（復原時拿掉）後才刪收件匣頁面。
   * 加原文的區塊 ID 先記下：後面的步驟失敗重試時不再加一次（架構第 1 節 #5 不盲目重試）。
   * 還沒有人工補充、reread 為 true 時（再分享或部署後補齊，#169，2026-12-13 使用者決定）：先重讀一次網址，
   * 讀到全文就當成原文加進卡片（標題「全文」），流程同人工補充；還是只讀到開頭就照舊保留頁面。
   */
  private async settleKept(row: SourceRow, page: string, supplement: string, finish: Finish, at: (step: string) => void,
    reread = false): Promise<void> {
    const { host } = this;
    const latest = host.sql.exec<OrganizedRow>(`SELECT id, card_page_id, card, notice_state FROM organized
      WHERE source_key = ? AND inbox_page_id = ? AND undone_at IS NULL ORDER BY id DESC LIMIT 1`, row.key, page).toArray()[0];
    const progressKey = `organize_supplement:${row.key}`;
    const saved = JSON.parse(host.store.metaText(progressKey) || "null") as { card: string; blocks: string[]; full?: boolean } | null;
    let text = supplement.trim();
    // 上一次重讀後已經加進卡片、後面的步驟失敗：沿用，不再重讀。
    let full = !text && saved?.card === latest.card_page_id && Boolean(saved.full);
    if (!text && !full && reread) {
      at("reread");
      text = await this.rereadFullText(row, this.awaitingSupplement(row.key, page) === "unfinished");
      full = Boolean(text);
    }
    if (!text && !full) {
      at("mark_needs_info");
      await host.notion.markNeedsInfo(page);
      await this.pageNotice(row.key, page);
      finish("skipped", "incomplete");
      log("INFO", "organize_kept_incomplete", {});
      return;
    }
    const cards = this.cards();
    const cardId = latest.card_page_id;
    at("supplement");
    const blocks = saved?.card === cardId ? saved.blocks
      : await cards.appendSupplement(cardId, text, full ? FULL_TEXT_HEADING : SUPPLEMENT_HEADING);
    host.store.setMeta(progressKey, JSON.stringify({ card: cardId, blocks, ...(full ? { full: true } : {}) }));
    at("touch");
    await cards.touchCard(cardId, this.today());
    const summary: OrganizedCard = { lastSeq: this.coveredSeq(row.key), supplemented: true, ...(full ? { reread: true } : {}) };
    this.insertRecord(row.key, cardId, page, "merge", summary, blocks);
    host.store.setMeta(progressKey, "");
    at("trash");
    await host.notion.trashPage(page);
    await this.pageNotice(row.key, page);
    finish("done");
    log("INFO", full ? "organize_reread_merged" : "organize_supplement_merged", {});
  }

  /**
   * 重讀只讀到開頭的 X 長文或文章（#169）：和收件時同一條路（syndication，不完整時向 fxtwitter 補讀）。
   * 讀到全文時回傳全文（文章用正文、長文用貼文全文），讀不到或還是不完整時回空字串。失敗不重試，照舊保留頁面。
   * unfinished（貼文看起來沒講完，#336）：只有 X 與 Bluesky 接得到後續，接到時回傳整串；其他平台再讀一次也一樣，不重讀。
   */
  private async rereadFullText(row: SourceRow, unfinished: boolean): Promise<string> {
    const { host } = this;
    const url = host.sql.exec<{ original_url: string }>(`SELECT original_url FROM events WHERE source_key = ? AND original_url != ''
      ORDER BY seq DESC LIMIT 1`, row.key).toArray()[0]?.original_url || row.canonical;
    if (unfinished && !xStatusId(url) && !blueskyPost(url)) return "";
    let meta: Awaited<ReturnType<InboxHost["fetchMeta"]>> = null;
    try {
      meta = await host.fetchMeta(url);
    } catch {
      meta = null;
    }
    const full = meta?.kind === "x_post" && !meta.incomplete ? (meta.body || meta.description || "").trim() : "";
    const text = !unfinished ? full : meta?.thread?.after.length
      ? [...meta.thread.before, meta.description ?? "", ...meta.thread.after].join("\n\n") : "";
    log("INFO", "organize_reread", { state: text ? "full" : meta?.incomplete ? "incomplete" : "unread" });
    return text;
  }

  /** 這一頁的整理紀錄裡還沒送出的「其他」通知（頁面留著的流程沒有走一般的收尾）。 */
  private async pageNotice(key: string, page: string): Promise<void> {
    const pending = this.host.sql.exec<OrganizedRow>(`SELECT id, card_page_id, card, notice_state FROM organized
      WHERE source_key = ? AND inbox_page_id = ? AND undone_at IS NULL AND notice_state = 'pending' ORDER BY id LIMIT 1`,
    key, page).toArray()[0];
    if (pending) await this.notice(pending, key);
  }

  /** 有新的分享要先併進卡片：留在 pending、稍後再整理一次，不算失敗次數（#134）。 */
  private defer(key: string, finish: Finish, now: number): void {
    finish("pending", null, now + RESHARE_WAIT_SECONDS);
    this.host.sql.exec("UPDATE sources SET organize_attempts = 0 WHERE key = ? AND organize_state = 'pending'", key);
    log("INFO", "organize_deferred_reshare", {});
  }

  private cards(): NonNullable<InboxHost["cards"]> {
    const { cards } = this.host;
    if (!cards) throw new TypeError("cards_missing");
    return cards;
  }

  /** 現在的本地時間（含時差、精確到秒），寫進卡片的建立與更新日期。 */
  private today(): string {
    return localIso(this.host.clock(), this.host.timeZone);
  }

  private shareOf(event: EventRow): CardShare {
    const seconds = Date.parse(event.shared_at) / 1000;
    return { sharedAt: localIso(Number.isFinite(seconds) ? seconds : this.host.clock(), this.host.timeZone),
      note: noteText(event.raw_text) };
  }

  /** 新卡片：起草 → 檢查（標題太長縮短一次）→ 建立 → 讀回 → 記錄。 */
  private async create(row: SourceRow, seed: OrganizeSeed, events: EventRow[], at: (step: string) => void): Promise<void> {
    const { host } = this;
    const writer = host.cardWriter;
    if (!writer) throw new TypeError("card_writer_missing");
    const cards = this.cards();
    const shares = events.map((e) => this.shareOf(e));
    const latest = shares.at(-1)!;
    const input: OrganizeInput = { ...seed, sharedAt: latest.sharedAt ?? this.today(), note: latest.note ?? seed.note,
      ...(shares.length > 1 ? { shares } : {}), today: this.today() };
    at("cards");
    const list = await this.similar(input);
    at("model");
    const taxonomy = host.taxonomy.current();
    const prompt = buildOrganizePrompt({ input, ...(list ?? {}), taxonomy, pending: host.taxonomySuggest.pending("tag") });
    const out = await writer.write({ system: prompt.system, page: prompt.page, schema: prompt.schema });
    host.governor.providerOk(writer);
    this.spend(out);
    const parsed = parseDraft(out.raw, taxonomy);
    if (!parsed.ok) throw new ApiError("draft_invalid", 502);
    const card = draftToCard(parsed.draft, input);
    const related = relatedIds(parsed.draft.related, prompt.refs);
    if (related.length) card.related = related;
    if (typeof input.confidence === "number" && host.store.meta("organize_confidence_column")) card.confidence = input.confidence;
    let bad = validateCard(card, taxonomy);
    if (bad.length === 1 && bad[0] === "title") {
      // 標題太長：請模型縮短一次（ADR 0005）；還是太長就失敗，留給重試或 Claude Code。
      at("shorten");
      const short = await writer.shorten(card.title, TITLE_MAX);
      this.spend(short);
      const title = (() => { try { return String((JSON.parse(short.raw) as { title?: unknown }).title ?? "").trim(); } catch { return ""; } })();
      card.title = title;
      bad = validateCard(card, taxonomy);
    }
    if (bad.length) {
      log("WARN", "organize_draft_invalid", { state: bad.join(",") });
      throw new ApiError("draft_invalid", 502);
    }
    // 同一個主題的既有卡片（ADR 0009 Q58）：併入那張卡片，不建新卡片。有圖片的分享照舊建新卡片（圖片要跟著卡片）。
    const target = sameTopicId(parsed.draft.sameTopic, prompt.refs);
    // 「併入舊卡片」關著時不併入（#267）；已經併到一半的照樣做完，卡片才不會只有來源、沒有小節。
    if (target && (host.mergeTopics || this.topicProgress(row.key)) && !this.hasImages(row.key) && await this.topicMerge(row, card, target, events, at)) {
      if (parsed.draft.suggest) {
        host.taxonomySuggest.record("tag", parsed.draft.suggest, { page: target, sourceKey: row.key, title: card.title, from: card.category });
      }
      return;
    }
    // 沒有併入（舊版面、來源滿了，Q68；或設定關著）：至少標「可能同主題」。
    if (target && !card.related?.includes(target)) card.related = [target, ...(card.related ?? [])].slice(0, MAX_RELATED);
    at("images");
    const images = await this.images(row.key);
    at("create");
    // 建立前先記下「建立中」（#138）：建好卡片、還沒記錄就被中斷（重新部署、DO 被換掉）時，
    // 下一次看得出那張卡片是這裡建的，不會當成既有卡片併入；查不到時也會先等 Notion 索引再重建。
    host.sql.exec("UPDATE sources SET organize_reason = ? WHERE key = ?", `create:pending@${host.clock()}`, row.key);
    const cardId = await cards.createCard(card, images);
    at("verify");
    const mismatch = await cards.verifyCard(cardId, card, { images: images.uploads.length });
    if (mismatch.length) {
      log("WARN", "organize_verify_failed", { state: mismatch.join(",") });
      await cards.trashPage(cardId);
      throw new ApiError("verify_failed", 502);
    }
    this.record(row, cardId, "new", card, events, [], seed.url, seed.uncertain === true,
      seed.incomplete === UNFINISHED_POST ? "unfinished" : Boolean(seed.incomplete));
    // 模型建議新增的標籤（#133 第 5 步）：卡片建好、讀回確認之後才記，累積到門檻時通知。
    if (parsed.draft.suggest) {
      host.taxonomySuggest.record("tag", parsed.draft.suggest, { page: cardId, sourceKey: row.key, title: card.title, from: card.category });
    }
  }

  /** 這個來源有沒有圖片附件（有的話不併入主題卡，圖片要跟著自己的卡片）。 */
  private hasImages(key: string): boolean {
    return this.host.sql.exec<ImageRow>(`SELECT attachment_kind, attachment_mime, attachment_state, file_id, attachment_name
      FROM events WHERE source_key = ? AND state = 'done' AND attachment_kind IS NOT NULL`, key).toArray()
      .some((e) => readKind(e) === "image");
  }

  private topicProgress(key: string): TopicProgress | null {
    return JSON.parse(this.host.store.metaText(`organize_topic:${key}`) || "null") as TopicProgress | null;
  }

  /**
   * 主題卡併入（ADR 0009 Q58、Q70、Q71）：卡片是新版面、來源還沒滿時，在「來源」清單最後加一行、主題摘要下面加一個小節，
   * 重寫主題摘要（第一次併入時標題改成主題名稱），最後才把來源 Key 與網址寫進卡片，並記錄（復原用）。
   * 卡片是舊版面、來源滿了或卡片不在：回 false，呼叫端照舊建新卡片（Q68）。每一步做完就記進度，重試時接著做。
   */
  private async topicMerge(row: SourceRow, card: Card, cardId: string, events: EventRow[], at: (step: string) => void): Promise<boolean> {
    const { host } = this;
    const cards = this.cards();
    const progressKey = `organize_topic:${row.key}`;
    const saved = this.topicProgress(row.key);
    const p: TopicProgress = saved?.card === cardId ? saved : { card: cardId, draft: card };
    const save = (): void => host.store.setMeta(progressKey, JSON.stringify(p));
    if (!p.old) {
      at("topic_layout");
      const layout = await cards.topicLayout(cardId);
      const props = layout && layout.sources < TOPIC_MAX_SOURCES ? await cards.topicProps(cardId) : null;
      if (!layout || !props || props.keys.includes(row.key)) {
        host.store.setMeta(progressKey, "");
        log("INFO", "organize_topic_skipped", { state: !layout ? "layout" : props ? "same_key" : "full" });
        return false;
      }
      p.old = { title: props.title, summaryId: layout.summaryId, summary: layout.summary, lastSource: layout.lastSource,
        sources: layout.sources, keys: props.keys, urls: props.urls };
      save();
    }
    const old = p.old;
    if (!p.rewrite) {
      at("topic_model");
      const writer = host.cardWriter;
      if (!writer) throw new TypeError("card_writer_missing");
      const first = old.sources === 1;
      const prompt = buildTopicPrompt({ title: old.title, summary: old.summary, source: p.draft, first });
      const out = await writer.write(prompt);
      host.governor.providerOk(writer);
      this.spend(out);
      const rewrite = parseTopic(out.raw);
      if (!rewrite) throw new ApiError("topic_invalid", 502);
      // 第一次併入才改標題（Q71）；太長或空白時保留原標題，不多花一次縮短。
      const renamed = first && Boolean(rewrite.title) && [...rewrite.title].length <= TITLE_MAX && rewrite.title !== old.title;
      p.rewrite = { title: renamed ? rewrite.title : old.title, summary: rewrite.summary, renamed };
      save();
    }
    // 插入：先記下「送出過」再呼叫；重試時先查證插入位置後面是不是已經有這次的區塊（不明的寫入結果先查證）。
    const place = async (step: "source" | "section", afterId: string, blocks: NotionBlock[]): Promise<string[]> => {
      at(`topic_${step}`);
      if (p.tried?.[step]) {
        const found = await cards.blocksAfter(cardId, afterId, blocks.length);
        if (isInserted(found, blocks)) {
          const ids = found.map((b) => b.id);
          cards.foundInserted?.(cardId, afterId, blocks, ids);
          return ids;
        }
      }
      p.tried = { ...p.tried, [step]: true };
      save();
      return cards.insertAfter(cardId, afterId, blocks);
    };
    if (!p.source) {
      p.source = await place("source", old.lastSource, topicSourceBlocks(p.draft));
      save();
    }
    if (!p.section) {
      p.section = await place("section", old.summaryId, topicSectionBlocks(sectionHeading(p.draft), p.draft));
      save();
    }
    at("topic_summary");
    await cards.setParagraph(old.summaryId, p.rewrite.summary, cardId);
    at("topic_props");
    const urls = p.draft.sources.map((s) => s.url).filter((u): u is string => Boolean(u));
    await cards.setTopicProps(cardId, { ...(p.rewrite.renamed ? { title: p.rewrite.title } : {}),
      keys: [...new Set([...old.keys, row.key])], urls: [...new Set([...old.urls, ...urls])], updated: this.today() });
    const summary: OrganizedCard = { title: p.rewrite.title, lastSeq: events.at(-1)!.seq, urls,
      topic: { title: old.title, summaryId: old.summaryId, summary: old.summary, keys: old.keys, urls: old.urls, renamed: p.rewrite.renamed } };
    this.insertRecord(row.key, cardId, row.notion_page_id, "merge", summary, [...p.source, ...(p.section ?? [])]);
    host.store.setMeta(progressKey, "");
    log("INFO", "organize_topic_merged", { state: p.rewrite.renamed ? "renamed" : "kept" });
    return true;
  }

  /**
   * 這個來源的圖片（照片與 image/* 檔案）重新上傳到 Notion，給卡片用：收件匣頁面之後會被刪除，圖片要有自己的一份。
   * 從 Telegram 重新下載（file_id 仍可用）再上傳；最多 MAX_CARD_IMAGES 張。超過 5 MiB、下載或上傳失敗的圖片
   * 不擋卡片：卡片照寫，另寫一行說明有幾張沒放進去（第 3 段，ADR 0005）。
   */
  private async images(key: string): Promise<CardImages> {
    const { host } = this;
    const rows = host.sql.exec<ImageRow>(`SELECT attachment_kind, attachment_mime, attachment_state, file_id, attachment_name
      FROM events WHERE source_key = ? AND state = 'done' AND attachment_kind IS NOT NULL ORDER BY seq`, key).toArray()
      .filter((e) => readKind(e) === "image");
    const uploads: string[] = [];
    const reasons = new Map<string, number>();
    const skip = (reason: string): void => { reasons.set(reason, (reasons.get(reason) ?? 0) + 1); };
    for (const e of rows) {
      if (e.attachment_state === "too_large" || e.attachment_state === "too_large_telegram") { skip("原檔超過 5 MiB"); continue; }
      if (e.attachment_state !== "uploaded" || !e.file_id) { skip("收件時就沒有存下來"); continue; }
      if (uploads.length >= MAX_CARD_IMAGES) { skip(`每張卡片最多 ${MAX_CARD_IMAGES} 張`); continue; }
      try {
        const file = await host.files.getFile(e.file_id);
        const bytes = await host.files.download(file.path, MAX_NOTION_FILE_BYTES);
        uploads.push(await host.notion.upload({ name: e.attachment_name ?? "image", mime: e.attachment_mime, bytes }));
      } catch (error) {
        log("WARN", "organize_image_failed", { status: error instanceof ApiError ? error.status : 0 });
        skip("下載或上傳失敗");
      }
    }
    const missing = [...reasons.values()].reduce((a, b) => a + b, 0);
    return { uploads, imageNote: missing ? `有 ${missing} 張圖片沒有放進卡片：${[...reasons.keys()].join("、")}` : null };
  }

  /**
   * 「可能同主題」與標籤參考用的相似卡片（#26、#29，2026-12-04 使用者同意）：VaultDO 用向量找最像的 SIMILAR_CARDS 張，
   * 加上一小時內由這裡新建、可能還沒算向量的卡片。卡片資料庫還沒有「可能同主題」欄位，或 VaultDO 找不到
   * （沒開、逾時、Workers AI 用量到 95%）時回 null：這張卡片不找「可能同主題」，照常寫卡片。
   */
  private async similar(input: OrganizeInput): Promise<{ similar: CardSummary[]; recent: CardSummary[] } | null> {
    const { host } = this;
    const { store } = host;
    const now = host.clock();
    if (!store.meta("organize_columns_at") || now - store.meta("organize_columns_at") > COLUMNS_MAX_AGE_SECONDS) {
      const columns = await this.cards().columns();
      store.setMeta("organize_related_column", columns.related ? 1 : 0);
      // 「分類信心」欄位（#107）：寫卡片時看這個值決定要不要寫。
      store.setMeta("organize_confidence_column", columns.confidence ? 1 : 0);
      store.setMeta("organize_columns_at", now);
    }
    if (!store.meta("organize_related_column")) return null;
    const found = host.vault ? await host.vault.similarCards(similarText(input), SIMILAR_CARDS).then(released, (error: unknown) => {
      log("WARN", "organize_similar_failed", { status: error instanceof ApiError ? error.status : 0 });
      return null;
    }) : null;
    if (!found) return null;
    const summary = (c: { id: string; title: string; category: string; tags: string[] }): CardSummary =>
      ({ id: c.id, title: c.title, category: c.category, tags: c.tags, keys: [] });
    const similar = found.cards.map(summary);
    const known = new Set(similar.map((c) => c.id));
    const recent = host.sql.exec<{ card_page_id: string; card: string }>(`SELECT card_page_id, card FROM organized
      WHERE action = 'new' AND undone_at IS NULL AND at >= ? ORDER BY id DESC LIMIT ?`, now - RECENT_CARD_SECONDS,
      RECENT_CARDS + known.size).toArray()
      .filter((r) => !known.has(r.card_page_id)).slice(0, RECENT_CARDS).reverse()
      .map((r) => { const c = JSON.parse(r.card) as OrganizedCard;
        return summary({ id: r.card_page_id, title: c.title ?? "", category: c.category ?? "", tags: c.tags ?? [] }); });
    return { similar, recent };
  }

  /** 這個來源還沒復原的整理紀錄，由舊到新。 */
  private previous(key: string): OrganizedCard[] {
    return this.host.sql.exec<{ card: string }>("SELECT card FROM organized WHERE source_key = ? AND undone_at IS NULL ORDER BY id", key)
      .toArray().map((r) => JSON.parse(r.card) as OrganizedCard);
  }

  /**
   * 來源 Key 找不到卡片時，用網址找同一個來源的既有卡片：分類時展開的網址，以及以前併入時記下的網址
   * （單純再分享不會重新讀網頁，沒有素材）。回傳卡片與對到的網址；trashed 是這次剛清掉的卡片，不算。
   */
  private async sameSourceCards(row: SourceRow, seed: OrganizeSeed | null, trashed: string | null): Promise<{ cards: string[]; url: string | null }> {
    const landed = seed?.url ? landedUrl(row.canonical, seed.url, seed.unread === true) : null;
    const earlier = this.previous(row.key).flatMap((c) => c.urls ?? []).reverse().map((u) => landedUrl(row.canonical, u, false));
    const urls = [landed, ...earlier, row.canonical]
      .filter((u): u is string => Boolean(u && canonicalize(u)));
    const tried: string[] = [];
    for (const url of urls) {
      if (tried.some((t) => sameSource(t, url))) continue;
      tried.push(url);
      const cards = (await this.cards().findCardsByUrl(url)).filter((id) => id !== trashed);
      if (cards.length) return { cards, url };
    }
    return { cards: [], url: null };
  }

  /**
   * 同一個來源再分享：在原卡片來源底下加分享紀錄、更新日期，記錄加了哪些區塊（復原用）。
   * sameUrl：這個來源是用另一種網址找到卡片的；記下來，下次再分享時不用重讀網頁也找得到。
   */
  private async merge(row: SourceRow, cardId: string, events: EventRow[], at: (step: string) => void, sameUrl: string | null = null): Promise<void> {
    const { host } = this;
    const cards = this.cards();
    const previous = this.previous(row.key);
    const lastSeq = Math.max(-1, ...previous.map((c) => c.lastSeq ?? -1));
    // 卡片由 Claude Code 寫的（沒有紀錄）時，只記最近這一次分享；用另一種網址第一次併入時，每一次分享都還沒記過。
    const fresh = lastSeq >= 0 ? events.filter((e) => e.seq > lastSeq) : sameUrl ? events : events.slice(-1);
    // 卡片上的來源網址：#225 之後是清理後的網址，之前是分享的原始網址；兩種都拿去找卡片上的那一行來源。
    const urls = [...new Set([...previous.flatMap((c) => c.urls ?? []), ...events.map((e) => e.original_url), row.canonical, sameUrl ?? ""]
      .filter((u) => /^https?:\/\//u.test(u)).flatMap((u) => [u, cardSourceUrl(u)]))];
    const media = !urls.length;
    const added: string[] = [];
    at("append");
    // 每加一筆分享紀錄就記下區塊 ID：後面的步驟失敗重試時不再加一次（審查 ⑧，架構第 1 節 #5 不盲目重試）。
    const progressKey = `organize_merge:${row.key}`;
    const saved = JSON.parse(host.store.metaText(progressKey) || "null") as { card: string; blocks: Record<string, string> } | null;
    const blocks = saved?.card === cardId ? saved.blocks : {};
    for (const event of fresh.length ? fresh : events.slice(-1)) {
      const seq = String(event.seq);
      if (!blocks[seq]) {
        blocks[seq] = await cards.appendShare(cardId, media ? null : urls, shareLine(this.shareOf(event)));
        host.store.setMeta(progressKey, JSON.stringify({ card: cardId, blocks }));
      }
      added.push(blocks[seq]);
    }
    at("touch");
    await cards.touchCard(cardId, this.today());
    this.record(row, cardId, "merge", null, events, added, sameUrl);
    host.store.setMeta(progressKey, "");
  }

  private record(row: SourceRow, cardId: string, action: "new" | "merge", card: Card | null, events: EventRow[],
    added: string[], url: string | null, uncertain = false, incomplete: IncompleteKind | false = false): void {
    const summary: OrganizedCard = card
      ? { title: card.title, category: card.category, tags: card.tags ?? [], keys: card.sources.map((s) => s.key),
        urls: url ? [url] : [], lastSeq: events.at(-1)!.seq, ...(uncertain ? { uncertain } : {}), ...(incomplete ? { incomplete } : {}) }
      : { lastSeq: events.at(-1)!.seq, ...(url ? { urls: [url] } : {}) };
    // 標了「其他」：通知使用者（2026-12-02 使用者要求，另發一則新訊息，回覆原本的分享）。
    const notice = card?.tags?.length === 1 && card.tags[0] === OTHER_TAG ? "pending" : null;
    this.insertRecord(row.key, cardId, row.notion_page_id, action, summary, added, notice);
  }

  /** 寫一筆整理紀錄，並記下這張卡片要立刻更新（#266）。 */
  private insertRecord(key: string, cardId: string, page: string | null, action: "new" | "merge", summary: OrganizedCard,
    added: string[], notice: string | null = null): void {
    const { host } = this;
    const { id } = host.sql.exec<{ id: number }>(`INSERT INTO organized (source_key, card_page_id, inbox_page_id, action, card, added_blocks,
      at, notice_state) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`, key, cardId, page, action, JSON.stringify(summary),
    JSON.stringify(added), host.clock(), notice).one();
    host.cardSync.queue(id, cardId);
  }

  /**
   * 「其他」的通知：另發一則新訊息，回覆最近一次分享的那則訊息。先記 sending 再送。
   * Telegram 限流（429，確定沒送出）時留著，等限流結束由 retryNotices 再送；其他失敗或結果不明記 failed、不重送（避免重複訊息）。
   */
  private async notice(row: OrganizedRow, key: string): Promise<void> {
    const { host } = this;
    if (row.notice_state !== "pending") return;
    if (host.store.pausedUntil("telegram_pause") > host.clock()) {
      host.store.setMeta("notice_retry", 1);
      return;
    }
    const owner = host.owner;
    const message = host.sql.exec<{ id: string }>(`SELECT m.id FROM events e JOIN messages m ON m.id = e.message_id
      WHERE e.source_key = ? AND e.state = 'done' ORDER BY e.seq DESC LIMIT 1`, key).toArray()[0];
    const match = /^([1-9]\d*):([1-9]\d*)/u.exec(message?.id ?? "");
    if (!owner || !host.telegram.token || !match || Number(match[1]) !== owner) {
      host.sql.exec("UPDATE organized SET notice_state = 'failed' WHERE id = ?", row.id);
      return;
    }
    host.sql.exec("UPDATE organized SET notice_state = 'sending' WHERE id = ?", row.id);
    const title = (JSON.parse(row.card) as OrganizedCard).title ?? "";
    try {
      await host.telegram.send(owner, `這則分享找不到合適的標籤，已整理成卡片並標「${OTHER_TAG}」：${title}`, Number(match[2]));
      host.sql.exec("UPDATE organized SET notice_state = 'sent' WHERE id = ?", row.id);
    } catch (error) {
      const limited = error instanceof ApiError && error.status === 429;
      if (limited) {
        host.store.setMeta("telegram_pause", host.clock() + (error.retryAfter ?? retryDelay(1)));
        // 有通知等著重送：只有這時才查 organized 表（每次排 alarm 都掃整張表會耗讀取列數）。
        host.store.setMeta("notice_retry", 1);
      }
      host.sql.exec("UPDATE organized SET notice_state = ? WHERE id = ?", limited ? "pending" : "failed", row.id);
      log("WARN", "organize_notice_failed", { status: error instanceof ApiError ? error.status : 0 });
    }
  }

  /** 整理已收尾、但「其他」的通知還沒送出（遇到 429）：限流結束後由 alarm 再送（#93）。 */
  private pendingNotices(limit: number): Array<OrganizedRow & { source_key: string }> {
    return this.host.sql.exec<OrganizedRow & { source_key: string }>(`SELECT o.id, o.card_page_id, o.card, o.notice_state, o.source_key
      FROM organized o JOIN sources s ON s.key = o.source_key
      WHERE o.notice_state = 'pending' AND o.undone_at IS NULL AND s.organize_state IS NOT 'pending' ORDER BY o.id LIMIT ?`, limit).toArray();
  }

  async retryNotices(): Promise<void> {
    const { host } = this;
    if (!host.store.meta("notice_retry")) return;
    const rows = this.pendingNotices(3);
    if (!rows.length) {
      host.store.setMeta("notice_retry", 0);
      return;
    }
    for (const row of rows) {
      if (host.store.pausedUntil("telegram_pause") > host.clock()) return;
      await this.notice(row, row.source_key);
    }
  }

  /** 還有通知要重送時，限流結束就醒來。 */
  noticeWakeAt(now: number): number[] {
    if (!this.host.store.meta("notice_retry") || !this.host.telegram.token) return [];
    return [Math.max(now, this.host.store.pausedUntil("telegram_pause"))];
  }

  private spend({ costUsd, cache, openaiUsd }: DraftOutput): void {
    this.host.governor.addSpend(costUsd, "organize", openaiUsd);
    this.host.governor.addCache(cache, "organize");
  }

  /** 失敗的呼叫也可能已經計費（拒答、換格式前的那一次）：花費與快取用量照記。 */
  private charge(error: unknown): void {
    const { governor } = this.host;
    const { costUsd, openaiUsd } = chargedCost(error);
    if (costUsd) governor.addSpend(costUsd, "organize", openaiUsd);
    for (const cache of chargedCaches(error)) governor.addCache(cache, "organize");
  }

  /** 失敗：記下已計費的花費，限流時暫停 Notion；退避重試，用完轉 blocked（收件匣頁面留給 Claude Code）。 */
  private failure(error: unknown, attempt: number, step: string, now: number): { state: string; reason: string; nextAt: number } {
    const { host } = this;
    const kind = failureKind(error);
    if (kind === "internal") log("ERROR", "organize_internal_error", { attempt, state: step });
    this.charge(error);
    const status = error instanceof ApiError ? error.status : 0;
    if (status === 429 || status === 529) {
      const retryAfter = error instanceof ApiError ? error.retryAfter : null;
      host.store.setMeta("notion_pause", now + (retryAfter ?? retryDelay(attempt)));
    }
    // 併入時找不到對應的來源：重試也一樣，直接留給 Claude Code。
    const blocked = attempt >= ORGANIZE_MAX_ATTEMPTS || (error instanceof ApiError && error.code === "card_source_not_found");
    log("WARN", "organize_failed", { status, attempt, state: step, kind });
    return { state: blocked ? "blocked" : "pending", reason: `${step}:${kind}`,
      nextAt: blocked ? 0 : now + Math.max(60, retryDelay(attempt + 4)) };
  }

  /**
   * 一批分享（batch_id）裡每個來源的整理結果，依來源出現的順序。開關沒打開時回空陣列（回覆照舊）。
   * 每個來源看批次裡它最後一個事件：第一筆涵蓋這個事件（lastSeq ≥ 事件 seq）的整理紀錄就是這次的結果。
   * queue 是排隊的順序：一次更新很多批時由呼叫的人傳同一個進來，隊伍只讀一次。
   */
  batchStatus(batchId: string, queue = new QueueOrder(this.host)): OrganizeStatus[] {
    const { host } = this;
    if (!host.cardWriter) return this.offStatus(batchId);
    const now = host.clock();
    // 用 OpenAI 相容服務整理時（#21），暫停的說明寫那一家，不寫 Claude。
    const writer = host.cardWriter;
    const { provider, paid } = writer;
    const service = provider === "openai" ? { service: PROVIDER_LABEL.openai } : {};
    const sources = host.sql.exec<{ key: string; seq: number; organize_state: string | null; organize_reason: string | null;
      classify_state: string | null; classify_reason: string | null; classify_next_at: number;
      fetch_problem: string | null; fetch_retries: number; video_state: string | null }>(`SELECT e.source_key AS key,
      max(e.seq) AS seq, s.organize_state, s.organize_reason, s.classify_state, s.classify_reason, s.classify_next_at,
      s.fetch_problem, s.fetch_retries, s.video_state
      FROM events e JOIN messages m ON m.id = e.message_id JOIN sources s ON s.key = e.source_key
      WHERE m.batch_id = ? AND ${EVENT_DONE} GROUP BY e.source_key ORDER BY min(e.seq)`, batchId).toArray();
    // 這幾項和來源無關：整批只讀一次。
    const paused = once(() => host.governor.providerPaused(writer, now));
    const overBudget = once(() => paid !== false && host.governor.monthSpend() >= host.budgetUsd);
    const setupProblem = once(() => Boolean(host.cardsSetup.problem()));
    return sources.map((s): OrganizeStatus | null => {
      const row = host.sql.exec<{ id: number; action: string; card: string; card_page_id: string; inbox_page_id: string | null;
        at: number; undone_at: number | null; undo_asked_at: number | null }>(
        `SELECT id, action, card, card_page_id, inbox_page_id, at, undone_at, undo_asked_at FROM organized
        WHERE source_key = ? AND json_extract(card, '$.lastSeq') >= ? ORDER BY id LIMIT 1`, s.key, s.seq).toArray()[0];
      // 卡片寫好了、搜尋與匯出還在更新（#266）：還是「正在整理」；復原的併入還在更新時仍是「正在復原」。
      const sync = row ? host.cardSync.status(row.id) : null;
      if (row && sync === "syncing" && row.undone_at === null) return { kind: "waiting" };
      if (row && sync === "syncing") {
        return { kind: "merge", id: row.id, title: this.titleOf(row), undone: false, undoable: true, confirming: true, busy: true,
          ...((JSON.parse(row.card) as OrganizedCard).topic ? { topic: true } : {}) };
      }
      if (row) {
        const kept = row.undone_at === null ? this.awaitingSupplement(s.key, row.inbox_page_id) : null;
        return { ...(Array.isArray(sync) && sync.length ? { gaps: sync } : {}), kind: row.action === "merge" ? "merge" : "new", id: row.id, title: this.titleOf(row), undone: row.undone_at !== null,
          undoable: row.undone_at === null && now - row.at < UNDO_SECONDS,
          ...((JSON.parse(row.card) as OrganizedCard).uncertain ? { uncertain: true } : {}),
          ...((JSON.parse(row.card) as OrganizedCard).topic ? { topic: true } : {}),
          ...(row.undone_at === null && row.undo_asked_at !== null ? { confirming: true } : {}),
          ...(row.undone_at === null && this.undoing.has(row.id) ? { busy: true } : {}),
          ...(row.undone_at !== null && this.redoing.has(row.id) ? { redoing: true }
            : row.undone_at !== null && [null, NOTION_PAUSED].includes(this.redoCheck(row.id)) ? { redoable: true } : {}),
          // 收件匣頁面留著等使用者補充（2026-12-06、#336），回覆提醒補上內容。
          ...(kept ? { incomplete: kept } : {}) };
      }
      // 等抽畫面額度重置（#58）：說明要等到哪一天，不算進排隊。
      if (s.classify_state === "pending" && s.classify_reason === MEDIA_WAIT_REASON) {
        return { kind: "media_wait", resume: formatLocal(s.classify_next_at, host.timeZone).slice(5, 10).replace("-", "/") };
      }
      // 沒有字幕的 YouTube 影片排隊等 Gemini 看（ADR 0009 Q53）。
      if (s.classify_state === "pending" && s.video_state === "pending") return { kind: "video_wait" };
      // 網頁暫時連不上、等重試（#115）：說明發生什麼事、什麼時候再讀、第幾次重試。
      if (s.classify_state === "pending" && s.classify_reason === SITE_WAIT_REASON && s.fetch_problem) {
        const at = formatLocal(s.classify_next_at, host.timeZone).slice(5).replace("-", "/");
        return { kind: "site_wait", text: siteWaitText(JSON.parse(s.fetch_problem) as FetchProblem, s.fetch_retries, at) };
      }
      // 本月 Claude 花費到了上限（#138）：說明換月後再整理，或用 Claude Code 整理；不寫「正在整理」。
      // Claude API 額度用完（#151）：說明暫停到什麼時候再試；儲值或額度入帳後就會繼續。
      if (s.organize_state === "pending" && paused()) {
        return { kind: "credit_wait", auth: host.governor.authOf(provider) !== 402, ...service,
          resume: formatLocal(host.governor.retryAt(provider), host.timeZone).slice(5).replace("-", "/") };
      }
      if (s.organize_state === "pending" && overBudget()) {
        return { kind: "budget_wait", ...service, resume: formatLocal(host.governor.budgetResetAt(), host.timeZone).slice(5, 10).replace("-", "/") };
      }
      // 卡片資料庫沒連上、沒有權限或欄位不對（#224）：說明暫停，不寫「正在整理」。
      // 還在等分類、分類完會整理的也一樣：分類照常做，但先說明整理暫停（第一則回覆就不寫「排隊中」）。
      if ((s.organize_state === "pending" || (s.organize_state === null && s.classify_state === "pending")) && setupProblem()
        && (s.organize_state === "pending" || host.organize.ready())) {
        return { kind: "setup_wait" };
      }
      if (s.organize_state === "pending" || (s.organize_state === null && s.classify_state === "pending")) {
        // 有通道時（#86 第二段）：正在通道裡跑的寫「正在整理」，其他寫「排隊中，前面還有 N 則」（N 只算還沒開始的）。
        if (!host.laneClients?.length) return { kind: "waiting", ahead: queue.ahead(s.key) };
        return queue.running(s.key) ? { kind: "waiting" } : { kind: "queued", ahead: queue.ahead(s.key) };
      }
      if (s.organize_state === "skipped" && s.organize_reason === "needs_info") {
        // 網頁讀不到（#115）：說明原因，請使用者補充。
        return s.fetch_problem ? { kind: "needs_info", reason: problemText(JSON.parse(s.fetch_problem) as FetchProblem) }
          : { kind: "needs_info" };
      }
      if (s.organize_state === "blocked") return { kind: "fallback" };
      if (s.organize_state === null && s.organize_reason === REDO_GONE_REASON) return { kind: "redo_gone" };
      // 沒排整理（開關打開前的來源、人工分類過的頁面）、使用者自己整理掉或標「不自動整理」：回覆不提整理。
      return null;
    }).filter((status): status is OrganizeStatus => status !== null);
  }

  /**
   * 自動整理關閉時的回覆（2026-12-06、#336）：貼文還在分類時先不收尾（不加文字），分類後內容不完整的提醒補上。
   * 沒有分類（沒開自動分類）時回空陣列，回覆照舊。
   */
  private offStatus(batchId: string): OrganizeStatus[] {
    const { host } = this;
    if (!host.classifier) return [];
    return host.sql.exec<{ url: string | null; organize_state: string | null; organize_reason: string | null; classify_state: string | null }>(
      `SELECT min(e.original_url) AS url, s.organize_state, s.organize_reason, s.classify_state
      FROM events e JOIN messages m ON m.id = e.message_id JOIN sources s ON s.key = e.source_key
      WHERE m.batch_id = ? AND ${EVENT_DONE} GROUP BY e.source_key ORDER BY min(e.seq)`, batchId).toArray()
      .map((s): OrganizeStatus | null => {
        if (s.organize_state === "skipped" && s.organize_reason === "incomplete") {
          // 沒有整理紀錄可以查原因：X 兩種都可能，其他平台只會是沒講完。
          return { kind: "incomplete", incomplete: s.url && xStatusId(s.url) ? "either" : "unfinished" };
        }
        if (s.classify_state === "pending" && s.url && isPostUrl(s.url)) return { kind: "reading" };
        return null;
      }).filter((status): status is OrganizeStatus => status !== null);
  }

  /** 整理紀錄的卡片標題；併入的紀錄沒有標題時，找同一張卡片最早的紀錄。 */
  private titleOf(row: { card: string; card_page_id: string }): string {
    const own = (JSON.parse(row.card) as OrganizedCard).title;
    if (own) return own;
    const first = this.host.sql.exec<{ card: string }>(`SELECT card FROM organized WHERE card_page_id = ? AND action = 'new'
      ORDER BY id LIMIT 1`, row.card_page_id).toArray()[0];
    return first ? (JSON.parse(first.card) as OrganizedCard).title ?? "" : "";
  }

  /**
   * 復原一次自動整理（使用者按了回覆下方的「復原」，ADR 0005）。回傳要顯示給使用者的一句話。
   * 新卡片：卡片移到垃圾桶。併入：拿掉這次加的分享紀錄。兩者都把收件匣頁面從垃圾桶還原並標「不自動整理」
   * （2026-12-02 使用者決定併入也還原頁面，分享不會消失）。每一步都可以重做，失敗時再按一次即可。
   */
  async undo(organizedId: number): Promise<string> {
    const early = this.undoCheck(organizedId);
    if (early) return early;
    // 第一個 await 之前就記下「復原中」：途中再按一次時 undoCheck 直接回「正在復原」，不會重做到一半報錯（#93）。
    this.undoing.add(organizedId);
    try {
      // 動 Notion 之前先把回覆的按鈕原地改成「⏳ 正在復原…」（#213；改不了只記 log，照樣復原）。
      await this.host.replies.showBatchNow(organizedId);
      return await this.runUndo(organizedId);
    } finally {
      this.undoing.delete(organizedId);
    }
  }

  /**
   * 使用者按了「復原」（#213）：先不動 Notion，回覆換成「確定復原」「取消」。呼叫前先用 undoCheck 確認可以復原。
   */
  askUndo(organizedId: number): void {
    this.host.sql.exec("UPDATE organized SET undo_asked_at = ? WHERE id = ? AND undone_at IS NULL", this.host.clock(), organizedId);
    this.reopenReplies(organizedId);
  }

  /** 使用者在確認畫面按了「取消」（#213）：回覆改回原本的「復原」按鈕。回傳按鈕上方的提示。 */
  cancelUndo(organizedId: number): string {
    const cleared = this.host.sql.exec("UPDATE organized SET undo_asked_at = NULL WHERE id = ?", organizedId);
    if (!cleared.rowsWritten) return "找不到這次整理的紀錄。";
    this.reopenReplies(organizedId);
    return UNDO_CANCELLED;
  }

  /** 重新打開這次整理的來源的批次回覆，讓 refreshReplies 依目前的狀態編輯（文字與按鈕）。 */
  reopenReplies(organizedId: number): void {
    const source = this.host.sql.exec<{ source_key: string }>("SELECT source_key FROM organized WHERE id = ?", organizedId).toArray()[0];
    if (source) this.host.replies.reopen(source.source_key);
  }

  /**
   * 不用呼叫 Notion 就能回答的情況（找不到、已復原、過期、正在復原、整理還在收尾、Notion 限流）：回傳要顯示的一句話；
   * 要真的去復原時回 null。按鈕先用這個回應，才不會等 Notion 做完按鈕一直轉圈（#93）。
   */
  undoCheck(organizedId: number): string | null {
    const { host } = this;
    const row = host.sql.exec<{ source_key: string; card_page_id: string; action: string; at: number; undone_at: number | null }>(
      "SELECT source_key, card_page_id, action, at, undone_at FROM organized WHERE id = ?", organizedId).toArray()[0];
    if (!row) return "找不到這次整理的紀錄。";
    if (this.undoing.has(organizedId)) return UNDO_IN_PROGRESS;
    // 已經復原過（畫面還沒換掉的按鈕、連按「確定復原」）：不跳提示，呼叫端重新整理回覆（2026-12-17）。
    if (row.undone_at !== null) return UNDO_DONE;
    if (host.clock() - row.at >= UNDO_SECONDS) return "已超過 30 天，Notion 垃圾桶已清空，無法復原。";
    if (host.store.pausedUntil("notion_pause") > host.clock()) return "Notion 暫時限流，請過幾分鐘再按一次。";
    const keys = [row.source_key, ...(row.action === "merge" ? [] : host.sql.exec<{ source_key: string }>(
      "SELECT source_key FROM organized WHERE card_page_id = ? AND id > ? AND undone_at IS NULL", row.card_page_id, organizedId)
      .toArray().map((r) => r.source_key))];
    // 整理還沒收尾（收件匣頁面還沒移到垃圾桶）：這時復原會和 alarm 的重試互相覆寫（審查 ⑨）。
    const busy = host.sql.exec<{ n: number }>(`SELECT count(*) AS n FROM sources WHERE organize_state = 'pending'
      AND key IN (SELECT value FROM json_each(?))`, JSON.stringify(keys)).one().n;
    return busy ? "整理還在收尾，請過一下再按一次。" : null;
  }

  /**
   * 「重新整理」（#215）不用呼叫 Notion 就能回答的情況：回傳要顯示的一句話；可以重新整理時回 null。
   * 自動整理關閉、超過 30 天、讀到的內容已依保留期清掉時都不能重新整理（回覆上也不出現按鈕）。
   */
  redoCheck(organizedId: number): string | null {
    const { host } = this;
    const row = host.sql.exec<{ source_key: string; undone_at: number | null }>(
      "SELECT source_key, undone_at FROM organized WHERE id = ?", organizedId).toArray()[0];
    // 紀錄已經不在：重新整理做完了（或 clear_undo 清掉了），畫面上的按鈕還沒換掉。不跳提示（2026-12-17）。
    if (!row) return REDO_GONE_RECORD;
    if (this.redoing.has(organizedId)) return REDO_IN_PROGRESS;
    if (row.undone_at === null) return "這次整理沒有復原，不用重新整理。";
    if (!host.cardWriter || !host.cards) return "自動整理沒有打開，無法重新整理。";
    if (host.clock() - row.undone_at >= REDO_SECONDS) return "復原已超過 30 天，無法重新整理；可以用 Claude Code 的 /gleaner-organize 整理。";
    if (host.sql.exec("SELECT 1 FROM events WHERE source_key = ? AND understand_state = 'pruned' LIMIT 1", row.source_key)
      .toArray().length) return PRUNED_NOTE;
    if (host.store.pausedUntil("notion_pause") > host.clock()) return NOTION_PAUSED;
    return null;
  }

  /**
   * 使用者在已復原的回覆按了「重新整理」（#215，誤觸復原時自己救回來）。呼叫前先用 redoCheck 確認可以重新整理。
   * 收件匣頁面改回「待整理」，清掉這個來源的「已復原」紀錄，重新排入分類（強制，蓋過上次的分類）；分類完成照常排入整理。
   * 整理素材在整理完成時已清掉，所以重新分類一次（多一次分類與一次整理的花費）。
   * 收件匣頁面已經不在時只清掉紀錄（分類狀態也清掉），回傳 "gone"：之後再分享會建新頁面、分類並整理。
   */
  async redo(organizedId: number): Promise<"queued" | "gone"> {
    const { host } = this;
    this.redoing.add(organizedId);
    try {
      // 動 Notion 之前先把按鈕原地改成「⏳ 整理中…」（改不了只記 log，照樣處理）。
      await host.replies.showBatchNow(organizedId);
      const key = host.sql.exec<{ source_key: string }>("SELECT source_key FROM organized WHERE id = ?", organizedId).one().source_key;
      const page = host.sql.exec<{ notion_page_id: string | null }>("SELECT notion_page_id FROM sources WHERE key = ?", key)
        .one().notion_page_id;
      let gone = !page;
      if (page) {
        try {
          gone = (await host.notion.pageFields(page)).gone;
        } catch (error) {
          if (!(error instanceof ApiError && error.status === 404)) throw error;
          gone = true;
        }
        if (!gone) await host.notion.markNew(page);
      }
      host.storage.transactionSync(() => {
        // 先重新打開回覆（之後刪掉紀錄，回覆改成正在整理，整理好再改成新的結果）。
        host.replies.reopen(key);
        host.sql.exec("DELETE FROM organized WHERE source_key = ? AND undone_at IS NOT NULL", key);
        if (gone) {
          host.sql.exec(`UPDATE sources SET organize_state = NULL, organize_reason = ?, organize_input = NULL,
            classify_state = NULL, classify_reason = NULL WHERE key = ?`, REDO_GONE_REASON, key);
        } else {
          host.sql.exec(`UPDATE sources SET organize_state = NULL, organize_reason = NULL, organize_input = NULL,
            classify_state = 'pending', classify_attempts = 0, classify_next_at = ?, classify_reason = 'reorganize',
            classify_force = 1 WHERE key = ?`, host.clock(), key);
        }
      });
      log("INFO", "organize_redo", { state: gone ? "gone" : "queued" });
      return gone ? "gone" : "queued";
    } finally {
      this.redoing.delete(organizedId);
    }
  }

  /**
   * clear_undo（#216）：用來源 Key 或分享的網址找到被復原過的來源。回傳來源 Key 與被復原的卡片標題；
   * 找不到或沒有「已復原」紀錄時回錯誤說明（給 Agent 看，英文）。
   */
  undoneSource(ref: { key?: string; url?: string }): { key: string; title: string } | { error: string } {
    const { host } = this;
    const key = ref.key ? host.sql.exec<{ key: string }>("SELECT key FROM sources WHERE key = ?", ref.key).toArray()[0]?.key
      : host.sql.exec<{ key: string }>(`SELECT key FROM sources WHERE canonical = ?
        UNION SELECT source_key AS key FROM events WHERE original_url = ? LIMIT 1`, ref.url ?? "", ref.url ?? "").toArray()[0]?.key;
    if (!key) return { error: ref.key ? "No source with this Key." : "No source with this URL; try the inbox page's Key instead." };
    const row = host.sql.exec<{ card: string; card_page_id: string }>(`SELECT card, card_page_id FROM organized
      WHERE source_key = ? AND undone_at IS NOT NULL ORDER BY id DESC LIMIT 1`, key).toArray()[0];
    const state = host.sql.exec<{ organize_reason: string | null }>("SELECT organize_reason FROM sources WHERE key = ?", key).one();
    if (!row && state.organize_reason !== "undone") {
      return { error: "This source has no undone record: Gleaner will organize it normally, nothing to clear." };
    }
    return { key, title: row ? this.titleOf(row) : "" };
  }

  /**
   * 使用者同意了 clear_undo 的提案（#216）：Agent 已經把來源整理進卡片，清掉「已復原」紀錄。
   * 刪掉已復原的整理紀錄、整理狀態改成 done：之後再分享時，收件匣頁面不在了就建新頁面並排入併入（enqueueReshare），
   * 依卡片的「來源Key」找到 Agent 整理好的卡片。回覆重新打開，拿掉「已復原」那行與「重新整理」按鈕。
   * 收件匣頁面還在（還沒有人整理，2026-12-17 驗收 E5）：頁面改回「待整理」並照「重新整理」的做法重新分類、整理成卡片；
   * 不改的話頁面一直標著「不自動整理」，再分享也只會略過。
   */
  async clearUndo(key: string): Promise<{ done: boolean; message: string }> {
    const { host } = this;
    const undone = host.sql.exec("SELECT 1 FROM organized WHERE source_key = ? AND undone_at IS NOT NULL LIMIT 1", key).toArray().length
      || host.sql.exec("SELECT 1 FROM sources WHERE key = ? AND organize_reason = 'undone'", key).toArray().length;
    if (!undone) return { done: false, message: "這個來源已經沒有「已復原」紀錄了（可能已經按過「重新整理」）。" };
    const page = host.sql.exec<{ notion_page_id: string | null }>("SELECT notion_page_id FROM sources WHERE key = ?", key)
      .one().notion_page_id;
    let kept = false;
    if (page) {
      try {
        kept = !(await host.notion.pageFields(page)).gone;
        if (kept) await host.notion.markNew(page);
      } catch (error) {
        if (!(error instanceof ApiError && error.status === 404)) {
          log("WARN", "organize_undo_clear_failed", { status: error instanceof ApiError ? error.status : 0 });
          return { done: false, message: "收件匣頁面改不回「待整理」（Notion 暫時有問題），紀錄沒有清掉；請稍後再請 Agent 提出一次。" };
        }
        kept = false;
      }
    }
    host.storage.transactionSync(() => {
      host.replies.reopen(key);
      host.sql.exec("DELETE FROM organized WHERE source_key = ? AND undone_at IS NOT NULL", key);
      if (kept) {
        host.sql.exec(`UPDATE sources SET organize_state = NULL, organize_reason = NULL, organize_input = NULL,
          classify_state = 'pending', classify_attempts = 0, classify_next_at = ?, classify_reason = 'reorganize',
          classify_force = 1 WHERE key = ?`, host.clock(), key);
      } else {
        host.sql.exec(`UPDATE sources SET organize_state = 'done', organize_reason = NULL, organize_input = NULL
          WHERE key = ? AND (organize_state IS NULL OR organize_state != 'pending')`, key);
      }
    });
    log("INFO", "organize_undo_cleared", { state: kept ? "queued" : "cleared" });
    return { done: true, message: kept ? "已清掉「已復原」紀錄，收件匣頁面改回「待整理」，會重新整理成卡片。"
      : "已清掉「已復原」紀錄：之後再分享同一個網址，會照常自動併進卡片。" };
  }

  private async runUndo(organizedId: number): Promise<string> {
    const { host } = this;
    const row = host.sql.exec<{ id: number; source_key: string; card_page_id: string; inbox_page_id: string | null; action: string;
      card: string; added_blocks: string; at: number; undone_at: number | null }>(`SELECT id, source_key, card_page_id, inbox_page_id, action,
      card, added_blocks, at, undone_at FROM organized WHERE id = ?`, organizedId).toArray()[0];
    const info = JSON.parse(row.card) as OrganizedCard;
    // 新卡片之後又併入過的分享：卡片進垃圾桶時，那些分享的收件匣頁面也要一起還原，否則留在垃圾桶 30 天後消失（審查 ⑦）。
    const later = row.action === "merge" ? [] : host.sql.exec<{ id: number; source_key: string; inbox_page_id: string | null }>(
      `SELECT id, source_key, inbox_page_id FROM organized WHERE card_page_id = ? AND id > ? AND undone_at IS NULL ORDER BY id`,
      row.card_page_id, row.id).toArray();
    const all = [row, ...later];
    const cards = this.cards();
    if (row.action === "merge") {
      for (const block of JSON.parse(row.added_blocks) as string[]) await cards.deleteBlock(block, row.card_page_id);
      if (info.topic) await this.undoTopic(row, info);
    } else {
      await cards.trashPage(row.card_page_id);
    }
    for (const r of all) {
      if (!r.inbox_page_id) continue;
      await host.notion.restorePage(r.inbox_page_id);
      await host.notion.markOptOut(r.inbox_page_id);
    }
    for (const r of all) {
      host.sql.exec("UPDATE organized SET undone_at = ? WHERE id = ?", host.clock(), r.id);
      host.sql.exec(`UPDATE sources SET organize_state = 'skipped', organize_reason = 'undone'
        WHERE key = ? AND notion_page_id = ?`, r.source_key, r.inbox_page_id);
      // 重新打開這個來源的批次回覆：文字改成「已復原」並拿掉按鈕（refreshReplies 會比對文字，沒變的不編輯）。
      host.replies.reopen(r.source_key);
    }
    // 搜尋、張數與 Claude 連線立刻跟著改（#266）：新卡片馬上搜尋不到；併入的重新匯出，好了才顯示「已復原」。
    host.cardSync.queue(row.id, row.card_page_id, row.action !== "merge");
    await host.cardSync.flush();
    log("INFO", "organize_undone", { state: row.action });
    if (info.topic) return "已復原：拿掉這次併入的來源與小節，主題摘要與標題改回原本的樣子，收件匣頁面已還原。";
    return row.action === "merge" ? "已復原：拿掉這次的分享紀錄，收件匣頁面已還原。" : "已復原：卡片已移到垃圾桶，收件匣頁面已還原。";
  }

  /**
   * 復原主題卡併入（Q73）：從來源 Key 與網址拿掉這次的來源；這是那張卡片最近一次還沒復原的主題併入時，
   * 主題摘要與標題也改回併入前的樣子（之後又併入過，摘要已包含後來的來源，就不改，免得蓋掉）。卡片已不在時不用改。
   */
  private async undoTopic(row: { id: number; source_key: string; card_page_id: string }, info: OrganizedCard): Promise<void> {
    const { host } = this;
    const topic = info.topic!;
    const cards = this.cards();
    const props = await cards.topicProps(row.card_page_id);
    if (!props) return;
    const later = host.sql.exec<{ card: string }>(`SELECT card FROM organized WHERE card_page_id = ? AND id > ? AND undone_at IS NULL`,
      row.card_page_id, row.id).toArray().some((r) => Boolean((JSON.parse(r.card) as OrganizedCard).topic));
    if (!later) await cards.setParagraph(topic.summaryId, topic.summary, row.card_page_id);
    const added = new Set(info.urls ?? []);
    await cards.setTopicProps(row.card_page_id, { ...(!later && topic.renamed ? { title: topic.title } : {}),
      keys: props.keys.filter((k) => k !== row.source_key),
      urls: props.urls.filter((u) => !added.has(u) || topic.urls.includes(u)) });
  }

  /** 下一個等待整理的來源何時到期。 */
  wakeAt(_now: number): number[] {
    const { host } = this;
    const at = host.sql.exec<AtRow>(`SELECT min(organize_next_at) AS at FROM sources WHERE organize_state = 'pending'
      AND notion_page_id IS NOT NULL AND (classify_state IS NULL OR classify_state != 'pending')`).one().at;
    return at === null ? [] : [Math.max(at, host.store.pausedUntil("notion_pause"), host.cardsSetup.recheckAt())];
  }
}

/** 附件讀到的內容 → 卡片的逐字稿與畫面描述（照原文，只放 Notion）。 */
export function transcriptsOf(items: Array<{ read_kind?: string | null; transcript?: string | null; visual?: string | null }>): CardTranscript[] {
  const out: CardTranscript[] = [];
  for (const item of items) {
    if (item.transcript) out.push({ label: "影片逐字稿", text: item.transcript });
    if (item.visual) out.push({ label: item.read_kind === "image" ? "圖片內容" : "影片畫面", text: item.visual });
  }
  return out;
}
