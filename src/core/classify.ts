// 階段 (b) 自動分類的純函式：提示詞、模型輸出驗證。分類清單來自分類樹（core/taxonomy.ts，#133 第 2 步），
// 呼叫端傳入 InboxDO 存的分類樹；沒傳時用預設值（本機工具與 /__dev 試分類）。分類規則見 docs/TAXONOMY.md。
// 「建議」欄的選項名稱必須與 Notion 收件匣的選項完全一致。

import type { ProblemKind } from "./fetch-problem.ts";

/**
 * 給模型讀的正文、全文與補讀字幕的上限（字）：網頁正文、X 長文與文章、Exa 補讀共用。
 * 2026-12-13 使用者決定從 3,000 調成 12,000：收件匣 20 則 X 長文與文章中位數 1,249 字、最長 8,167 字，3,000 字截掉 5 則。
 */
export const MAX_READ_TEXT = 12_000;

/** 讀到的文字是不是被截在上限（clean 會在截斷處加「…」，Exa 直接切）。 */
const clipped = (text: string | undefined): boolean => (text ?? "").length >= MAX_READ_TEXT - 1;
import { DEFAULT_TAXONOMY, type Taxonomy, classifyCategories } from "./taxonomy.ts";
import { paragraphs, rich } from "./notion-text.ts";
import type { NotionBlock } from "./notion-text.ts";
import { formatDuration } from "./understand.ts";

export { CATEGORIES, UNKNOWN_CATEGORY } from "./taxonomy.ts";
import { UNKNOWN_CATEGORY } from "./taxonomy.ts";
import { SUGGEST_SCHEMA, type Suggestion, parseSuggestion, pendingLine, suggestRule } from "./suggest.ts";

/** 網址讀到的內容（metadata.ts 的 fetchMeta 結果的一部分）。 */
export interface LinkMeta {
  kind?: string | null;
  title?: string;
  description?: string;
  author?: string;
  body?: string;
  /** 正文裡的外部連結（#200）：給整理卡片的模型挑「文中提到的資源」；只有一般網頁有。 */
  links?: string[];
  quoted?: string;
  chapters?: string[];
  comments?: string[];
  /** YouTube 頻道主自己的留言（#336）；沒有時沒有這個欄位。 */
  authorComments?: string[];
  seconds?: number | null;
  skipped?: string | null;
  finalUrl?: string | null;
  /** 讀網頁失敗的種類與狀態碼（#115）；讀成功、或讀到了但沒有內容時沒有這個欄位。 */
  problem?: { kind: ProblemKind; status: number | null; challenge?: true; item?: true };
  /**
   * 讀到的不是全文時的原因：卡片照建、收件匣頁面保留並標「待人工補充」。X 長文與文章只讀到開頭（2026-12-06 使用者決定），
   * 或各平台的貼文看起來沒講完（UNFINISHED_POST，#336，2026-12-27 使用者決定；分類時才判斷）。
   */
  incomplete?: string;
  /** 同一位作者接在這則前後的貼文（#336，X、Bluesky 與 Threads）；沒有後續或讀不到時沒有這個欄位。 */
  thread?: PostThread;
  /** YouTube 影片向 Exa 補讀到的字幕（2026-12-07 使用者同意，查證文件 G13）；沒有字幕或沒補讀時沒有這個欄位。 */
  transcript?: string;
  /** Threads 貼文內容是向 Exa 補讀到的全文，不是 og 標籤的開頭（2026-12-07）。 */
  fullText?: true;
  /**
   * YouTube 影片沒有字幕時，Gemini 看影片整理的帶時間點重點與關鍵原話（ADR 0009 Q53，2026-12-12 使用者同意，查證文件 G14）。
   * 是模型整理的筆記，不是逐字稿：可能有同音錯字。沒有呼叫或失敗時沒有這個欄位。
   */
  videoNotes?: string;
}

/** 同一串的其他貼文，依發文順序；omitted：超過上限沒有附上的則數。 */
export interface PostThread { before: string[]; after: string[]; omitted: number }

/** 驗證後的分類結果。 */
export interface ClassifyResult {
  category: string;
  adoption: string;
  summary: string;
  tags: string[];
  confidence: number;
  /** 讀到內容、但信心在 LOW_CONFIDENCE～MIN_CONFIDENCE 之間：保留分類，卡片標「分類待確認」（#107）。 */
  uncertain?: boolean;
  /** 模型建議新增的分類（#133 第 5 步）：清單裡沒有合適的才有。 */
  suggest?: Suggestion;
}

/** 模型原始輸出（每個欄位都還沒驗證）。 */
interface ModelOutput {
  category?: unknown;
  adoption?: unknown;
  summary?: unknown;
  tags?: unknown;
  confidence?: unknown;
  suggest?: unknown;
}

// 讀到的 description 是貼文本身（不是網頁簡介）的來源。
const POST_KINDS = new Set(["oembed", "x_post", "threads", "instagram", "bluesky"]);

export const MIN_CONFIDENCE = 0.6;
/**
 * 低於這個信心才算「資料不足」（提示詞要求沒內容時信心不超過 0.3）。讀到內容、信心在這個值到 MIN_CONFIDENCE 之間的，
 * 是「不確定歸哪一類」：保留分類、照常整理，卡片標「分類待確認」（#107，2026-12-02 使用者決定）。
 */
export const LOW_CONFIDENCE = 0.3;
export const MAX_TAGS = 5;
export const MAX_NEW_TAGS = 1;
// 摘要上限（2026-11-30 使用者決定由 80 放寬：80 字常截在句子中間，列表上也看不出重點）。
const MAX_SUMMARY = 300;
const MAX_TAG_LENGTH = 30;

export const ADOPTIONS: Array<[name: string, hint: string]> = [
  ["現在採用", "值得立刻用在目前的工作流"],
  ["試用", "值得實際試用"],
  ["觀察", "先記下，暫不採用"],
  ["不建議", "評估後不採用"],
  ["不適用", "不是工具或做法（例如新聞、生活內容），或資料不足無法判斷"],
];

// 太籠統的標籤：收件匣幾乎全是 AI 與開發相關內容，這些詞放在每一頁都成立，無法用來找資料。
// 比對時忽略大小寫、空白、連字號與底線。
function normalizeTag(tag: unknown): string {
  return String(tag).toLowerCase().replace(/[\s\-_]/gu, "");
}

const GENERIC_TAGS = new Set([
  "ai", "人工智慧", "人工智能", "ai工具", "生成式ai", "genai", "llm", "大型語言模型",
  "工具", "tool", "tools", "科技", "技術", "tech", "technology", "開源", "opensource",
  "軟體", "software", "程式", "程式設計", "programming", "開發", "development", "新聞", "資訊", "網路", "其他",
].map(normalizeTag));

/** 是否為太籠統、不該當標籤的詞（例如「AI」「工具」「開源」）。 */
export function isGenericTag(tag: unknown): boolean {
  return GENERIC_TAGS.has(normalizeTag(tag));
}

const ADOPTION_NAMES = new Set(ADOPTIONS.map(([name]) => name));

/** 模型要回傳的 JSON 結構（Workers AI 的 json_schema 模式也用這份）；分類只能從分類樹選。 */
export const resultSchema = (taxonomy: Taxonomy = DEFAULT_TAXONOMY) => ({
  type: "object",
  properties: {
    category: { type: "string", enum: classifyCategories(taxonomy).map(([name]) => name) },
    adoption: { type: "string", enum: ADOPTIONS.map(([name]) => name) },
    summary: { type: "string" },
    tags: { type: "array", items: { type: "string" } },
    confidence: { type: "number" },
    suggest: SUGGEST_SCHEMA,
  },
  required: ["category", "adoption", "summary", "tags", "confidence", "suggest"],
});

/** 預設分類樹的 schema（還沒傳分類樹的呼叫端用）。 */
export const RESULT_SCHEMA = resultSchema();

/** 分享原文去掉網址後剩下的備註；沒有備註時是空字串。 */
export function noteText(raw: unknown): string {
  return String(raw ?? "").replace(/https?:\/\/\S+/giu, " ").replace(/\s+/gu, " ").trim();
}

/** 寫進「閱讀範圍」的說明：模型實際讀到哪些東西。 */
export function readingScope({ note, meta }: { note?: string | null; meta?: LinkMeta | null }): string {
  const parts: string[] = ["網址"];
  if (note) parts.push("分享備註");
  if (meta?.kind === "youtube") {
    const read = ["標題", meta.description ? "說明" : null, meta.chapters?.length ? "章節" : null,
      meta.authorComments?.length ? "作者留言" : null, meta.comments?.length ? "熱門留言" : null, meta.transcript ? "字幕" : null,
      meta.videoNotes ? "Gemini 看影片整理的重點" : null].filter(Boolean);
    parts.push(`YouTube ${read.length > 1 ? `${read.slice(0, -1).join("、")}與${read.at(-1)}` : read[0]}`);
  } else if (meta?.title || meta?.description || meta?.body) {
    // X 的 oEmbed 沒有標題，讀到的是貼文本身（description）。
    const oembed = !meta.title && meta.description ? "oEmbed 貼文內容與作者" : "oEmbed 標題與作者";
    const html = meta.body ? (meta.title || meta.description ? "網頁標題、簡介與正文" : "網頁正文") : "網頁標題與簡介";
    const scopes: Record<string, string> = { oembed, url_text: "網址內的貼文文字", x_post: meta.incomplete ? `X 貼文與作者（${meta.incomplete}）` : meta.body ? "X 文章全文與作者" : "X 貼文全文與作者",
      threads: meta.fullText ? "Threads 貼文全文與作者" : "Threads 貼文開頭與作者", instagram: "IG 貼文說明與作者", bluesky: "Bluesky 貼文全文與作者",
      facebook: "Facebook 影片標題、說明與發佈者" };
    parts.push(scopes[meta.kind ?? ""] ?? html);
    if (meta.incomplete && meta.kind !== "x_post") parts[parts.length - 1] += `（${meta.incomplete}）`;
    if (meta.thread) {
      const { before, after, omitted } = meta.thread;
      parts.push(`同一串的其他 ${before.length + after.length} 則${omitted ? `（太長，另有 ${omitted} 則沒讀）` : ""}`);
    }
    // YouTube Data API 失敗改用 oEmbed 時，字幕另外列出。
    if (meta.transcript) parts.push("YouTube 字幕");
    if (meta.videoNotes) parts.push("Gemini 看影片整理的重點");
  }
  let scope = parts.join("＋");
  if (meta && (clipped(meta.body) || clipped(meta.description) || clipped(meta.transcript))) {
    scope += `（正文超過 ${MAX_READ_TEXT.toLocaleString("en-US")} 字，只讀前段）`;
  }
  if (meta?.skipped) scope += `（${meta.skipped}）`;
  return scope;
}

/** 給模型看的網址：去掉查詢字串（多半是追蹤參數），把 %E7… 解碼成文字。 */
function readableUrl(url: string): string {
  const bare = url.split(/[?#]/u)[0];
  try {
    return decodeURI(bare);
  } catch {
    return bare;
  }
}

/**
 * 既有標籤分成「快照」與「之後新增」（2026-12-06 使用者同意）：分類每次最多新增 1 個標籤，清單一變，
 * 標成快取的整段就要重新寫入（1 小時快取寫入是輸入單價的 2 倍）。快取還有效時沿用上次的清單（cached），
 * 之後新增的（added，照 Notion 的順序）放在快取點之後。快照裡有標籤已經不在 Notion（刪除或改名）時不沿用。
 */
export function splitTags(current: readonly string[], snapshot: readonly string[] | null): { cached: string[]; added: string[] } {
  const now = new Set(current);
  if (!snapshot || !snapshot.every((tag) => now.has(tag))) return { cached: [...current], added: [] };
  const kept = new Set(snapshot);
  return { cached: [...snapshot], added: current.filter((tag) => !kept.has(tag)) };
}

/**
 * @param input.media 附件讀到的內容（core/understand.ts 的 promptLines）
 * @param input.cachedTags 既有標籤的快照（splitTags 的 cached）；沒給時就是 tags。
 * @param input.taxonomy 分類樹（InboxDO 存的）；回傳的 schema 只允許其中的分類。
 */
export function buildPrompt({ url, notes, meta, tags, cachedTags, media = [], taxonomy = DEFAULT_TAXONOMY, pending = [] }: {
  url: string;
  notes: string;
  meta: LinkMeta | null;
  tags: string[];
  cachedTags?: readonly string[];
  media?: string[];
  taxonomy?: Taxonomy;
  /** 正在累積的建議分類名稱（#133 第 5 步 Q39：合適時請模型照抄）。 */
  pending?: readonly string[];
}): { system: string; user: string; userParts: { shared: string; added?: string; page: string }; schema: Record<string, unknown> } {
  const system = [
    "你幫使用者整理「第二大腦」收件匣。每筆素材是使用者從網路轉傳的公開內容。",
    "使用者的開發環境：Windows＋Docker Sandbox，主要用 Claude Code 與 Codex 做 AI 輔助開發。",
    "",
    "分類（只能選一個，名稱照抄）：",
    ...classifyCategories(taxonomy).map(([name, hint]) => `- ${name}：${hint}`),
    "",
    "採用建議（以使用者的開發環境判斷，名稱照抄）：",
    ...ADOPTIONS.map(([name, hint]) => `- ${name}：${hint}`),
    "",
    "規則：",
    "- 只依下面提供的資料判斷，不要猜。只有網址、沒有標題、內容、備註、逐字稿或圖片描述時，分類選「待補資料」、信心不超過 0.3。",
    "- summary：繁體中文 2～4 句、300 字以內，說明這是什麼、對使用者有什麼用；只有網址時寫明「只有網址，無法判斷內容」。",
    "  有提供標題、內容、備註、逐字稿或圖片描述時，摘要依內容寫，不要寫「只有網址」；內容太少、看不出用途時，照實寫出內容提到什麼。",
    "- 逐字稿是語音自動轉寫，可能有同音錯字；圖片描述由看圖模型產生。以它們的主題為準，不要照抄錯字。",
    `- tags：最多 ${MAX_TAGS} 個，繁體中文；技術名詞與產品名保留原文（例如 MCP、Claude Code）。`,
    "  標籤必須直接描述這筆素材的主題；既有標籤只有真的相關才沿用，不相關的一個都不要放。",
    "  不要用籠統的詞（例如 AI、LLM、工具、開源、科技），這些詞每一筆都成立；改用具體的產品名、技術或用途，",
    "  例如「Claude Code」「PDF 轉 Markdown」「RAG」。最具體、最能代表這筆素材的標籤放第一個。",
    `  沒有合適的既有標籤時才新增，最多新增 ${MAX_NEW_TAGS} 個；資料不足時 tags 留空。`,
    "- 所有文字用繁體中文（台灣用語），不要用簡體字。",
    "- confidence：0～1，代表你對分類的把握。",
    suggestRule("category"),
    "- 只輸出 JSON：{\"category\":…, \"adoption\":…, \"summary\":…, \"tags\":[…], \"confidence\":…, \"suggest\":{…}}",
  ].join("\n");
  const lines = [`網址：${url}`];
  if (meta?.finalUrl && meta.finalUrl !== url) lines.push(`實際網址：${readableUrl(meta.finalUrl)}`);
  if (notes) lines.push(`使用者備註：${notes}`);
  lines.push(...metaLines(meta), ...media);
  const waiting = pendingLine("category", pending);
  if (waiting) lines.push(waiting);
  const usableOf = (list: readonly string[]): string[] => list.filter((tag) => !isGenericTag(tag));
  const label = (list: string[]): string => (list.length ? list.join("、") : "（還沒有）");
  const { cached, added } = splitTags(tags, cachedTags ?? null);
  const shared = `既有標籤：${label(usableOf(cached))}`;
  const more = usableOf(added);
  // user：完整文字（Workers AI 用，順序不變）。userParts：Claude 用的分段，既有標籤的快照放在前面標成快取，
  // 快照之後新增的標籤接在後面（不快取）；這筆素材的內容每次不同，放最後（階段 e 第 3 步，ADR 0005）。
  return { system, user: [...lines, `既有標籤：${label(usableOf(tags))}`].join("\n"),
    userParts: { shared, ...(more.length ? { added: `既有標籤（續）：${more.join("、")}` } : {}), page: lines.join("\n") },
    schema: resultSchema(taxonomy) };
}

/** 網址讀到的內容，一行一項；給分類模型，也寫進收件匣頁面。 */
export function metaLines(meta: LinkMeta | null | undefined): string[] {
  if (!meta) return [];
  const lines: string[] = [];
  if (meta.title) lines.push(`${meta.kind === "url_text" ? "貼文開頭（取自網址，可能不完整）" : "標題"}：${meta.title}`);
  if (meta.author) lines.push(`作者：${meta.author}`);
  if (meta.seconds) lines.push(`影片長度：${formatDuration(meta.seconds)}`);
  if (meta.description) {
    const label = meta.kind && POST_KINDS.has(meta.kind) ? "貼文內容" : meta.kind === "youtube" || meta.kind === "facebook" ? "影片說明" : "簡介";
    lines.push(`${label}：${meta.description}`);
  }
  if (meta.incomplete) lines.push(`原文不完整：${meta.incomplete}`);
  if (meta.thread) {
    const { before, after, omitted } = meta.thread;
    lines.push([`同一串的其他貼文（同作者${meta.kind === "x_post" ? "，經 fxtwitter 取得" : ""}；上面的貼文內容是第 ${before.length + 1} 則${omitted ? `，另有 ${omitted} 則太長沒有附上` : ""}）：`,
      ...before.map((text, i) => `第 ${i + 1} 則：${text}`), ...after.map((text, i) => `第 ${before.length + 2 + i} 則：${text}`)].join("\n"));
  }
  if (meta.quoted) lines.push(`引用的貼文：${meta.quoted}`);
  if (meta.chapters?.length) lines.push(`章節：${meta.chapters.join("；")}`);
  if (meta.authorComments?.length) lines.push(`作者自己的留言：${meta.authorComments.map((c) => `「${c}」`).join("、")}`);
  if (meta.comments?.length) lines.push(`熱門留言：${meta.comments.map((c) => `「${c}」`).join("、")}`);
  if (meta.body) lines.push(`${meta.kind === "x_post" ? "X 文章正文（節錄，經 fxtwitter 取得）" : "網頁正文（節錄，自動擷取）"}：${meta.body}`);
  if (meta.transcript) lines.push(`影片字幕（節錄，經 Exa 取得）：${meta.transcript}`);
  if (meta.videoNotes) lines.push(`${VIDEO_NOTES_LABEL}：\n${meta.videoNotes}`);
  if (meta.links?.length) lines.push(`${LINKS_LABEL}：\n${meta.links.map((l) => `- ${l}`).join("\n")}`);
  return lines;
}

/** 文中連結在模型提示與收件匣頁面上的標題（#200）。 */
export const LINKS_LABEL = "文中連結（原文裡的超連結）";

/** Gemini 看影片整理的重點在模型提示與收件匣頁面上的標題（卡片寫法 card-rules.ts 也用這個字串辨認）。 */
export const VIDEO_NOTES_LABEL = "影片重點（Gemini 看影片整理，不是逐字稿，可能有同音錯字；「」內是影片原話）";

/** 網址讀到的內容在收件匣頁面上的收合區塊標記；用來避免重寫。 */
export const linkReadingMarker = (key: string): string => `inbox-reading:link:${key}`;

/**
 * 網址讀到的內容（標題、簡介、貼文、正文節錄等）寫成收件匣頁面的收合區塊（2026-11-30）：
 * 原本只交給分類模型，頁面上只剩一句被截斷的摘要，整理卡片時讀不到內容。沒讀到內容時回 null。
 */
export function linkReadingBlock(meta: LinkMeta | null | undefined, key: string): NotionBlock | null {
  if (!meta || !(meta.title || meta.description || meta.body || meta.quoted || meta.chapters?.length || meta.comments?.length
    || meta.transcript || meta.videoNotes)) {
    return null;
  }
  const text = ["網址讀到的內容（自動擷取）：", ...metaLines(meta)].join("\n");
  return { object: "block", type: "toggle", toggle: { rich_text: rich(linkReadingMarker(key)), children: paragraphs(text) } };
}

/** 從模型回應取出 JSON：可能已經是物件，也可能是包在 ``` 裡的字串。 */
function extractJson(raw: unknown): ModelOutput {
  if (raw && typeof raw === "object") return raw as ModelOutput;
  const text = String(raw ?? "");
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("model_output_not_json");
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    throw new Error("model_output_not_json");
  }
}

const cleanTag = (tag: unknown): string => String(tag).replace(/[,，]/gu, " ").replace(/\s+/gu, " ").trim().slice(0, MAX_TAG_LENGTH);

/**
 * 驗證並整理模型輸出。分類或建議不在清單裡就丟錯（重試）；信心低於門檻改成「待補資料」；
 * 標籤去掉籠統詞、去重、限制數量，新標籤最多一個。
 */
export function parseResult(raw: unknown, existingTags: Iterable<string>,
  { hasContent = false, taxonomy = DEFAULT_TAXONOMY }: { hasContent?: boolean; taxonomy?: Taxonomy } = {}): ClassifyResult {
  const data = extractJson(raw);
  const category = data?.category;
  const adoption = data?.adoption;
  const categories = new Set(classifyCategories(taxonomy).map(([name]) => name));
  if (typeof category !== "string" || !categories.has(category)) throw new Error("model_output_bad_category");
  if (typeof adoption !== "string" || !ADOPTION_NAMES.has(adoption)) throw new Error("model_output_bad_adoption");
  const confidence = Number(data.confidence);
  if (!Number.isFinite(confidence)) throw new Error("model_output_bad_confidence");
  const known = new Set(existingTags);
  const tags: string[] = [];
  let added = 0;
  for (const tag of Array.isArray(data.tags) ? data.tags.map(cleanTag) : []) {
    if (!tag || isGenericTag(tag) || tags.includes(tag) || tags.length >= MAX_TAGS) continue;
    if (!known.has(tag)) {
      if (added >= MAX_NEW_TAGS) continue;
      added++;
    }
    tags.push(tag);
  }
  const clamped = Math.min(1, Math.max(0, confidence));

  const summary = String(data.summary ?? "").replace(/\s+/gu, " ").trim();
  // 讀到內容、只是不確定歸哪一類：保留分類並標成待確認；沒讀到內容或信心很低才算資料不足（#107）。
  const uncertain = clamped < MIN_CONFIDENCE && hasContent && clamped >= LOW_CONFIDENCE && category !== UNKNOWN_CATEGORY;
  const final = clamped < MIN_CONFIDENCE && !uncertain ? UNKNOWN_CATEGORY : category;
  // 資料不足（待補資料）時不採用建議：只看得到網址時模型的建議沒有根據。
  const suggest = final === UNKNOWN_CATEGORY ? null : parseSuggestion(data?.suggest, "category", taxonomy);
  return {
    category: final,
    ...(uncertain ? { uncertain } : {}),
    adoption,
    summary: summary.length > MAX_SUMMARY ? `${summary.slice(0, MAX_SUMMARY - 1)}…` : summary,
    tags,
    confidence: Math.round(clamped * 100) / 100,
    ...(suggest ? { suggest } : {}),
  };
}
