// 分類樹（#133 第 2 步，2026-12-10 使用者決定）：卡片的分類與標籤（名稱、給模型看的說明、標籤分組與順序）。
// 實際使用的分類樹存在 InboxDO（src/inbox/taxonomy.ts），可以不重新部署就修改；這裡的清單只是第一版的預設值，
// 文件 docs/TAXONOMY.md 記的也是預設值與規則。選項名稱必須和 Notion「分類」「標籤」欄的選項完全一致
// （Notion 的寫法沒有空格，例如「AI開發／規則與Prompt」）。不用 Node 專屬 API。

/** 資料不足、無法判斷的分類：只用在收件匣，固定在分類模型清單的最後，卡片不會是這個分類，也不能編輯。 */
export const UNKNOWN_CATEGORY = "待補資料";

/** 最後一道門檻的標籤：清單裡都不合適時才用，而且只能單獨使用（2026-12-02 使用者決定；不能並列的檢查在 cards.ts）。 */
export const OTHER_TAG = "其他";

/** Notion 每個 select／multi_select 欄位最多幾個選項（官方，docs/research/taxonomy-editing-limits.md）。 */
export const MAX_NOTION_OPTIONS = 100;

/** 預設的分類（名稱、適用內容）；最後是固定的「待補資料」。 */
export const CATEGORIES: Array<[name: string, hint: string]> = [
  ["AI開發／規則與Prompt", "Agent 規則檔、提示詞寫法"],
  ["AI開發／Skills與外掛", "Skill、plugin、擴充套件"],
  ["AI開發／驗證與品質", "測試、審查、lint、品質關卡"],
  ["AI開發／上下文與記憶", "context 管理、記憶、知識庫"],
  ["AI開發／多Agent與Harness", "多 Agent 協作、執行框架"],
  ["前端與設計", "UI、視覺設計、前端工具"],
  ["模型與推論", "模型發布、評比、推論服務"],
  ["自動化與MCP", "MCP server、自動化流程"],
  ["安全與隱私", "資安、隱私、權限"],
  ["學習資源", "教學、課程、學習路線"],
  ["內容創作", "寫作、影音製作、修圖剪輯與設計等創作軟體"],
  // 2026-12-10 使用者同意由「生活與其他」拆出（#133 第 1 步）。
  ["身心與人際", "心理學、人際與感情、自我成長、身心健康；AI 的偏誤或附和問題不算"],
  ["科技產業動態", "AI 與科技公司的新聞、日報週報、硬體與晶片消息、產業評論；模型發布與評比歸模型與推論"],
  ["職涯與理財", "求職、職場、創業、個人品牌、賺錢方式、投資與理財"],
  ["實用軟體", "桌面小工具、模擬器、下載工具、輸入法等日常軟體；給 AI 開發用的工具不算"],
  ["娛樂與休閒", "短影音、音樂、遊戲、動漫、演出活動與迷因；VTuber 的內容歸 VTuber"],
  ["VTuber", "VTuber 的直播、精華剪輯、短片與相關消息"],
  ["生活與其他", "不屬於上述分類的內容"],
  [UNKNOWN_CATEGORY, "資料不足、無法判斷分類"],
];

/**
 * 預設的卡片標籤，依主題分組。2026-11-30 使用者決定只用通用標籤；2026-12-02 精簡成 32 個：
 * 產品名按公司合併（Claude Code → Claude、Codex／ChatGPT → OpenAI），相近的做法合併，並加入「其他」。
 * 2026-12-10 使用者要求加入喜歡的 VTuber「瑪格麗特·諾爾絲」（#133）。
 */
export const CARD_TAG_GROUPS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["工具與平台", ["Claude", "OpenAI", "Gemini", "Grok"]],
  ["AI 開發做法", ["Prompt", "Agent 規則檔", "Skill", "MCP", "上下文管理", "多 Agent", "工作流程", "Computer Use"]],
  ["驗證與程式品質", ["程式碼審查", "測試與驗收", "架構與重構"]],
  ["模型", ["AI 模型", "本機 AI", "影音與語音"]],
  ["前端", ["UI 設計", "網站開發"]],
  ["知識、學習與內容", ["知識管理", "工具清單", "課程與教學", "產業趨勢", "職涯與個人品牌"]],
  ["安全與基礎設施", ["資安與隱私", "網路與部署"]],
  ["生活", ["心理與健康", "娛樂", "小工具", "投資"]],
  ["VTuber", ["瑪格麗特·諾爾絲"]],
  ["無法分類", [OTHER_TAG]],
];

/** 預設標籤的選用說明（一行），讓模型在相近的標籤之間選得一致。docs/TAXONOMY.md「標籤選用說明」有同樣一份。 */
export const CARD_TAG_GUIDE: Readonly<Record<string, string>> = {
  Claude: "主要談 Anthropic 的模型、Claude App 或 Claude Code。",
  OpenAI: "主要談 OpenAI 的模型、ChatGPT 或 Codex。",
  Gemini: "主要談 Google 的 Gemini 模型或產品。",
  Grok: "主要談 xAI 的 Grok。",
  Prompt: "提示詞寫法、自訂指令、越獄提示詞、給模型的單次指令；內容只是用到一段提示詞（例如測試題）不算。",
  "Agent 規則檔": "AGENTS.md、CLAUDE.md 這類常駐規則檔的寫法與維護。",
  Skill: "Agent Skill、外掛、Mods 等可以安裝的 Agent 擴充。",
  MCP: "MCP server，以及用 MCP 串接工具。",
  "上下文管理": "context window、記憶、壓縮、省 token、額度與用量。",
  "多 Agent": "多個 Agent 分工、協作、主從架構、harness。",
  "工作流程": "人和 AI 一起開發的做法與流程，含 Vibe Coding、規格驅動開發、自動化流程。",
  "Computer Use": "AI 操作電腦、瀏覽器或手機畫面。",
  "程式碼審查": "審查 PR、找 bug、讓另一個模型挑錯、靜態分析。",
  "測試與驗收": "測試、形式化驗證、讓 AI 自我驗證或驗收成果。",
  "架構與重構": "程式碼結構、模組設計、重構與清理既有程式。",
  "AI 模型": "模型發布、評比、原理、推論效能，以及不同模型的用法比較。",
  "本機 AI": "在自己的電腦或裝置上跑模型，含硬體與記憶體需求。",
  "影音與語音": "生成或編輯圖片、影片、音樂與語音（TTS、語音複製）。",
  "UI 設計": "介面設計、設計系統、元件庫、圖解與視覺化。",
  "網站開發": "做網站、前端框架、網頁工具。",
  "知識管理": "筆記、第二大腦、知識庫、RAG、Obsidian、Notion。",
  "工具清單": "一次介紹多個工具或專案的清單型內容。",
  "課程與教學": "課程、教學、入門指南、學習地圖、科普解說。",
  "產業趨勢": "AI 新聞、日報週報、公司動態、產業評論。",
  "職涯與個人品牌": "職場、求職、經營社群與個人品牌。",
  "資安與隱私": "權限、沙箱隔離、個資保護、滲透測試與資安防禦。",
  "網路與部署": "網路連線、VPN、伺服器與雲端部署。",
  "心理與健康": "人的心理學、人際、身心健康；AI 的偏誤或附和問題不算。",
  "娛樂": "玩遊戲、聽音樂、看演出與活動本身；做遊戲的開發工具、遊戲周邊的設定工具不算。",
  "小工具": "桌面寵物、下載工具、趣味小程式這類單一用途的小工具。",
  "投資": "投資、交易、理財。",
  "瑪格麗特·諾爾絲": "箱箱The Box 所屬的台灣 VTuber 瑪格麗特·諾爾絲（Margaret North）的直播、精華與短片。",
  [OTHER_TAG]: "以上標籤都不合適時才用，是最後一道門檻；只能單獨使用，不能和其他標籤並列。",
};

/** 預設的卡片標籤（依分組的順序）。 */
export const CARD_TAGS: ReadonlySet<string> = new Set(CARD_TAG_GROUPS.flatMap(([, tags]) => tags));

/** 一個分類：名稱與給模型看的適用內容。 */
export interface TaxonomyCategory { name: string; hint: string }
/** 一個卡片標籤：名稱與選用說明（可以是空字串）。 */
export interface TaxonomyTag { name: string; guide: string }
/** 一組標籤（分組只是給人和模型看的排列，不寫進 Notion）。 */
export interface TaxonomyTagGroup { name: string; tags: TaxonomyTag[] }

/**
 * 分類樹。categories 是卡片的分類（不含固定的「待補資料」），依清單順序；tagGroups 是卡片標籤，一定含「其他」。
 */
export interface Taxonomy { categories: TaxonomyCategory[]; tagGroups: TaxonomyTagGroup[] }

/** 整個物件（含裡面的陣列與物件）都凍結：預設值被誤改時直接丟錯，不會悄悄影響之後的分類。 */
function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

/** 第一版的分類樹：就是上面的預設清單。InboxDO 還沒存過分類樹時用它。 */
export const DEFAULT_TAXONOMY: Taxonomy = deepFreeze({
  categories: CATEGORIES.filter(([name]) => name !== UNKNOWN_CATEGORY).map(([name, hint]) => ({ name, hint })),
  tagGroups: CARD_TAG_GROUPS.map(([name, tags]) => ({ name, tags: tags.map((tag) => ({ name: tag, guide: CARD_TAG_GUIDE[tag] ?? "" })) })),
});

/** 分類模型的清單（名稱、適用內容）：卡片的分類加上最後固定的「待補資料」。 */
export function classifyCategories(t: Taxonomy): Array<[name: string, hint: string]> {
  return [...t.categories.map((c): [string, string] => [c.name, c.hint]), [UNKNOWN_CATEGORY, CATEGORIES.at(-1)![1]]];
}

/** 卡片可以用的分類名稱（不含「待補資料」）。 */
export const cardCategoryNames = (t: Taxonomy): Set<string> => new Set(t.categories.map((c) => c.name));

/** 卡片可以用的標籤名稱（依分組的順序）。 */
export const cardTagNames = (t: Taxonomy): Set<string> => new Set(t.tagGroups.flatMap((g) => g.tags.map((tag) => tag.name)));

/** 選項名稱的檢查：空白、逗號（Notion 不接受）、不分大小寫的重複（Notion 的規則）。 */
function checkNames(kind: string, names: readonly string[], errors: string[]): void {
  const seen = new Set<string>();
  for (const name of names) {
    if (!name.trim()) {
      errors.push(`${kind}名稱不能空白`);
      continue;
    }
    if (/[,，]/u.test(name)) errors.push(`${kind}「${name}」的名稱不能有逗號`);
    const folded = name.trim().toLowerCase();
    if (seen.has(folded)) errors.push(`${kind}「${name}」重複`);
    seen.add(folded);
  }
}

/** 存進去之前的檢查；回傳給人看的錯誤（沒有錯誤時是空陣列）。 */
export function checkTaxonomy(t: Taxonomy): string[] {
  const errors: string[] = [];
  const categories = t.categories.map((c) => c.name);
  const tags = t.tagGroups.flatMap((g) => g.tags.map((tag) => tag.name));
  if (!categories.length) errors.push("至少要有一個分類");
  checkNames("分類", [...categories, ...(categories.includes(UNKNOWN_CATEGORY) ? [] : [UNKNOWN_CATEGORY])], errors);
  if (categories.includes(UNKNOWN_CATEGORY)) errors.push(`「${UNKNOWN_CATEGORY}」是固定的分類，不能加進清單`);
  checkNames("標籤", tags, errors);
  if (!tags.includes(OTHER_TAG)) errors.push(`標籤清單一定要有「${OTHER_TAG}」`);
  // 收件匣的「分類」欄還有「待補資料」，所以分類最多 99 個。
  if (categories.length + 1 > MAX_NOTION_OPTIONS) {
    errors.push(`分類加上「${UNKNOWN_CATEGORY}」共 ${categories.length + 1} 個，超過 Notion 的上限 ${MAX_NOTION_OPTIONS} 個`);
  }
  if (tags.length > MAX_NOTION_OPTIONS) errors.push(`標籤共 ${tags.length} 個，超過 Notion 的上限 ${MAX_NOTION_OPTIONS} 個`);
  return errors;
}

const isText = (v: unknown): v is string => typeof v === "string";

/** 讀存起來的 JSON；格式不對或沒通過 checkTaxonomy 時回 null（不猜、不補）。 */
export function parseTaxonomy(json: string): Taxonomy | null {
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch {
    return null;
  }
  const d = data as { categories?: unknown; tagGroups?: unknown } | null;
  if (!d || !Array.isArray(d.categories) || !Array.isArray(d.tagGroups)) return null;
  const categories: TaxonomyCategory[] = [];
  for (const c of d.categories as Array<Record<string, unknown> | null>) {
    if (!c || !isText(c.name) || !isText(c.hint)) return null;
    categories.push({ name: c.name, hint: c.hint });
  }
  const tagGroups: TaxonomyTagGroup[] = [];
  for (const g of d.tagGroups as Array<Record<string, unknown> | null>) {
    if (!g || !isText(g.name) || !Array.isArray(g.tags)) return null;
    const tags: TaxonomyTag[] = [];
    for (const tag of g.tags as Array<Record<string, unknown> | null>) {
      if (!tag || !isText(tag.name) || !isText(tag.guide)) return null;
      tags.push({ name: tag.name, guide: tag.guide });
    }
    tagGroups.push({ name: g.name, tags });
  }
  const t = { categories, tagGroups };
  return checkTaxonomy(t).length ? null : t;
}

/**
 * 對分類樹的一次修改（#133 第 2 步）：
 * - addCategory：before 是要插在哪個分類前面（例如「生活與其他」）；沒給或找不到時加在最後。
 * - addTag：group 是標籤分組；沒有這個分組時新增一組（放在「其他」所在的分組前面）。
 * - editCategory、editTag：改說明。
 * - renameCategory、renameTag：改名（2c）；說明、分組與位置不變。
 * - mergeCategory、mergeTag：把 name 併進 into（2c）；刪除分類就是合併到指定的分類（Q18）。
 * - deleteTag：拿掉標籤（2c）；只剩這個標籤的卡片改成「其他」（Q18）。
 * 「其他」是固定的最後一道門檻，不能改名、合併或刪除（可以把別的標籤併進「其他」）。
 */
export type TaxonomyEdit =
  | { kind: "addCategory"; name: string; hint: string; before?: string }
  | { kind: "addTag"; name: string; guide: string; group: string }
  | { kind: "editCategory"; name: string; hint: string }
  | { kind: "editTag"; name: string; guide: string }
  | { kind: "renameCategory" | "renameTag"; name: string; to: string }
  | { kind: "mergeCategory" | "mergeTag"; name: string; into: string }
  | { kind: "deleteTag"; name: string };

/** 改名、合併、刪除時每一頁要怎麼改：field 是哪一欄（分類或標籤），from 換成 to（null＝拿掉，只有刪除標籤）。 */
export interface Relabel { field: "category" | "tag"; from: string; to: string | null }

/**
 * 復原一次改名、合併或刪除時，分類樹要怎麼改回去（2c，Q22）：
 * 改名就改回原本的名稱；合併或刪除就把拿掉的分類或標籤（含說明）放回原本的位置。
 */
export type TaxonomyUndo =
  | { kind: "renameCategory" | "renameTag"; name: string; to: string }
  | { kind: "restoreCategory"; category: TaxonomyCategory; index: number }
  | { kind: "restoreTag"; tag: TaxonomyTag; group: string; index: number }
  /** 採用自動建議（#133 第 5 步）新增的分類或標籤：復原時拿掉。 */
  | { kind: "dropCategory"; name: string }
  | { kind: "dropTag"; name: string };

/**
 * 修改的結果：新的分類樹；要在 Notion 加上的選項（分類要加在收件匣與卡片資料庫，標籤只在卡片資料庫）；
 * 改名、合併、刪除還有每頁要怎麼改（relabel）與怎麼復原（undo）。
 */
export type TaxonomyEditResult =
  | { ok: true; taxonomy: Taxonomy; addedCategory?: string; addedTag?: string; relabel?: Relabel; undo?: TaxonomyUndo }
  | { ok: false; errors: string[] };

/** 說明（給模型看的一行）最多幾個字元：太長會讓每次分類的提示變貴，也超過 Notion 選項說明的長度。 */
export const MAX_HINT = 200;

const sameName = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/** 改名、合併、刪除會改到卡片，這幾種修改要在背景逐頁改 Notion（2c）。 */
export const RELABEL_KINDS: ReadonlySet<TaxonomyEdit["kind"]> =
  new Set(["renameCategory", "renameTag", "mergeCategory", "mergeTag", "deleteTag"]);

const copyOf = (t: Taxonomy): Taxonomy => ({
  categories: t.categories.map((c) => ({ ...c })),
  tagGroups: t.tagGroups.map((g) => ({ ...g, tags: g.tags.map((tag) => ({ ...tag })) })),
});

/** 套用一次修改（不改傳入的分類樹）；名稱與說明前後的空白會去掉，結果要通過 checkTaxonomy。 */
export function applyTaxonomyEdit(t: Taxonomy, edit: TaxonomyEdit): TaxonomyEditResult {
  const name = edit.name.trim();
  const note = (edit.kind === "addCategory" || edit.kind === "editCategory" ? edit.hint
    : edit.kind === "addTag" || edit.kind === "editTag" ? edit.guide : "").trim();
  if (note.length > MAX_HINT) return { ok: false, errors: [`說明最多 ${MAX_HINT} 個字，現在是 ${note.length} 個字`] };
  const { categories, tagGroups } = copyOf(t);
  const allTags = tagGroups.flatMap((g) => g.tags);
  const fail = (error: string): TaxonomyEditResult => ({ ok: false, errors: [error] });
  const fixedTag = `「${OTHER_TAG}」是固定的標籤，不能改名、合併或刪除`;
  let result: TaxonomyEditResult;
  switch (edit.kind) {
    case "addCategory": {
      if (categories.some((c) => sameName(c.name, name))) return fail(`已經有分類「${name}」`);
      const at = edit.before ? categories.findIndex((c) => c.name === edit.before) : -1;
      categories.splice(at < 0 ? categories.length : at, 0, { name, hint: note });
      result = { ok: true, taxonomy: { categories, tagGroups }, addedCategory: name };
      break;
    }
    case "addTag": {
      if (allTags.some((tag) => sameName(tag.name, name))) return fail(`已經有標籤「${name}」`);
      const groupName = edit.group.trim();
      if (!groupName) return fail("標籤分組不能空白");
      let group = tagGroups.find((g) => g.name === groupName);
      if (!group) {
        group = { name: groupName, tags: [] };
        const other = tagGroups.findIndex((g) => g.tags.some((tag) => tag.name === OTHER_TAG));
        tagGroups.splice(other < 0 ? tagGroups.length : other, 0, group);
      }
      group.tags.push({ name, guide: note });
      result = { ok: true, taxonomy: { categories, tagGroups }, addedTag: name };
      break;
    }
    case "editCategory": {
      const target = categories.find((c) => c.name === name);
      if (!target) return fail(`沒有分類「${name}」`);
      target.hint = note;
      result = { ok: true, taxonomy: { categories, tagGroups } };
      break;
    }
    case "editTag": {
      const target = allTags.find((tag) => tag.name === name);
      if (!target) return fail(`沒有標籤「${name}」`);
      target.guide = note;
      result = { ok: true, taxonomy: { categories, tagGroups } };
      break;
    }
    case "renameCategory":
    case "renameTag": {
      const isCategory = edit.kind === "renameCategory";
      const kind = isCategory ? "分類" : "標籤";
      const to = edit.to.trim();
      const list: Array<{ name: string }> = isCategory ? categories : allTags;
      const target = list.find((x) => x.name === name);
      if (!target) return fail(`沒有${kind}「${name}」`);
      if (!isCategory && name === OTHER_TAG) return fail(fixedTag);
      if (!to) return fail(`新的${kind}名稱不能空白`);
      // Notion 的選項名稱不分大小寫：只改大小寫時新增不了新選項，請在 Notion 畫面改（2d 會跟上）。
      if (sameName(name, to)) return fail(`只改大小寫或空白不能在這裡改，請在 Notion 畫面直接改選項名稱`);
      if (list.some((x) => sameName(x.name, to)) || (!isCategory && sameName(to, OTHER_TAG))) {
        return fail(`已經有${kind}「${to}」；要把兩個合在一起請用合併`);
      }
      target.name = to;
      result = { ok: true, taxonomy: { categories, tagGroups }, ...(isCategory ? { addedCategory: to } : { addedTag: to }),
        relabel: { field: isCategory ? "category" : "tag", from: name, to }, undo: { kind: edit.kind, name: to, to: name } };
      break;
    }
    case "mergeCategory": {
      const into = edit.into.trim();
      const index = categories.findIndex((c) => c.name === name);
      if (index < 0) return fail(`沒有分類「${name}」`);
      if (!categories.some((c) => c.name === into)) return fail(`沒有分類「${into}」`);
      if (into === name) return fail("不能合併到自己");
      const [removed] = categories.splice(index, 1);
      result = { ok: true, taxonomy: { categories, tagGroups }, relabel: { field: "category", from: name, to: into },
        undo: { kind: "restoreCategory", category: removed, index } };
      break;
    }
    case "mergeTag":
    case "deleteTag": {
      const into = edit.kind === "mergeTag" ? edit.into.trim() : null;
      if (name === OTHER_TAG) return fail(fixedTag);
      const group = tagGroups.find((g) => g.tags.some((tag) => tag.name === name));
      if (!group) return fail(`沒有標籤「${name}」`);
      if (into !== null && !allTags.some((tag) => tag.name === into)) return fail(`沒有標籤「${into}」`);
      if (into === name) return fail("不能合併到自己");
      const index = group.tags.findIndex((tag) => tag.name === name);
      const [removed] = group.tags.splice(index, 1);
      // 分組空了就拿掉（分組只是排列，復原時會重新建立）。
      const kept = tagGroups.filter((g) => g.tags.length);
      result = { ok: true, taxonomy: { categories, tagGroups: kept }, relabel: { field: "tag", from: name, to: into },
        undo: { kind: "restoreTag", tag: removed, group: group.name, index } };
      break;
    }
  }
  const errors = checkTaxonomy(result.taxonomy);
  return errors.length ? { ok: false, errors } : result;
}

/** 復原時把分類樹改回去（2c，Q22）；同名的分類或標籤已經存在（之後又改過）時不能復原，回傳原因。 */
export function applyTaxonomyUndo(t: Taxonomy, undo: TaxonomyUndo): TaxonomyEditResult {
  if (undo.kind === "dropCategory" || undo.kind === "dropTag") {
    const { categories, tagGroups } = copyOf(t);
    if (undo.kind === "dropCategory") {
      const index = categories.findIndex((c) => c.name === undo.name);
      if (index < 0) return { ok: false, errors: [`沒有分類「${undo.name}」，不能復原`] };
      categories.splice(index, 1);
      return { ok: true, taxonomy: { categories, tagGroups } };
    }
    const group = tagGroups.find((g) => g.tags.some((tag) => tag.name === undo.name));
    if (!group) return { ok: false, errors: [`沒有標籤「${undo.name}」，不能復原`] };
    group.tags = group.tags.filter((tag) => tag.name !== undo.name);
    return { ok: true, taxonomy: { categories, tagGroups: tagGroups.filter((g) => g.tags.length) } };
  }
  if (undo.kind !== "restoreCategory" && undo.kind !== "restoreTag") {
    const back = applyTaxonomyEdit(t, { kind: undo.kind, name: undo.name, to: undo.to });
    return back.ok ? { ok: true, taxonomy: back.taxonomy, ...(back.addedCategory ? { addedCategory: back.addedCategory } : {}),
      ...(back.addedTag ? { addedTag: back.addedTag } : {}) } : back;
  }
  const { categories, tagGroups } = copyOf(t);
  if (undo.kind === "restoreCategory") {
    const { name } = undo.category;
    if (categories.some((c) => sameName(c.name, name))) return { ok: false, errors: [`已經有分類「${name}」，不能復原`] };
    categories.splice(Math.min(undo.index, categories.length), 0, { ...undo.category });
    const errors = checkTaxonomy({ categories, tagGroups });
    return errors.length ? { ok: false, errors } : { ok: true, taxonomy: { categories, tagGroups }, addedCategory: name };
  }
  const { name } = undo.tag;
  if (tagGroups.some((g) => g.tags.some((tag) => sameName(tag.name, name)))) {
    return { ok: false, errors: [`已經有標籤「${name}」，不能復原`] };
  }
  let group = tagGroups.find((g) => g.name === undo.group);
  if (!group) {
    group = { name: undo.group, tags: [] };
    const other = tagGroups.findIndex((g) => g.tags.some((tag) => tag.name === OTHER_TAG));
    tagGroups.splice(other < 0 ? tagGroups.length : other, 0, group);
  }
  group.tags.splice(Math.min(undo.index, group.tags.length), 0, { ...undo.tag });
  const errors = checkTaxonomy({ categories, tagGroups });
  return errors.length ? { ok: false, errors } : { ok: true, taxonomy: { categories, tagGroups }, addedTag: name };
}

/**
 * 一頁的分類與標籤照 relabel 改完的樣子（2c）。沒有用到 from 的頁面不變。標籤去掉重複；
 * 「其他」只能單獨使用，所以和別的標籤並列時拿掉「其他」，一個都不剩時補上「其他」（Q18）。
 */
export function relabelValues(labels: { category: string; tags: string[] }, r: Relabel): { category: string; tags: string[] } {
  if (r.field === "category") return { category: labels.category === r.from && r.to ? r.to : labels.category, tags: [...labels.tags] };
  if (!labels.tags.includes(r.from)) return { category: labels.category, tags: [...labels.tags] };
  let tags = [...new Set(labels.tags.flatMap((tag) => tag === r.from ? (r.to ? [r.to] : []) : [tag]))];
  if (tags.length > 1) tags = tags.filter((tag) => tag !== OTHER_TAG);
  return { category: labels.category, tags: tags.length ? tags : [OTHER_TAG] };
}

/** 名稱最多幾個字元（Notion 沒寫上限；太長的名稱在 Telegram 與 Obsidian 都不好用）。 */
export const MAX_NAME = 40;

/** 檢查外部送來的修改（管理畫面的 JSON）；格式不對時回 null，不猜。 */
export function parseTaxonomyEdit(body: unknown): TaxonomyEdit | null {
  const b = body as Record<string, unknown> | null;
  if (!b || typeof b !== "object") return null;
  const text = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max;
  if (!text(b.name, MAX_NAME) || !b.name.trim()) return null;
  // 說明的長度上限由 applyTaxonomyEdit 給清楚的錯誤；這裡只擋離譜的大小。
  const note = (v: unknown): v is string => text(v, MAX_HINT * 4);
  switch (b.kind) {
    case "addCategory":
      if (!note(b.hint) || (b.before !== undefined && !text(b.before, MAX_NAME))) return null;
      return { kind: "addCategory", name: b.name, hint: b.hint, ...(b.before !== undefined ? { before: b.before } : {}) };
    case "addTag":
      return note(b.guide) && text(b.group, MAX_NAME) ? { kind: "addTag", name: b.name, guide: b.guide, group: b.group } : null;
    case "editCategory":
      return note(b.hint) ? { kind: "editCategory", name: b.name, hint: b.hint } : null;
    case "editTag":
      return note(b.guide) ? { kind: "editTag", name: b.name, guide: b.guide } : null;
    case "renameCategory":
    case "renameTag":
      return text(b.to, MAX_NAME) ? { kind: b.kind, name: b.name, to: b.to } : null;
    case "mergeCategory":
    case "mergeTag":
      return text(b.into, MAX_NAME) ? { kind: b.kind, name: b.name, into: b.into } : null;
    case "deleteTag":
      return { kind: "deleteTag", name: b.name };
    default:
      return null;
  }
}

/** 給管理畫面的分類樹：版本、清單，以及 Notion 選項的用量（分類欄還有「待補資料」，所以多算一個）。 */
export interface TaxonomyView {
  version: number | null;
  taxonomy: Taxonomy;
  usage: { categoryOptions: number; tagOptions: number; limit: number };
}

/**
 * 每個分類與標籤用了幾張卡片（#133 第 3 步，Q31）：用匯出到 Obsidian 時存下的卡片算（VaultDO；Gleaner 寫的立刻更新，直接在 Notion 改的最多晚 15 分鐘），
 * 不用向 Notion 讀。at 是匯出最後一次掃描 Notion 的時間（秒），還沒掃描過是 null。
 */
export interface LabelCounts { cards: number; categories: Record<string, number>; tags: Record<string, number>; at: number | null }

/** 算每個分類與標籤的卡片張數（同一張卡片的重複標籤只算一次）。 */
export function countLabels(cards: Iterable<{ category: string; tags: readonly string[] }>, at: number | null): LabelCounts {
  const out: LabelCounts = { cards: 0, categories: {}, tags: {}, at };
  for (const card of cards) {
    out.cards += 1;
    if (card.category) out.categories[card.category] = (out.categories[card.category] ?? 0) + 1;
    for (const tag of new Set(card.tags)) out.tags[tag] = (out.tags[tag] ?? 0) + 1;
  }
  return out;
}

export function taxonomyView(t: Taxonomy, version: number | null): TaxonomyView {
  return { version, taxonomy: t, usage: { categoryOptions: t.categories.length + 1, tagOptions: cardTagNames(t).size, limit: MAX_NOTION_OPTIONS } };
}

/**
 * 用 Notion 卡片資料庫「分類」「標籤」欄的選項名稱組出分類樹（本機 /gleaner-organize 用，#133 Q15，2026-12-10 使用者同意）：
 * 第 4 步的 MCP 做好之前，本機讀不到 InboxDO 存的分類樹，改讀 Notion 的選項。說明與分組沿用預設值；
 * 預設值沒有的分類沒有說明，沒有的標籤放在「新增的標籤」分組、沒有選用說明。「待補資料」不算卡片的分類。
 */
export function taxonomyFromOptions(options: { categories: readonly string[]; tags: readonly string[] }): Taxonomy | { errors: string[] } {
  const hints = new Map(DEFAULT_TAXONOMY.categories.map((c) => [c.name, c.hint]));
  const categories = options.categories.filter((name) => name !== UNKNOWN_CATEGORY).map((name) => ({ name, hint: hints.get(name) ?? "" }));
  const present = new Set(options.tags);
  const known = cardTagNames(DEFAULT_TAXONOMY);
  const tagGroups = DEFAULT_TAXONOMY.tagGroups
    .map((g) => ({ name: g.name, tags: g.tags.filter((t) => present.has(t.name)).map((t) => ({ ...t })) }))
    .filter((g) => g.tags.length);
  const extra = options.tags.filter((name) => !known.has(name)).map((name) => ({ name, guide: "" }));
  if (extra.length) {
    const other = tagGroups.findIndex((g) => g.tags.some((t) => t.name === OTHER_TAG));
    tagGroups.splice(other < 0 ? tagGroups.length : other, 0, { name: "新增的標籤", tags: extra });
  }
  const t = { categories, tagGroups };
  const errors = checkTaxonomy(t);
  return errors.length ? { errors } : t;
}

/**
 * 採用自動建議（#133 第 5 步 Q43）時一頁要怎麼改：分類是「還是當初建議時的分類（expect）才改成新分類」
 * （之後被改過的不動）；標籤是加上新標籤，原本只有「其他」時拿掉「其他」。
 */
export function adoptValues(labels: { category: string; tags: string[] }, field: "category" | "tag", to: string,
  expect: string | null): { category: string; tags: string[] } {
  if (field === "category") {
    return { category: expect !== null && labels.category === expect ? to : labels.category, tags: [...labels.tags] };
  }
  if (labels.tags.includes(to)) return { category: labels.category, tags: [...labels.tags] };
  return { category: labels.category, tags: [...labels.tags.filter((tag) => tag !== OTHER_TAG), to] };
}
