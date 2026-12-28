// 階段 (d) 整理流程的純函式：卡片檔名、Obsidian Markdown、Notion 卡片欄位與內文、提案文字。
// 設計見 docs/ARCHITECTURE.md 3.5；格式由這裡固定產生，模型只負責內容（標題、摘要、重點、同主題判斷）。
// 不用 Node 專屬 API：Worker 的匯出（vault-export）與本機 CLI（tools/organize/cli.ts）共用。

import { MAX_CARD_TAGS, OTHER_TAG, TITLE_MAX } from "./card-rules.ts";
import { ADOPTIONS, UNKNOWN_CATEGORY } from "./classify.ts";
import { DEFAULT_TAXONOMY, type Taxonomy, cardCategoryNames, cardTagNames } from "./taxonomy.ts";
import { UNFINISHED_POST } from "./unfinished.ts";
import { canonicalize, displayUrl } from "./urls.ts";

/** 同一個來源的一次分享（重新分享併入時每次一筆）。 */
export interface CardShare { note?: string | null; sharedAt?: string | null }

/** 來源原文裡提到的資源（#200）：GitHub repo、官網、App 頁面等。 */
export interface CardResource { url: string; name: string; note?: string | null }

/** 來源底下收合資源的那一行（Worker 寫成收合區塊，匯出時照清單寫出）。 */
export const resourcesLabel = (count: number): string => `文中提到的資源（${count}）`;
export const RESOURCES_LABEL = /^文中提到的資源（\d+）$/u;
/** Notion 連結網址的上限（平台查證 C9）：超過的資源不放，避免整張卡片寫入失敗。 */
export const MAX_LINK_URL = 2000;

/** 卡片的一個來源。沒有 url 代表媒體分享（截圖、影片檔）。 */
export interface CardSource {
  key: string;
  url?: string | null;
  author?: string | null;
  reposter?: string | null;
  note?: string | null;
  sharedAt?: string | null;
  shares?: CardShare[];
  /** 來源的標題（#199）：原文標題，沒有時是模型寫的描述標題。沒有時來源行照舊寫「作者：網址」。 */
  title?: string | null;
  /** 原文裡提到的資源（#200）；沒有時不寫那個收合區塊。 */
  resources?: CardResource[];
}

export interface CardImage { file: string }
export interface CardTranscript { label: string; text: string }

/** 整理流程產生的卡片。 */
export interface Card {
  title: string;
  category: string;
  adoption: string;
  summary: string;
  points: string[];
  /** 長內容的具體細節（ADR 0009）；沒有時不寫「細節」。 */
  details?: string[];
  sources: CardSource[];
  tags?: string[];
  images?: CardImage[];
  created: string;
  updated: string;
  linkStatus: string;
  linkCheckedAt?: string | null;
  transcripts?: CardTranscript[];
  /** 可能同主題的既有卡片（Notion 頁面 ID 或網址；ADR 0005）。 */
  related?: string[];
  /** 分類模型的信心（0～1）；卡片資料庫有「分類信心」欄位時才給（#107）。 */
  confidence?: number;
}

/** validateCard 檢查的原始卡片資料：每個欄位都可能缺漏或型別不對。 */
interface RawCard {
  title?: unknown;
  category?: unknown;
  adoption?: unknown;
  summary?: unknown;
  points?: unknown;
  details?: unknown;
  sources?: unknown;
  tags?: unknown;
  images?: unknown;
  created?: unknown;
  updated?: unknown;
  linkStatus?: unknown;
}
interface RawSource { key?: unknown; url?: unknown; shares?: unknown; title?: unknown; resources?: unknown }
interface RawShare { sharedAt?: unknown }
interface RawImage { file?: unknown }

/** 整理提案裡的一筆。 */
export interface ProposalItem {
  action: string;
  title: string;
  category: string;
  changes?: string[];
  pages: Array<{ name: string }>;
  images?: number;
  linkStatus?: string;
  /** 可能同主題的既有卡片張數。 */
  related?: number;
}

/** 整理提案。remaining：可以整理但超過每次上限、這次沒排進來的頁數。 */
export interface Proposal {
  date: string;
  inbox: string;
  items?: ProposalItem[];
  needsInfo?: Array<{ name: string; reason: string }>;
  remaining?: number;
}

export const VAULT_ROOT = "Gleaner";
export const CARD_DIR = `${VAULT_ROOT}/卡片`;
export const ATTACHMENT_DIR = `${VAULT_ROOT}/附件`;
export const MAINTAINED_NOTE = "> 本卡片由 Gleaner 維護，想法請寫在想法筆記。";
export const LINK_STATUSES = ["正常", "失效", "未讀到"];
export const MAX_PROPOSAL = 50;
// 「其他」只能單獨使用（2026-12-02 使用者決定）；標籤本身定義在 card-rules.ts。
export { OTHER_TAG };

const MAX_NAME = 80;
// 收件匣的人工補充欄位（Notion 欄位名稱）。
const SUPPLEMENT = "人工補充（工具／Skill）";
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const ADOPTION_NAMES = new Set(ADOPTIONS.map(([name]) => name));

/** 卡片標題轉成檔名：替換 Windows／Obsidian 不允許的字元，限制長度，避開 Windows 保留名稱。 */
export function cardFileName(title: unknown): string {
  let name = String(title ?? "")
    .replace(/[\u0000-\u001f\u007f]/gu, " ")
    .replace(/[\\/:*?"<>|#^[\]]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  name = [...name].slice(0, MAX_NAME).join("").replace(/[\s.]+$/u, "");
  if (!name) return "未命名卡片";
  return RESERVED.test(name) ? `${name}_` : name;
}

/**
 * 新卡片的 vault 相對路徑。taken：既有卡片路徑；同名（不分大小寫）時加建立日期，仍同名再加序號。
 * @param created 建立日期或日期時間；檔名只用日期部分（時間的冒號不能當檔名）
 */
export function cardPath(title: string, taken: Iterable<string>, createdAt: string): string {
  const created = createdAt.slice(0, 10);
  const lower = new Set([...taken].map((p) => p.toLowerCase()));
  const base = cardFileName(title);
  const candidates = [base, `${base} ${created}`];
  for (let i = 2; i < 1000; i++) candidates.push(`${base} ${created} ${i}`);
  const found = candidates.map((n) => `${CARD_DIR}/${n}.md`).find((p) => !lower.has(p.toLowerCase()));
  if (!found) throw new Error("no free card path");
  return found;
}

// 日期，或含時差的日期時間（2026-12-04 起卡片的時間精確到秒，見 time.ts 的 localIso）。
const DATE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2}))?$/u;
const hasTime = (value: string): boolean => value.includes("T");
/** 日期時間字串本身的本地時間「YYYY-MM-DD HH:mm:ss」（localIso 已是設定時區的時間）；只有日期的照舊。 */
const shareTime = (value: string): string => (hasTime(value) ? value.slice(0, 19).replace("T", " ") : value);

/** 卡片資料不完整時回傳出問題的欄位名稱；空陣列代表可以寫入。分類與標籤要在分類樹裡（Worker 傳 InboxDO 存的分類樹）。 */
export function validateCard(card: RawCard | null | undefined, taxonomy: Taxonomy = DEFAULT_TAXONOMY): string[] {
  const bad: string[] = [];
  const text = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
  const isDate = (v: unknown): boolean => typeof v === "string" && DATE.test(v);
  const inSet = (set: Set<string>, v: unknown): boolean => typeof v === "string" && set.has(v);
  const c: RawCard = card ?? {};
  // 標題上限與標籤清單是共用規則（card-rules.ts，ADR 0005）。
  if (!text(c.title) || [...c.title].length > TITLE_MAX) bad.push("title");
  if (!inSet(cardCategoryNames(taxonomy), c.category)) bad.push("category");
  if (!inSet(ADOPTION_NAMES, c.adoption)) bad.push("adoption");
  if (!text(c.summary)) bad.push("summary");
  if (!Array.isArray(c.points) || c.points.length === 0 || !c.points.every(text)) bad.push("points");
  if (c.details !== undefined && (!Array.isArray(c.details) || !c.details.every(text))) bad.push("details");
  const validSource = (s: RawSource | null | undefined): boolean => text(s?.key)
    && (!s?.url || (typeof s.url === "string" && /^https?:\/\//u.test(s.url)))
    && (s?.title === undefined || s.title === null || typeof s.title === "string")
    && (s?.resources === undefined || (Array.isArray(s.resources) && (s.resources as Array<Record<string, unknown> | null>)
      .every((r) => typeof r?.url === "string" && /^https?:\/\//u.test(r.url) && r.url.length <= MAX_LINK_URL && text(r?.name))))
    && (s?.shares === undefined || (Array.isArray(s?.shares)
      && (s.shares as Array<RawShare | null | undefined>).every((h) => isDate(h?.sharedAt ?? ""))));
  if (!Array.isArray(c.sources) || c.sources.length === 0
    || !(c.sources as Array<RawSource | null | undefined>).every(validSource)) {
    bad.push("sources");
  }
  const tags = c.tags ?? [];
  if (!Array.isArray(tags) || tags.length === 0 || tags.length > MAX_CARD_TAGS
    || !tags.every((t) => typeof t === "string" && cardTagNames(taxonomy).has(t))
    || (tags.length > 1 && tags.includes(OTHER_TAG))) bad.push("tags");
  if (!((c.images ?? []) as Array<RawImage | null | undefined>).every((i) => typeof i?.file === "string"
    && i.file.startsWith(`${ATTACHMENT_DIR}/`) && !i.file.includes(".."))) bad.push("images");
  if (!isDate(c.created ?? "") || !isDate(c.updated ?? "")) bad.push("dates");
  if (typeof c.linkStatus !== "string" || !LINK_STATUSES.includes(c.linkStatus)) bad.push("linkStatus");
  return bad;
}

// frontmatter 的字串一律寫成 JSON 字串：JSON 字串也是合法的 YAML 雙引號字串，引號、冒號與換行都不會出錯。
const q = (v: unknown): string => JSON.stringify(String(v ?? ""));
function yamlList(key: string, values: unknown[]): string[] {
  return values.length === 0 ? [`${key}: []`] : [`${key}:`, ...values.map((v) => `  - ${q(v)}`)];
}

// Markdown 連結的網址：括號與空白會讓連結提早結束，改成百分比編碼。
const mdUrl = (url: unknown): string => String(url).replace(/\(/gu, "%28").replace(/\)/gu, "%29").replace(/ /gu, "%20");
export const oneLine = (s: unknown): string => String(s ?? "").replace(/\s+/gu, " ").trim();

/** 來源段落的 Markdown 行。text：套用在備註與轉載者文字上的處理（notionContent 傳 noAutoLink）。card-blocks.ts 也用這裡的行轉成區塊。 */
export function sourceLines(sources: CardSource[], text: (s: string) => string = (s) => s): string[] {
  const lines: string[] = [];
  for (const s of sources) {
    // 媒體分享（截圖、影片檔）沒有網址：只寫來源種類，不連到之後會被刪除的收件匣頁面。
    if (!s.url) lines.push(`- ${s.author ? `${oneLine(s.author)}：` : ""}Telegram 分享的媒體`);
    else if (oneLine(s.title)) {
      // 有標題（#199）：連結文字是標題，作者與網域放在後面，只看網址也認得出是哪個來源。
      const after = [oneLine(s.author), hostOf(s.url)].filter(Boolean).join("・");
      lines.push(`- [${sourceTitle(s.title)}](${mdUrl(s.url)})${after ? ` — ${text(after)}` : ""}`);
    } else {
      // 顯示的網址是看得懂的字（中文網域、編碼過的中文），連結仍是原本的網址（2026-12-21）。
      const label = s.author ? `${oneLine(s.author)}：${displayUrl(s.url)}` : displayUrl(s.url);
      lines.push(`- [${label.replace(/[[\]]/gu, "")}](${mdUrl(s.url)})`);
    }
    if (s.reposter) lines.push(`  - 轉載者：${text(oneLine(s.reposter))}`);
    // 同一個來源分享多次（重新分享併入）時用 shares，每次分享一行；沒有 shares 就用 note／sharedAt。
    for (const share of s.shares ?? [{ note: s.note, sharedAt: s.sharedAt }]) {
      const line = shareText(share, text);
      if (line) lines.push(`  - ${line}`);
    }
    // 文中提到的資源（#200，2026-12-16 使用者決定）：放在這個來源底下，Worker 寫成收合區塊。媒體分享沒有原文網址，不放。
    const resources = s.url ? s.resources ?? [] : [];
    if (resources.length) {
      lines.push(`  - ${resourcesLabel(resources.length)}`);
      for (const r of resources) {
        const note = text(oneLine(r.note));
        lines.push(`    - [${sourceTitle(r.name)}](${mdUrl(r.url)})${note ? `：${note}` : ""}`);
      }
    }
  }
  return lines;
}

/** 來源標題最多幾個字（#199），超過的截斷加「…」。 */
export const SOURCE_TITLE_MAX = 60;
const sourceTitle = (title: unknown): string => {
  const chars = [...oneLine(title).replace(/[[\]]/gu, "")];
  return chars.length > SOURCE_TITLE_MAX ? `${chars.slice(0, SOURCE_TITLE_MAX).join("")}…` : chars.join("");
};
/** 來源的網域（去掉 www.，中文網域顯示成中文）；網址看不懂時回空字串。 */
const hostOf = (url: string): string => {
  try { return displayUrl(`https://${new URL(url).hostname}/`).slice("https://".length, -1).replace(/^www\./u, ""); } catch { return ""; }
};

/** 一次分享的紀錄（來源底下的一行）；沒有備註也沒有日期時回空字串。 */
function shareText(share: CardShare, text: (s: string) => string): string {
  const note = text(oneLine(share.note));
  const at = share.sharedAt ? shareTime(share.sharedAt) : "";
  if (note) return `補充：${note}${at ? `（${at} 分享）` : ""}`;
  if (!at) return "";
  return hasTime(share.sharedAt!) ? `分享時間：${at}` : `分享日期：${at}`;
}

/** 併入時加在 Notion 卡片來源底下的一行（和 notionContent 的來源段落寫法相同）。 */
export const shareLine = (share: CardShare): string => shareText(share, noAutoLink);

export const linkLine = (card: Pick<Card, "linkStatus" | "updated" | "linkCheckedAt">): string | null => card.linkStatus === "失效"
  ? `連結失效（${(card.linkCheckedAt ?? card.updated).slice(0, 10)}）`
  : card.linkStatus === "未讀到" ? `這次沒讀到連結（${(card.linkCheckedAt ?? card.updated).slice(0, 10)}）` : null;

/** 卡片 frontmatter 需要的欄位。 */
export interface FrontmatterFields {
  category: string;
  adoption: string;
  /** Obsidian 標籤（卡片標籤，已轉成 Obsidian 能用的寫法，見 vault-card.ts 的 obsidianTags）。 */
  tags?: string[];
  urls?: Array<string | null | undefined>;
  keys?: string[];
  created: string;
  updated: string;
  notionId?: string | null;
  linkStatus: string;
  /** 分類信心（#107）；沒有時不寫這一行。 */
  confidence?: number | null;
}

/**
 * 卡片的 frontmatter 行（含開頭與結尾的 ---）。Worker 匯出（vault-card.ts）使用。fields：{ category, adoption, tags, urls, keys, created, updated, notionId, linkStatus }。
 */
export function frontmatterLines(f: FrontmatterFields): string[] {
  return [
    "---",
    // 分類是純文字：2026-12-04 起不再匯出分類筆記；Graph view 用 tags（卡片標籤）分群，分類用 [分類:…] 上色。
    `分類: ${q(f.category)}`,
    `建議: ${q(f.adoption)}`,
    ...yamlList("tags", f.tags ?? []),
    ...yamlList("來源", (f.urls ?? []).filter(Boolean)),
    ...yamlList("來源Key", f.keys ?? []),
    `建立: ${q(f.created)}`,
    `更新: ${q(f.updated)}`,
    `notion: ${q(f.notionId ?? "")}`,
    `連結狀態: ${q(f.linkStatus)}`,
    ...(typeof f.confidence === "number" ? [`分類信心: ${f.confidence}`] : []),
    "---",
  ];
}

/** Notion 卡片資料庫的欄位值（notion-create-pages／update-page 的 properties）。 */
export function notionProperties(card: Card, obsidianPath?: string | null): Record<string, string | number | string[]> {
  const path = String(obsidianPath ?? "").replace(/\.md$/u, "");
  return {
    Name: card.title,
    分類: card.category,
    建議: card.adoption,
    標籤: card.tags ?? [],
    來源網址: card.sources.map((s) => s.url).filter(Boolean).join("\n"),
    來源Key: card.sources.map((s) => s.key).join("\n"),
    "date:建立日期:start": card.created,
    "date:建立日期:is_datetime": hasTime(card.created) ? 1 : 0,
    "date:更新日期:start": card.updated,
    "date:更新日期:is_datetime": hasTime(card.updated) ? 1 : 0,
    // 不存 .md：Notion 會把「名稱.md」自動轉成 http://名稱.md 的連結（2026-11-30 測試卡片實測）。
    // 沒有路徑時不送（ADR 0004：路徑由 Worker 匯出時決定；更新卡片時不把既有值清空）。
    ...(path ? { Obsidian路徑: path } : {}),
    連結狀態: card.linkStatus,
    // 連接器格式：關聯欄位是頁面網址的 JSON 陣列。沒有時不送（不清掉既有值）。
    ...(card.related?.length ? { 可能同主題: JSON.stringify(card.related.map(pageUrl)) } : {}),
    ...(typeof card.confidence === "number" ? { 分類信心: card.confidence } : {}),
  };
}

/** Notion 頁面 ID 或網址 → 網址（連接器的關聯欄位要網址；/find 的連結）。 */
export const pageUrl = (idOrUrl: string): string =>
  /^https?:\/\//u.test(idOrUrl) ? idOrUrl : `https://www.notion.so/${idOrUrl.replace(/-/gu, "")}`;

// Notion-flavored Markdown 會把 <tag> 當成區塊標籤；文字裡的角括號要跳脫。
const notionText = (s: unknown): string => String(s ?? "").replace(/</gu, "\\<");

// Notion 會把「名稱.副檔名」（verify.py、AGENTS.md、Character.AI）自動轉成 http:// 連結，改回純文字後也會再加回；
// 裸網址後緊接全形標點或中文時，連那些字一起包進連結而失效（2026-12-01 第 3、4 輪整理實測）。
// 所以網址改寫成明確的 [網址](網址)，檔名與網域包成行內程式碼。已經是行內程式碼或 Markdown 連結的部分不動。
const KEEP = /(`[^`\n]*`|\[[^\]\n]*\]\([^)\n]*\))/u;
const BARE_URL = /https?:\/\/[^\s<>"'`)\]　-〿＀-￯\p{Script=Han}]+/gu;
// 「名稱.副檔名」或網域，可以帶路徑（github.com/owner/repo）；路徑到空白、全形標點或中文為止。
// 前面的 @ 若接在字母數字後是電子郵件（不動）；單獨的 @ 是帳號名（@brewbytes.ai），連 @ 一起包。
const DOTTED = /(?<![\w./@:%-])(?:(?<!\w)@)?[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+(?:\/[^\s`<>"'　-〿＀-￯\p{Script=Han}]*)?(?![\w/-])/gu;
const isDomainLike = (token: string): boolean => {
  // 帳號名（@jiangwenyi.com.c）中間就可能有網域，Notion 會轉成連結，有點就包。
  if (token.startsWith("@")) return true;
  const host = token.split("/")[0]!;
  const last = host.slice(host.lastIndexOf(".") + 1);
  // 數字開頭的是數量（92.6K、1.9k），不是檔名或網域。
  return last.length >= 2 && /[A-Za-z]/u.test(last) && !/^\d/u.test(token);
};
// 檔案路徑（scripts/install-ime.sh、~/.claude/rules/x.md、./docs/a.md）：最後一段要有副檔名。DOTTED 只認得檔名，
// 又因為前面是 / 而跳過，Notion 會把檔名轉成 http:// 連結（2026-12-14 重整試跑），所以先整段包起來。
const FILE_PATH = /(?<![\w./@:%~-])(?:(?:~|\.{1,2})?\/(?:[A-Za-z0-9_.-]+\/)*|(?:[A-Za-z0-9_.-]+\/)+)[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+(?![\w/-])/gu;
// 包成行內程式碼；帶路徑時結尾的句點、逗號等留在外面。
const wrapDotted = (text: string): string => text.split(new RegExp(`(${FILE_PATH.source})`, "u"))
  .map((part, i) => (i % 2 === 1 && isDomainLike(part.split("/").at(-1)!) ? `\`${part}\`` : wrapNames(part))).join("");
const wrapNames = (text: string): string => text.replace(DOTTED, (t) => {
  if (!isDomainLike(t)) return t;
  const core = t.includes("/") ? t.replace(/[.,;:!?]+$/u, "") : t;
  return `\`${core}\`${t.slice(core.length)}`;
});

export function noAutoLink(text: string): string {
  return text.split(KEEP).map((part, i) => {
    if (i % 2 === 1) return part;
    const pieces: string[] = [];
    let at = 0;
    for (const m of part.matchAll(BARE_URL)) {
      const url = m[0].replace(/[.,;:!?]+$/u, "");
      pieces.push(wrapDotted(part.slice(at, m.index)));
      pieces.push(`[${url}](${mdUrl(url)})`);
      at = (m.index ?? 0) + url.length;
    }
    pieces.push(wrapDotted(part.slice(at)));
    return pieces.join("");
  }).join("");
}

/**
 * Notion 卡片頁的內文。imageMarkdown：notion-create-attachment 回傳的 suggested_markdown（<image source="file-upload://…" />，每張圖一行）。
 * 逐字稿與畫面描述放在收合區塊。
 */
export function notionContent(card: Card, imageMarkdown: string[] = []): string {
  const item = (p: string): string => notionText(noAutoLink(oneLine(p)));
  // ADR 0009：來源連結放最上面，不用捲到最下面找；接著摘要、重點，長內容的細節收在「細節」底下。
  const lines = [
    "## 來源",
    "",
    ...sourceLines(card.sources, noAutoLink).map(notionText),
    "",
    item(card.summary),
    "",
    "## 重點",
    "",
    ...card.points.map((p) => `- ${item(p)}`),
    ...(card.details?.length ? ["- 細節", ...card.details.map((d) => `  - ${item(d)}`)] : []),
  ];
  const status = linkLine(card);
  if (status) lines.push("", status);
  for (const image of imageMarkdown) lines.push("", image);
  for (const t of card.transcripts ?? []) {
    lines.push("", `<toggle>${notionText(oneLine(t.label))}\n\n${notionText(noAutoLink(String(t.text).trim()))}\n</toggle>`);
  }
  return lines.join("\n");
}

/** 主題卡的一個來源小節（重整既有卡片用，ADR 0009 第 5 步）。sharedAt 是本地時間加時差，或只有日期。 */
export interface TopicSection { title: string; sharedAt: string; summary: string; points: string[]; details?: string[] }
/** 重整後的主題卡：summary 是主題摘要，每個來源一個小節；points 不用（各小節有自己的重點）。 */
export type TopicCard = Card & { sections: TopicSection[] };

/** 主題卡的檢查：基本欄位照 validateCard（重點換成各小節的重點），另外至少兩個小節、每個小節都有標題、日期、摘要與重點。 */
export function validateTopicCard(card: Partial<TopicCard> | null | undefined, taxonomy: Taxonomy = DEFAULT_TAXONOMY): string[] {
  const sections = Array.isArray(card?.sections) ? card.sections as Array<Partial<TopicSection> | null> : [];
  const text = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
  const okSection = (s: Partial<TopicSection> | null): boolean => Boolean(s) && text(s!.title) && DATE.test(String(s!.sharedAt ?? ""))
    && text(s!.summary) && Array.isArray(s!.points) && s!.points.length > 0 && s!.points.every(text)
    && (s!.details === undefined || (Array.isArray(s!.details) && s!.details.every(text)));
  const bad = validateCard({ ...card, points: ["（各小節的重點）"] } as RawCard, taxonomy);
  if (sections.length < 2 || !sections.every(okSection)) bad.push("sections");
  return bad;
}

/**
 * 主題卡的 Notion 內文：來源在最上面、主題摘要，接著每個來源一個小節（新的在上面，和 Worker 自動併入的
 * topicSectionBlocks 同一種寫法：「分享日期｜標題」、摘要、重點、細節），最後是連結狀態、圖片與逐字稿。
 * 這個版面 topicLayout 認得，之後的分享可以由 Worker 自動併入。
 */
export function topicNotionContent(card: TopicCard, imageMarkdown: string[] = []): string {
  const item = (p: string): string => notionText(noAutoLink(oneLine(p)));
  const lines = ["## 來源", "", ...sourceLines(card.sources, noAutoLink).map(notionText), "", item(card.summary)];
  const newest = [...card.sections].sort((a, b) => b.sharedAt.localeCompare(a.sharedAt));
  for (const s of newest) {
    lines.push("", `### ${item(`${s.sharedAt.slice(0, 10)}｜${s.title}`)}`, "", item(s.summary), "",
      ...s.points.map((p) => `- ${item(p)}`),
      ...(s.details?.length ? ["- 細節", ...s.details.map((d) => `  - ${item(d)}`)] : []));
  }
  const status = linkLine(card);
  if (status) lines.push("", status);
  for (const image of imageMarkdown) lines.push("", image);
  for (const t of card.transcripts ?? []) {
    lines.push("", `<toggle>${notionText(oneLine(t.label))}\n\n${notionText(noAutoLink(String(t.text).trim()))}\n</toggle>`);
  }
  return lines.join("\n");
}

/** HTTP 狀態對應連結狀態：只有 404、410 算失效；403、登入、逾時（null）都只是這次沒讀到。 */
export function linkStatus(status: number | null | undefined): string {
  if (status === 404 || status === 410) return "失效";
  if (typeof status === "number" && status >= 200 && status < 400) return "正常";
  return "未讀到";
}

/**
 * 收件匣頁面還不能整理時，回傳要請使用者補充什麼；可以整理時回傳 null。
 * page：收件匣欄位（分類、Status、閱讀範圍）。
 */
export function needsInfo(page: Record<string, unknown>): string | null {
  const supplement = String(page[SUPPLEMENT] ?? page.人工補充 ?? "").trim();
  // 寫了人工補充就算補好了，不必再改回「待整理」（2026-11-30）。
  if (page.Status === "待人工補充" && !supplement) {
    if (String(page.閱讀範圍 ?? "").includes(UNFINISHED_POST)) {
      return "貼文看起來沒講完：請在「人工補充」貼上後續內容，之後會併進同一個來源的卡片；不用補的話刪掉這一頁";
    }
    // X 長文或文章只讀到開頭（2026-12-06）：Worker 可能已用讀得到的部分建了卡片；補了原文後依來源 Key 併進那張卡片。
    return /X (長文|文章)只讀到/u.test(String(page.閱讀範圍 ?? ""))
      ? "X 長文／文章只讀到開頭：請在「人工補充」貼上原文，之後會併進同一個來源的卡片"
      : "標成「待人工補充」，請在「人工補充」寫一句這是什麼";
  }
  // 舊 Bot 建立、Gleaner 沒讀過的頁面：先補讀（/backfill），才有摘要與閱讀範圍可以整理。查詢沒帶這個欄位時不判斷。
  if (page.分類模型 !== undefined && !page.分類模型) return "Gleaner 還沒讀過這頁：在 Telegram 傳 /backfill 補讀後再整理";
  if (!page.分類) return "分類還沒完成，等 Gleaner 分類好再整理";
  if (page.分類 !== UNKNOWN_CATEGORY || supplement) return null;
  const scope = String(page.閱讀範圍 ?? "");
  // 有讀到影片或圖片內容時不說「讀不到」：只是內容不夠判斷（2026-11-30 驗收）。
  if (/逐字稿|畫面|圖片內容|圖片描述/u.test(scope)) return "資料不足：請在「人工補充」寫一句這是什麼、為什麼想留著";
  if (/Instagram|IG/u.test(scope)) {
    return /IG 貼文說明/u.test(scope)
      ? "IG 影片沒讀到，只讀到貼文說明：可以改轉傳影片檔，或在「人工補充」寫一句這是什麼"
      : "IG 讀不到內容：可以改轉傳影片檔或截圖，或在「人工補充」寫一句這是什麼";
  }
  if (/失敗|逾時|404|讀不到/u.test(scope)) return "讀不到內容：請在「人工補充」寫一句這是什麼，或改轉傳截圖";
  return "資料不足：請在「人工補充」寫一句這是什麼、為什麼想留著";
}

const ACTION_LABEL: Record<string, string> = { new: "新卡片", merge: "併入卡片" };

// 看起來是憑證的查詢參數（例如分享連結裡的 mcp_token）：卡片會匯出到電腦與手機，不能留著。
const SECRET_PARAM = /token|secret|passw/iu;
const SECRET_NAME = /^(api[_-]?key|access[_-]?key|key|auth|sig|signature|session|session[_-]?id|sid)$/iu;

/** 去掉網址裡看起來是憑證的查詢參數；沒有這種參數或不是網址時原樣回傳。 */
export function safeUrl(url: string): string {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return url; }
  const secret = [...parsed.searchParams.keys()].filter((k) => SECRET_PARAM.test(k) || SECRET_NAME.test(k));
  if (!secret.length) return url;
  for (const k of secret) parsed.searchParams.delete(k);
  parsed.search = parsed.searchParams.toString();
  return parsed.toString();
}

/**
 * 卡片的來源網址（#225，2026-12-18 使用者決定）：和判斷同一個來源的 Key 用同一套規則去掉追蹤參數（X 的 a、s，
 * Threads 的 xmt，IG 每次分享換名字的參數，fbclid、utm_* 等），再去掉憑證。卡片長期保存，追蹤參數可能追得到分享的人。
 * 不是網址時原樣回傳。
 */
export function cardSourceUrl(url: string): string;
export function cardSourceUrl(url: string | null | undefined): string | null | undefined;
export function cardSourceUrl(url: string | null | undefined): string | null | undefined {
  return url ? safeUrl(canonicalize(url) ?? url) : url;
}

function scrub(text: string): string;
function scrub(text: string | null | undefined): string | null | undefined;
function scrub(text: string | null | undefined): string | null | undefined {
  return typeof text === "string" ? text.replace(/https?:\/\/[^\s<>"'）)\]]+/gu, (url) => safeUrl(url)) : text;
}

/** 卡片寫進 Notion 前去掉網址裡的憑證：來源網址（另外去掉追蹤參數，#225）、來源標題、資源、備註、摘要與重點。 */
export function cleanCard<T extends Card>(card: T): T {
  const list = (v: unknown): unknown => (Array.isArray(v) ? v.map((p) => scrub(p)) : v);
  // 主題卡（重整用）的每個小節也一樣。
  const sections = (card as Partial<TopicCard>).sections;
  return { ...card, summary: scrub(card.summary), points: Array.isArray(card.points) ? card.points.map((p) => scrub(p)) : card.points,
    ...(Array.isArray(sections) ? { sections: sections.map((s) => ({ ...s, summary: scrub(s.summary), points: list(s.points), details: list(s.details) })) } : {}),
    sources: Array.isArray(card.sources) ? card.sources.map((s) => ({ ...s, url: cardSourceUrl(s.url), note: scrub(s.note),
      ...(s.title ? { title: scrub(s.title) } : {}),
      ...(Array.isArray(s.resources) ? { resources: s.resources.map((r) => ({ ...r, url: safeUrl(r.url), name: scrub(r.name), note: scrub(r.note) })) } : {}),
      ...(Array.isArray(s.shares) ? { shares: s.shares.map((sh) => ({ ...sh, note: scrub(sh.note) })) } : {}) })) : card.sources };
}

/**
 * 提案給使用者看的文字。proposal：{ date, inbox, items, needsInfo, remaining }。
 * remaining：可以整理但超過每次上限、這次沒排進來的頁數。
 * 標題不加「」：標題本身常有「」，疊在一起難讀（2026-11-30 驗收）。
 */
export function renderProposal(proposal: Proposal): string {
  const items = proposal.items ?? [];
  const lines = [`整理提案 ${proposal.date}（${proposal.inbox}，${items.length} 筆）`, ""];
  items.forEach((item, i) => {
    const head = `${i + 1}. ${ACTION_LABEL[item.action] ?? item.action}：${item.title}`;
    lines.push(item.action === "merge" && item.changes?.length ? `${head}（更新 ${item.changes.join("、")}）` : head);
    const detail = [item.category, `來源 ${item.pages.length}`];
    if (item.images) detail.push(`圖片 ${item.images}`);
    if (item.related) detail.push(`可能同主題 ${item.related}`);
    if (item.linkStatus === "失效") detail.push("連結失效");
    else if (item.linkStatus === "未讀到") detail.push("這次沒讀到連結");
    lines.push(`   ${detail.join(" · ")}`);
  });
  const pages = items.flatMap((item) => item.pages.map((p) => p.name));
  if (pages.length) lines.push("", `同意後會刪除的收件匣頁面：${pages.join("、")}`);
  const waiting = proposal.needsInfo ?? [];
  if (waiting.length) {
    lines.push("", `需要妳補充（不整理、不刪除）：${waiting.length} 頁`);
    for (const w of waiting) lines.push(`- ${w.name}：${w.reason}`);
  }
  if ((proposal.remaining ?? 0) > 0) {
    lines.push("", `還有 ${proposal.remaining} 頁可以整理，這次沒排進來（每次最多 ${MAX_PROPOSAL} 筆），下次再處理`);
  }
  return lines.join("\n");
}
