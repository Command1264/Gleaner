// 自動分類（階段 (b)，架構第 3 節「自動分類」；issue #53 從 InboxDO 拆出）。
// 抓網頁標題與簡介、讀附件 → 模型分類 → 寫回 Notion；失敗時退避重試，用完 CLASSIFY_MAX_ATTEMPTS 次轉 blocked。
import { UNKNOWN_CATEGORY, buildPrompt, metaLines, noteText, parseResult, readingScope, splitTags } from "../core/classify.ts";
import { failureKind } from "../core/failure.ts";
import { UNFINISHED_POST, looksUnfinished } from "../core/unfinished.ts";
import { type FetchProblem, SITE_RETRY_DELAYS, SITE_WAIT_REASON, domainHost, problemText } from "../core/fetch-problem.ts";
import { resetAt } from "../core/usage.ts";
import { MEDIA_PAUSED, MEDIA_WAIT_REASON } from "../reader.ts";
import { MAX_READ_ITEMS, promptLines, readingParts, unreadNote } from "../core/understand.ts";
import { ApiError } from "../http.ts";
import { chargedCaches, chargedCost } from "../llm.ts";
import { log } from "../log.ts";
import { mayHaveLinkVideo } from "../metadata.ts";
import { exaExtraTarget, withExaText } from "../platforms/exa.ts";
import { STATUS_NEEDS_INFO } from "../notion.ts";
import type { Classifier, ClassifyResult, FailureOutcome, InboxHost, LinkMeta, ReadingItem } from "./host.ts";
import { transcriptsOf } from "./organize.ts";
import { type AtRow, retryDelay } from "./store.ts";
import { NOT_WAITING_VIDEO, VIDEO_WAIT_REASON } from "./video.ts";

export const CLASSIFY_MAX_ATTEMPTS = 5;
/** 既有標籤快照（meta 表）：上次 Claude 分類呼叫的時間與當時標成快取的標籤清單。 */
const TAG_SNAPSHOT_KEY = "classify_tag_snapshot";
/** 快照沿用多久：1 小時快取從請求開始算，留 5 分鐘餘裕（呼叫前就記時間、時鐘誤差）。 */
const TAG_SNAPSHOT_SECONDS = 55 * 60;
// 媒體分享沒有網址時，提示詞裡的網址欄位。
export const NO_URL = "（Telegram 附件，沒有網址）";
// 媒體分享沒有說明文字時，不呼叫模型直接寫入的「閱讀範圍」（依附件種類）與「分類模型」。
const MEDIA_ONLY_MODEL = "gleaner:未讀圖";
// 網頁讀不到（明確拒絕、不存在、一直連不上）且沒有備註、人工補充與附件內容時，不呼叫模型直接寫入的「分類模型」（#115）。
const UNREAD_SITE_MODEL = "gleaner:網站讀不到";

function mediaOnlyScope(kind: string | null | undefined, album: boolean): string {
  if (album) return "只有相簿，尚未讀圖";
  const scopes: Record<string, string> = { photo: "只有截圖，尚未讀圖", video: "只有影片，尚未讀取內容", animation: "只有 GIF，尚未讀取內容" };
  return scopes[String(kind)] ?? "只有檔案，尚未讀取內容";
}

/** 等待分類的來源（classifyNext 的查詢結果）。 */
type SourceRow = {
  key: string;
  notion_page_id: string;
  classify_attempts: number;
  media: number;
  classify_force: number;
  fetch_retries: number;
};

/** 分類與補讀共用的模型輸入。 */
export interface ClassifyInput {
  url: string;
  notes: string;
  meta: LinkMeta | null;
  schema: { tags: string[] };
  items: ReadingItem[];
}

/** classifyFailure 的情境：第幾次嘗試、進行到哪一步，以及是分類（classify）還是補讀（backfill）。 */
export interface FailureContext {
  attempt: number;
  step: string;
  now: number;
  event: "classify" | "backfill";
}

export class Classify {
  private readonly host: InboxHost;

  constructor(host: InboxHost) {
    this.host = host;
  }

  /** 分類開啟、Notion 設定完整，而且本月還沒到預算上限（或有免費模型）。 */
  classifyReady(): boolean {
    const { host } = this;
    return Boolean(host.classifier) && host.writer.notionReady() &&
      (host.governor.monthSpend() < host.budgetUsd || Boolean(host.classifier?.hasFree));
  }

  /** 有沒有已到期、等著分類的來源（alarm 用來決定這次要不要補讀舊頁）。 */
  classifyDue(now: number): boolean {
    return this.host.sql.exec(`SELECT 1 FROM sources WHERE classify_state = 'pending' AND classify_next_at <= ?
        AND notion_page_id IS NOT NULL AND ${NOT_WAITING_VIDEO} LIMIT 1`, now).toArray().length > 0;
  }

  /** 分類開啟時才用：拆分前直接用 this.classifier（classifyReady 已確認存在）。 */
  private classifier(): Classifier {
    const { classifier } = this.host;
    if (!classifier) throw new TypeError("classifier_missing");
    return classifier;
  }

  /**
   * 分類一個等待中的來源：抓網頁標題與簡介 → 模型分類 → 寫回 Notion（架構第 3 節「自動分類」）。
   * 人工分類過的頁面（分類模型空白、但分類或建議有值）不動。失敗時退避重試，用完轉 blocked。
   */
  async classifyNext(busy = false, only: string | null = null): Promise<void> {
    const { host } = this;
    const { reading, store } = host;
    const now = host.clock();
    if (!this.classifyReady() || store.pausedUntil("notion_pause") > now) return;
    const source = host.sql.exec<SourceRow>(`SELECT key, notion_page_id, classify_attempts, media, classify_force, fetch_retries FROM sources
      WHERE classify_state = 'pending' AND classify_next_at <= ? AND notion_page_id IS NOT NULL AND (? IS NULL OR key = ?)
        AND ${NOT_WAITING_VIDEO}
      ORDER BY classify_next_at LIMIT 1`, now, only, only).toArray()[0];
    if (!source) return;
    // 讀附件要多十幾個請求：這次 alarm 已經寫過事件時先不讀，留到下一次 alarm（維持在 50 個 subrequest 以內）。
    if (busy && host.reader && reading.readableEvents(source.key).slice(0, MAX_READ_ITEMS).some((e) => !e.understand_state)) return;
    // X 貼文與 IG Reels 可能有影片要下載與轉逐字稿，同樣留到下一次 alarm。
    if (busy && host.reader && !source.media) {
      const link = reading.linkEvent(source.key);
      if (link && !link.understand_state && mayHaveLinkVideo(link.original_url)) return;
    }
    const attempt = source.classify_attempts + 1;
    host.sql.exec("UPDATE sources SET classify_attempts = ? WHERE key = ?", attempt, source.key);
    // 補讀排入的（classify_force = 1）完成或確定略過時清掉；失敗轉 blocked 時保留，/retry 之後仍會重新判斷。
    const finish = (state: string | null, reason: string | null = null, nextAt = 0): void => {
      host.sql.exec(
        `UPDATE sources SET classify_state = ?, classify_reason = ?, classify_next_at = ?,
          classify_force = CASE WHEN ? IN ('done', 'skipped') OR ? IS NULL THEN 0 ELSE classify_force END WHERE key = ?`,
        state, reason, nextAt, state, state, source.key);
    };
    // 目前進行到哪一步：失敗時記進 log 與 classify_reason，才知道是 Notion、模型還是寫回出錯。
    let step = "notion_schema";
    try {
      const events = host.sql.exec<{ original_url: string; attachment_kind: string | null; raw_text: string }>(
        `SELECT e.original_url, e.attachment_kind, m.raw_text FROM events e JOIN messages m ON m.id = e.message_id
        WHERE e.source_key = ? AND e.state = 'done' ORDER BY e.seq DESC`, source.key).toArray();
      if (!events.length) return finish(null, "no_events");
      // 逐字稿與畫面描述已依保留期清掉（#56）：重新分類會少了這些內容，甚至把好的分類改成「待補資料」，所以保留 Notion 上原本的分類。
      if (host.sql.exec("SELECT 1 FROM events WHERE source_key = ? AND understand_state = 'pruned' LIMIT 1", source.key)
        .toArray().length) return finish("skipped", "reading_pruned");
      let notes = [...new Set(events.map((e) => noteText(e.raw_text)).filter(Boolean))].join(" / ").slice(0, 1500);
      // 相簿第一則有網址時，後面照片的事件也在這個網址的來源下，但 original_url 是空的；取有網址的事件。
      const sourceUrl = events.find((e) => e.original_url)?.original_url ?? "";
      const schema = await host.notion.classificationSchema();
      if (schema.missing.length) {
        log("ERROR", "classify_fields_missing", { count: schema.missing.length });
        return finish("blocked", "notion_fields_missing");
      }
      step = "notion_page";
      const current = await host.notion.pageFields(source.notion_page_id);
      // 收件匣頁面已經不在（使用者自己處理掉）：寫不回去，不讀網頁也不呼叫模型。
      if (current.gone) return finish("skipped", "inbox_page_gone");
      if (!source.classify_force && !current.model && (current.category || current.adoption)) {
        return finish("skipped", "human_classified");
      }
      // 使用者在 Notion 寫的人工補充也交給模型（原樣，保留網址）。
      const supplement = String(current.supplement ?? "").trim().slice(0, 1500);
      if (supplement) notes = [notes, `人工補充：${supplement}`].filter(Boolean).join(" / ");
      let result: ClassifyResult;
      let scope: string;
      let model = this.classifier().name;
      let meta: LinkMeta | null = null;
      let problem: FetchProblem | null = null;
      // 讀附件內容：影片轉逐字稿、圖片與沒有旁白的影片看圖；讀到的內容先寫進頁面，再交給模型分類。
      step = "read";
      const { items, skipped } = host.reader ? await reading.understand(source.key, attempt)
        : { items: [] as ReadingItem[], skipped: 0 };
      if (!source.media) {
        step = "meta";
        // 網域的處理方式（#115）：黑名單 30 天內不直接讀，改向 Exa 拿內容（下面）；有專門處理器的網域改用處理器。
        const site = domainHost(sourceUrl);
        const rule = site ? host.domains.rule(site, now) : { kind: "fetch" as const };
        if (site && rule.kind === "blocked") {
          problem = { kind: "refused", status: rule.status, host: site, listed: true };
        } else {
          meta = rule.kind === "handler" ? await rule.handler(sourceUrl) : await host.fetchMeta(sourceUrl);
          const where = domainHost(meta?.finalUrl || sourceUrl);
          const landed = where && where !== site ? host.domains.rule(where, now) : null;
          if (meta?.problem && where && landed?.kind === "blocked") {
            // 短網址轉到黑名單裡的網域：當成黑名單處理，不再計一次拒絕、不續期（#136）。
            problem = { kind: "refused", status: landed.status, host: where, listed: true };
          } else {
            // 只有真的讀到內容才算讀成功（清掉拒絕次數）；沒讀到又沒有失敗原因（不是 HTML、轉到登入頁、只剩網址文字）不算。
            // 平台官方端點拒絕單則內容（item）不影響網域（#136）。
            if (meta && where && !meta.problem?.item) {
              if (meta.problem) host.domains.record(where, meta.problem.kind, meta.problem.status, now);
              else if (meta.kind && meta.kind !== "url_text") host.domains.record(where, null, null, now);
            }
            if (meta?.problem && where) problem = { ...meta.problem, host: where };
          }
        }
        // 網站擋掉讀取（明確拒絕或黑名單，#140），或暫時性錯誤（5xx、429、逾時）重試都用完：改向 Exa 拿內容（Exa 有自己的快取）。
        // 讀到就照常分類；沒設定、暫停中或失敗時照原本轉人工。還有重試次數時先重試，不問 Exa。
        const exhausted = problem?.kind === "transient" && source.fetch_retries >= SITE_RETRY_DELAYS.length;
        if ((problem?.kind === "refused" || exhausted) && !problem?.item && host.exa && !host.services.paused("exa", now)) {
          step = "exa";
          const exa = await host.exa(sourceUrl);
          host.meter.add("exa_pages", 1);
          if (exa.ok) {
            meta = exa.meta;
            problem = null;
            host.services.record("exa", 0);
            log("INFO", "classify_read_via_exa", {});
          } else {
            host.services.record("exa", exa.status, { pause: true });
          }
        }
        // 讀得到但不完整的平台向 Exa 補讀（2026-12-07 使用者同意）：YouTube 的字幕、Threads 的全文。
        // 補讀失敗只是少了這段，照原本讀到的內容分類；key 失效或額度用完時跟上面一樣暫停。
        // 看過影片（Gemini）的來源不再向 Exa 補讀字幕：上次就沒有字幕才去看影片。
        const watched = host.video.state(source.key);
        const extra = host.exa && !problem && !host.services.paused("exa", now) ? exaExtraTarget(sourceUrl, meta) : null;
        if (extra && meta && host.exa && !(extra.kind === "youtube" && watched.state)) {
          step = "exa_extra";
          const exa = await host.exa(extra.url);
          host.meter.add("exa_pages", 1);
          if (exa.ok) {
            meta = withExaText(meta, exa.meta, extra.kind);
            host.services.record("exa", 0);
            log("INFO", "classify_extra_via_exa", { kind: extra.kind, added: Boolean(meta.transcript || meta.fullText) });
          } else {
            host.services.record("exa", exa.status, { pause: true });
          }
        }
        // YouTube 影片還是沒有字幕（Exa 只拿到說明欄或沒設定）：請 Gemini 看影片整理重點（ADR 0009 Q53，2026-12-12 使用者同意）。
        // 看影片要 1 分鐘以上，排進獨立的佇列（src/inbox/video.ts），看完才回來分類；這次不算一次分類嘗試。
        // 看完但沒拿到重點（影片不能讀、重試用完、key 失效）時照原本讀到的說明與章節分類。
        const video = !problem && meta && !meta.transcript
          && (watched.state === "done" || (host.gemini && !host.services.paused("gemini", now)))
          ? exaExtraTarget(sourceUrl, meta) : null;
        if (video?.kind === "youtube" && meta) {
          if (watched.state !== "done") {
            step = "video_wait";
            host.video.queue(source.key, video.url, now);
            host.sql.exec("UPDATE sources SET classify_attempts = ? WHERE key = ?", attempt - 1, source.key);
            return finish("pending", VIDEO_WAIT_REASON, now);
          }
          if (watched.notes) meta = { ...meta, videoNotes: watched.notes };
        }
        // YouTube Data API 失敗（已改用 oEmbed）：記下狀態給失效通知；成功讀到就解除（#140）。
        if (meta?.youtubeStatus !== undefined) host.services.record("youtube", meta.youtubeStatus);
        else if (meta?.kind === "youtube") host.services.record("youtube", 0);
        // 暫時性錯誤（429、5xx、逾時）：先不分類，退避重試；重試用完才轉人工（#115）。這次不算一次分類嘗試。
        if (problem?.kind === "transient" && source.fetch_retries < SITE_RETRY_DELAYS.length) {
          host.sql.exec("UPDATE sources SET fetch_retries = ?, fetch_problem = ?, classify_attempts = ? WHERE key = ?",
            source.fetch_retries + 1, JSON.stringify(problem), attempt - 1, source.key);
          log("INFO", "classify_site_wait", { retry: source.fetch_retries + 1, status: problem.status });
          return finish("pending", SITE_WAIT_REASON, now + SITE_RETRY_DELAYS[source.fetch_retries]);
        }
        // X 貼文與 IG Reels 的影片：下載後跟轉傳的影片一樣轉逐字稿，結果存在網址那個事件上。
        if (meta?.video && host.reader) {
          step = "read_link";
          const link = await reading.understandLink(source.key, meta.video, attempt);
          if (link) items.push(link);
        }
      }
      // 貼文看起來沒講完、又接不到後續（#336，2026-12-27 使用者決定）：和 X 長文只讀到開頭走同一套流程；已經補了內容就不算。
      if (meta && !supplement && looksUnfinished(meta)) meta = { ...meta, incomplete: UNFINISHED_POST };
      step = "notion_reading";
      await reading.writeReadings(source.notion_page_id, items);
      await reading.writeLinkReading(source.notion_page_id, source.key, meta);
      const read = readingParts(items);
      const unread = unreadNote(items, skipped);
      if (problem && !notes && !read) {
        // 網頁讀不到，也沒有備註、人工補充與附件內容：模型只看得到網址，不呼叫，直接轉人工（#115）。
        const reason = problemText(problem);
        scope = `網址（${reason}）`;
        result = { category: UNKNOWN_CATEGORY, adoption: "不適用", tags: [], confidence: 0,
          summary: `${reason}，沒有讀到內容。請在「人工補充」寫標題或重點。` };
        model = UNREAD_SITE_MODEL;
      } else if (source.media && !notes && !read) {
        // 只有附件、沒有說明文字，也沒讀到內容（沒開讀取，或讀取失敗）：模型沒東西可看，不呼叫。
        const album = host.sql.exec("SELECT 1 FROM albums WHERE source_key = ? LIMIT 1", source.key).toArray().length > 0;
        scope = mediaOnlyScope(events.find((e) => e.attachment_kind)?.attachment_kind, album);
        if (unread) scope += `（${unread}）`;
        result = { category: UNKNOWN_CATEGORY, adoption: "不適用", summary: `${scope}。`, tags: [], confidence: 0 };
        model = MEDIA_ONLY_MODEL;
      } else {
        step = "model";
        ({ result, model } = await this.runClassifier({ url: source.media ? NO_URL : sourceUrl, notes, meta, schema, items }));
        const shared = notes !== (supplement ? `人工補充：${supplement}` : "");
        if (source.media) {
          scope = read ? [shared ? "分享備註" : null, supplement ? "人工補充" : null, read].filter(Boolean).join("＋")
            : [shared ? "分享備註" : null, supplement ? "人工補充" : null].filter(Boolean).join("＋") + "（附件尚未讀圖）";
        } else {
          scope = readingScope({ note: shared ? notes : null, meta }).replace(/^網址(＋分享備註)?/u, (m) => (supplement ? `${m}＋人工補充` : m)) +
            (read ? `＋${read}` : "");
        }
        if (unread) scope += `（${unread}）`;
      }
      // X 長文或文章只讀到開頭、貼文看起來沒講完（#336），還沒有人工補充（2026-12-06 使用者決定）：自動整理照建卡片、收件匣頁面保留並標「待人工補充」；
      // 自動整理關閉時不建卡片，分類這一步就標「待人工補充」，回覆提醒貼上原文。
      const incomplete = meta?.incomplete && !supplement ? meta.incomplete : null;
      step = "notion_write";
      await this.writeResult(source.notion_page_id, { result, scope, model, now, meta, url: sourceUrl,
        status: incomplete && !host.cardWriter ? STATUS_NEEDS_INFO : null });
      host.sql.exec("UPDATE sources SET fetch_retries = 0, fetch_problem = ? WHERE key = ?",
        problem ? JSON.stringify(problem) : null, source.key);
      finish("done");
      // 模型建議新增的分類（#133 第 5 步）：寫進 Notion 之後才記，累積到門檻時通知。
      if (result.suggest) {
        host.taxonomySuggest.record("category", result.suggest, { page: source.notion_page_id, sourceKey: source.key,
          title: meta?.title || result.summary.slice(0, 60) || sourceUrl, from: result.category });
      }
      host.organize.noteIncomplete(source.key, incomplete !== null);
      // 自動整理（ADR 0005，開關打開才排）：記下分類當下的素材，下一次 alarm 寫成卡片，不必重新抓網頁。
      host.organize.enqueue(source.key, {
        key: source.key,
        url: source.media ? null : (meta?.finalUrl || sourceUrl || null),
        ...(meta?.skipped ? { unread: true } : {}),
        note: [...new Set(events.map((e) => noteText(e.raw_text)).filter(Boolean))].join(" / "),
        category: result.category, adoption: result.adoption, summary: result.summary, tags: result.tags,
        confidence: result.confidence, ...(result.uncertain ? { uncertain: true } : {}),
        content: [...metaLines(meta), ...(supplement ? [`人工補充：${supplement}`] : [])].join("\n"),
        transcripts: transcriptsOf(items),
        linkStatus: problem?.kind === "gone" ? "失效"
          : !source.media && !(meta?.title || meta?.description || meta?.body) ? "未讀到" : "正常",
        ...(incomplete ? { incomplete } : {}),
      });
      log("INFO", "classified", { attempt });
    } catch (error) {
      const { state, reason, nextAt, uncounted } = this.classifyFailure(error, { attempt, step, now, event: "classify" });
      finish(state, reason, nextAt);
      if (uncounted) host.sql.exec("UPDATE sources SET classify_attempts = ? WHERE key = ?", attempt - 1, source.key);
    }
  }

  /** 既有標籤的快照（splitTags）：上次 Claude 呼叫在 TAG_SNAPSHOT_SECONDS 內才回傳，快取可能已過期時回 null。 */
  private tagSnapshot(now: number): string[] | null {
    try {
      const saved = JSON.parse(this.host.store.metaText(TAG_SNAPSHOT_KEY) || "null") as { at?: unknown; tags?: unknown } | null;
      if (typeof saved?.at !== "number" || now - saved.at >= TAG_SNAPSHOT_SECONDS) return null;
      return Array.isArray(saved.tags) && saved.tags.every((t) => typeof t === "string") ? saved.tags : null;
    } catch {
      return null; // 讀不懂就當沒有快照：這次換成最新清單，下次照常記錄
    }
  }

  /**
   * 呼叫分類模型並記下花費與金鑰狀態（分類與補讀共用）。回傳模型結果，以及寫進「分類模型」的名稱：
   * 實際回答的模型（前面的模型失敗時是後面的），加上讀逐字稿與看圖用的模型。
   */
  async runClassifier({ url, notes, meta, schema, items }: ClassifyInput): Promise<{ result: ClassifyResult; model: string }> {
    const { host } = this;
    const classifier = this.classifier();
    const now = host.clock();
    const { cached } = splitTags(schema.tags, this.tagSnapshot(now));
    const taxonomy = host.taxonomy.current();
    const { raw, costUsd, openaiUsd, name, cache, failedCaches } = await classifier.classify(
      buildPrompt({ url, notes, meta, tags: schema.tags, cachedTags: cached, media: promptLines(items), taxonomy,
        pending: host.taxonomySuggest.pending("category") }),
      host.governor.classifyOptions());
    // Claude 有收到請求（有快取用量）才算寫入或刷新了快取；只有 Workers AI 回答時不更新快照的時間。
    if (cache || failedCaches?.length) host.store.setMeta(TAG_SNAPSHOT_KEY, JSON.stringify({ at: now, tags: cached }));
    host.governor.addSpend(costUsd, "classify", openaiUsd);
    for (const failed of failedCaches ?? []) host.governor.addCache(failed);
    host.governor.addCache(cache);
    host.governor.recordModelAuth();
    const model = [name ?? classifier.name, items.some((i) => i.transcript) ? host.reader?.transcribeName : null,
      items.some((i) => i.visual) ? host.reader?.visionName : null].filter(Boolean).join("＋");
    // 有沒有讀到內容（分享備註、人工補充、網頁或貼文、逐字稿與畫面）：決定低信心是「資料不足」還是「不確定歸類」（#107）。
    const hasContent = Boolean(notes.trim() || meta?.title || meta?.description || meta?.body || readingParts(items));
    return { result: parseResult(raw, schema.tags, { hasContent, taxonomy }), model };
  }

  /** 把分類結果寫回 Notion 頁面；網址轉址到別處時一併寫「實際網址」。status：同時改 Status（沒給時不動）。 */
  writeResult(pageId: string, { result, scope, model, now, meta, url, status = null }:
    { result: ClassifyResult; scope: string; model: string; now: number; meta: LinkMeta | null; url: string;
      status?: string | null }): Promise<unknown> {
    return this.host.notion.writeClassification(pageId, { result, scope, model,
      at: new Date(now * 1000).toISOString(),
      finalUrl: meta?.finalUrl && meta.finalUrl !== url ? meta.finalUrl : null, ...(status ? { status } : {}) });
  }

  /**
   * 分類或補讀失敗（event 是 classify 或 backfill）：記下已計費的花費（例如拒答）與金鑰狀態，限流時暫停 Notion，
   * 回傳要寫回的狀態。所有錯誤都退避重試、用完 CLASSIFY_MAX_ATTEMPTS 次才轉 blocked，不讓整個 alarm 中止、
   * 下次又選到同一筆（#43）。原因的判斷是 core/failure.ts 的 failureKind（#50）；程式錯誤另記 ERROR log。
   */
  classifyFailure(error: unknown, { attempt, step, now, event }: FailureContext): FailureOutcome {
    const { host } = this;
    // 抽畫面熔斷：要讀的影片或 GIF 等額度重置（下個月 1 日）再讀再分類，不算失敗（#58，2026-12-02 使用者決定）。
    if (error instanceof ApiError && error.code === MEDIA_PAUSED) {
      log("INFO", `${event}_media_wait`, { attempt });
      return { state: "pending", reason: MEDIA_WAIT_REASON, nextAt: resetAt("month", now), uncounted: true };
    }
    const status = error instanceof ApiError ? error.status : 0;
    const kind = failureKind(error);
    if (kind === "internal") log("ERROR", `${event}_internal_error`, { attempt, state: step });
    const { costUsd, openaiUsd } = chargedCost(error);
    if (costUsd) host.governor.addSpend(costUsd, "classify", openaiUsd);
    for (const cache of chargedCaches(error)) host.governor.addCache(cache);
    host.governor.recordModelAuth();
    if (status === 429 || status === 529) {
      const retryAfter = error instanceof ApiError ? error.retryAfter : null;
      host.store.setMeta("notion_pause", now + (retryAfter ?? retryDelay(attempt)));
    }
    const blocked = attempt >= CLASSIFY_MAX_ATTEMPTS;
    log("WARN", `${event}_failed`, { status, attempt, state: step, kind });
    return { state: blocked ? "blocked" : "pending", reason: `${step}:${kind}`,
      nextAt: blocked ? 0 : now + Math.max(60, retryDelay(attempt + 4)) };
  }

  /** 下一個等待分類的來源何時到期（呼叫端已確認分類可以進行）。 */
  wakeAt(_now: number): number[] {
    const { host } = this;
    const classify = host.sql.exec<AtRow>(`SELECT min(classify_next_at) AS at FROM sources
        WHERE classify_state = 'pending' AND notion_page_id IS NOT NULL AND ${NOT_WAITING_VIDEO}`).one().at;
    return classify === null ? [] : [Math.max(classify, host.store.pausedUntil("notion_pause"))];
  }
}
