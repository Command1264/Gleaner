// Notion 卡片頁 → Obsidian 卡片 Markdown（ADR 0004）。frontmatter 由 cards.ts 的 frontmatterLines 產生。
import { CARD_DIR, LINK_STATUSES, MAINTAINED_NOTE, frontmatterLines } from "./cards.ts";
import type { FrontmatterFields } from "./cards.ts";
import { DEFAULT_TIME_ZONE, localTimeText } from "./time.ts";
import { IMAGE_PLACEHOLDER } from "./notion-markdown.ts";
import type { RichTextPart } from "./notion-markdown.ts";

/** Notion 欄位值（只列會讀的種類）。 */
export interface NotionProperty {
  rich_text?: RichTextPart[];
  title?: RichTextPart[];
  select?: { name?: string } | null;
  multi_select?: Array<{ name?: string }>;
  date?: { start?: string } | null;
  number?: number | null;
  relation?: Array<{ id?: string }>;
}

/** 卡片資料庫的欄位（欄位名稱是 Notion 上的中文名稱）。 */
export interface CardPageProperties {
  Name?: NotionProperty;
  分類?: NotionProperty;
  建議?: NotionProperty;
  標籤?: NotionProperty;
  來源網址?: NotionProperty;
  來源Key?: NotionProperty;
  建立日期?: NotionProperty;
  更新日期?: NotionProperty;
  Obsidian路徑?: NotionProperty;
  連結狀態?: NotionProperty;
  分類信心?: NotionProperty;
  可能同主題?: NotionProperty;
}

/** 匯出到 Obsidian 的卡片欄位。 */
export interface ExportCard {
  notionId: string;
  title: string;
  category: string;
  adoption: string;
  tags: string[];
  urls: string[];
  keys: string[];
  created: string;
  updated: string;
  linkStatus: string;
  /** 分類信心（#107）；欄位沒有或空白時是 null。 */
  confidence: number | null;
  obsidianPath: string | null;
  /** 「可能同主題」關聯的卡片頁 ID（ADR 0005）；舊版存下的卡片沒有這個欄位。 */
  related?: string[];
}

const plain = (p: NotionProperty | undefined): string => (p?.rich_text ?? p?.title ?? []).map((r) => r.plain_text ?? r.text?.content ?? "").join("");
const lines = (p: NotionProperty | undefined): string[] => plain(p).split("\n").map((s) => s.trim()).filter(Boolean);
const DATE = /^\d{4}-\d{2}-\d{2}/u;

/**
 * Notion 卡片頁的欄位 → 匯出需要的值。分類或建議缺漏時回 null（不匯出不完整的卡片）。
 * timeZone：部署設定的時區（GLEANER_TIMEZONE），日期時間依它轉成本地時間。
 * pageCreated：頁面自己的建立時間（Notion 的 created_time，有秒數）。Notion 日期欄位會把秒數捨去（2026-12-04 實測），
 * 所以和「建立日期」同一天時，建立時間改用它；不同天（手動改過建立日期）照欄位。
 * obsidianPath：整理工具寫進 Notion 的「Obsidian路徑」（不含 .md）；沒有就是 null，由匯出決定路徑。
 */
export function cardFromProperties(pageId: string, props: CardPageProperties | null | undefined,
  timeZone: string = DEFAULT_TIME_ZONE, pageCreated?: unknown): ExportCard | null {
  const category = props?.分類?.select?.name;
  const adoption = props?.建議?.select?.name;
  if (!category || !adoption) return null;
  const date = (p: NotionProperty | undefined): string => {
    const start = p?.date?.start ?? "";
    if (!DATE.test(start)) return "";
    // 有時間的值（Notion 可能換成 UTC）轉成設定時區的「YYYY-MM-DDTHH:mm:ss」，Obsidian 的 frontmatter 認得這種日期時間。
    return start.length > 10 ? localTimeText(start, timeZone).replace(" ", "T") : start.slice(0, 10);
  };
  const fieldCreated = date(props?.建立日期);
  const exact = typeof pageCreated === "string" && DATE.test(pageCreated)
    ? localTimeText(pageCreated, timeZone).replace(" ", "T") : "";
  const created = exact.length > 10 && exact.slice(0, 10) === fieldCreated.slice(0, 10) ? exact : fieldCreated;
  const path = plain(props?.Obsidian路徑).trim();
  const status = props?.連結狀態?.select?.name;
  return {
    notionId: pageId,
    title: plain(props?.Name).trim(),
    category,
    adoption,
    tags: (props?.標籤?.multi_select ?? []).map((o) => o.name).filter((name): name is string => Boolean(name)),
    urls: lines(props?.來源網址),
    keys: lines(props?.來源Key),
    created,
    updated: date(props?.更新日期),
    linkStatus: status !== undefined && LINK_STATUSES.includes(status) ? status : "正常",
    confidence: typeof props?.分類信心?.number === "number" ? props.分類信心.number : null,
    obsidianPath: path.startsWith(`${CARD_DIR}/`) && !path.includes("..") ? `${path}.md` : null,
    related: (props?.可能同主題?.relation ?? []).map((r) => r.id).filter((id): id is string => Boolean(id)),
  };
}

/** Obsidian 標籤不能有空白，也只能用字母、數字、底線、連字號與斜線（斜線是巢狀標籤的層級）。 */
const tagText = (s: string): string => s.trim().replace(/\s+/gu, "_").replace(/[^\p{L}\p{N}_\-/]/gu, "");

/**
 * 卡片的 Obsidian tags：只放卡片標籤，讓 Graph view 用標籤節點分群（2026-12-04 使用者決定）。
 * 分類不放：幾乎每個分類都有意思相近的卡片標籤（自動化與MCP／MCP），兩個都放會在 Graph view 出現成對的節點。
 * 分類留在「分類」屬性，用 Groups 的 [分類:…] 查詢上色。
 */
export function obsidianTags(tags: string[]): string[] {
  const out: string[] = [];
  for (const tag of tags.map(tagText)) if (tag && !out.includes(tag)) out.push(tag);
  return out;
}

/**
 * 卡片的完整 Markdown；body 是 Notion 內文轉出的 Markdown（圖片可能還是佔位字串）。
 * related：可能同主題的卡片在 vault 裡的路徑（不含 .md），寫成內文最後的連結，讓 Graph view 把它們連起來。
 */
export function cardMarkdown(card: FrontmatterFields, body: string, related: string[] = []): string {
  const links = related.length ? ["", "可能同主題：", "", ...related.map((path) => `- [[${path}]]`)] : [];
  return [...frontmatterLines({ ...card, tags: obsidianTags(card.tags ?? []) }), MAINTAINED_NOTE, "", body.trim(),
    ...links, ""].join("\n");
}

/**
 * 把圖片佔位字串換成嵌入或說明。images：{ [blockId]: { state, file } }，state 是
 * done（已寫進 R2）、degraded（加密失敗 3 次，只留在 Notion）、gone（Notion 上的原圖已刪除），其他都算還在處理。
 */
export function fillImages(markdown: string, images: Record<string, { state?: string; file?: string } | undefined>): string {
  return markdown.replace(IMAGE_PLACEHOLDER, (_: string, id: string) => {
    const image = images[id];
    if (image?.state === "done" && image.file) return `![[${image.file}]]`;
    if (image?.state === "degraded") return "（這張圖只在 Notion 卡片頁）";
    if (image?.state === "gone") return "（原圖已從 Notion 刪除）";
    return "（圖片同步中）";
  });
}
