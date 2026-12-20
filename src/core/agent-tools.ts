// 遠端 MCP 給本機 Agent 的工具（#133 第 4 步 Q45）：讀分類樹、列出某分類或標籤的卡片、提出修改、查提案狀態、
// 重抓卡片原文（reread_card），以及提出清掉來源的「已復原」紀錄（clear_undo，#216）。
// find_cards、get_card、get_status（2026-12-19，storage-alternatives 第 1 步）：不經過 Notion 找卡片、讀卡片、看狀態，
// 讀的都是 Worker 匯出時存下的卡片（VaultDO），讓 Agent 少用 Notion MCP 的查詢額度。
// Agent 的修改一律先給使用者同意（#133 已決定 3）：propose_change 只建立「待同意」的提案，使用者在 Telegram 或
// 管理畫面按「同意」才套用，套用時再檢查一次。
import { type CardReread, MAX_REREAD_URLS } from "./card-reread.ts";
import { FIND_LIMIT, FIND_QUERY_MAX, FIND_WEAK_SCORE } from "./find.ts";
import { type McpServer, type McpTool, type ToolOutput, ToolError } from "./mcp.ts";
import type { FoundSection } from "./vectors.ts";
import { MAX_HINT, MAX_NAME, type TaxonomyEdit, parseTaxonomyEdit } from "./taxonomy.ts";

/** 清掉來源的「已復原」紀錄（#216）：key 是來源 Key，title 是被復原的卡片標題（給使用者看）。 */
export interface ClearUndoEdit { kind: "clearUndo"; key: string; title: string }
/** 提案的內容：分類樹修改，或清掉「已復原」紀錄。 */
export type AgentEdit = TaxonomyEdit | ClearUndoEdit;
/** clear_undo 用來找來源的參數：來源 Key 或分享的網址，給一個就好。 */
export interface SourceRef { key?: string; url?: string }
/** 來源 Key 與網址最多幾個字元。 */
const MAX_REF = 2000;

/** 提案理由最多幾個字元（Telegram 通知與管理畫面顯示）。 */
export const MAX_REASON = 300;
/** list_cards 一次最多幾張。 */
export const MAX_CARD_PAGE = 200;
const DEFAULT_CARD_PAGE = 50;

/** get_taxonomy 的結果：分類樹加上每項的卡片張數（cards 是 null＝還讀不到張數）。 */
export interface AgentTaxonomy {
  version: number | null;
  categories: Array<{ name: string; hint: string; cards: number | null }>;
  tagGroups: Array<{ name: string; tags: Array<{ name: string; guide: string; cards: number | null }> }>;
  usage: { categoryOptions: number; tagOptions: number; limit: number };
  /** 卡片張數依據的是哪個時間的匯出（ISO 字串）；還沒匯出過是 null。 */
  countsAt: string | null;
  pendingProposals: number;
}

export interface AgentCard { title: string; url: string; category: string; tags: string[] }
export interface AgentCards { total: number; offset: number; cards: AgentCard[]; countsAt: string | null }

/** find_cards 一次最多幾張。 */
export const MAX_FIND = 20;
/** get_card 回傳的內文上限（字元）。 */
export const MAX_CARD_BODY = 30_000;

/** find_cards 的結果：score 是向量相似度（null：只用關鍵字找到的），keyword 是標題或內文命中查詢的詞；weak 是第一名也不太像
 * （同 /find 的提示）；keywordOnly 是 Workers AI 不能用、這次只用關鍵字找；sourceUrl 是原文網址，sections 是併入的小節裡符合查詢的（#267）。 */
export interface AgentFound { cards: Array<AgentCard & { score: number | null; keyword: boolean; sourceUrl: string | null; sections: FoundSection[] }>; weak: boolean; keywordOnly?: boolean }
/** get_card 的結果：最後一次匯出時的卡片（Markdown 內文，不含逐字稿）。 */
export interface AgentCardBody extends AgentCard {
  urls: string[];
  created: string;
  updated: string;
  body: string;
  truncated: boolean;
  /** 這份內容是哪次掃描匯出的（ISO 字串）。 */
  exportedAt: string | null;
}

/** Notion 頁面 ID（有沒有連字號都可以）→ list_cards 等工具回傳的網址。 */
export const notionUrl = (id: string): string => `https://www.notion.so/${id.replace(/-/gu, "")}`;

/** /find 同樣的判斷：第一名相似度偏低、也沒有命中關鍵字。 */
export const weakFind = (cards: Array<{ score: number | null; keyword?: boolean }>): boolean =>
  !cards.length || ((cards[0].score ?? 0) < FIND_WEAK_SCORE && !cards[0].keyword);

export type ProposalState = "pending" | "approved" | "applied" | "rejected" | "failed";
export interface ProposalStatus {
  id: number;
  change: string;
  reason: string;
  state: ProposalState;
  /** 套用的結果或失敗原因。 */
  message: string | null;
  /** 提出的時間（ISO 字串）。 */
  at: string;
}

/** 工具背後的資料（InboxDO）。cards 讀不到卡片（沒有 Obsidian 同步）時回 null。 */
export interface AgentBackend {
  taxonomy(): Promise<AgentTaxonomy>;
  cards(field: "category" | "tag", name: string, limit: number, offset: number): Promise<AgentCards | null>;
  /** 建立待同意的提案；修改套不上目前的分類樹時回錯誤訊息。 */
  propose(edit: TaxonomyEdit, reason: string, client: string): Promise<{ ok: true; proposal: ProposalStatus } | { ok: false; error: string }>;
  proposal(id: number): Promise<ProposalStatus | null>;
  /** clear_undo：建立待同意的「清掉已復原紀錄」提案；找不到來源或它沒被復原時回錯誤訊息。 */
  clearUndo(ref: SourceRef, reason: string, client: string): Promise<{ ok: true; proposal: ProposalStatus } | { ok: false; error: string }>;
  /** reread_card：卡片內容與重抓的原文；卡片不存在時 card 是 null，卡片資料庫沒設定時回錯誤說明。 */
  reread(page: string, from: number): Promise<{ card: CardReread | null } | { error: string }>;
  /** find_cards：和 Telegram /find 相同的排名；匯出沒開或 Workers AI 不能用時回錯誤說明。 */
  find(query: string, limit: number): Promise<AgentFound | { error: string }>;
  /** get_card：匯出的卡片；卡片不存在或還沒匯出時 card 是 null，匯出沒開時回錯誤說明。 */
  card(page: string): Promise<{ card: AgentCardBody | null } | { error: string }>;
  /** get_status：和 Telegram /status 相同的文字。 */
  status(): Promise<string>;
}

/** 提案狀態給人（與模型）看的說明。 */
export const PROPOSAL_STATE_TEXT: Record<ProposalState, string> = {
  pending: "等使用者同意",
  approved: "使用者已同意，正在套用",
  applied: "已套用",
  rejected: "使用者拒絕了",
  failed: "套用失敗",
};

/** 一項修改給人看的說明（Telegram 通知、管理畫面、get_proposal）。 */
export function changeText(edit: AgentEdit): string {
  if (edit.kind === "clearUndo") {
    return `清掉${edit.title ? `〈${edit.title}〉` : "這個來源"}的「已復原」紀錄：收件匣頁面還在就改回「待整理」並整理成卡片；已經整理掉的話，之後同一個網址再分享會照常併進卡片`;
  }
  const n = edit.name.trim();
  switch (edit.kind) {
    case "addCategory": return `新增分類「${n}」：${edit.hint.trim() || "（沒有說明）"}${edit.before ? `（放在「${edit.before.trim()}」前面）` : ""}`;
    case "addTag": return `新增標籤「${n}」到「${edit.group.trim()}」群組：${edit.guide.trim() || "（沒有說明）"}`;
    case "editCategory": return `把分類「${n}」的說明改成：${edit.hint.trim() || "（空白）"}`;
    case "editTag": return `把標籤「${n}」的說明改成：${edit.guide.trim() || "（空白）"}`;
    case "renameCategory": return `把分類「${n}」改名為「${edit.to.trim()}」`;
    case "renameTag": return `把標籤「${n}」改名為「${edit.to.trim()}」`;
    case "mergeCategory": return `把分類「${n}」併入「${edit.into.trim()}」`;
    case "mergeTag": return `把標籤「${n}」併入「${edit.into.trim()}」`;
    case "deleteTag": return `刪除標籤「${n}」`;
  }
}

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

export const AGENT_TOOLS: readonly McpTool[] = [
  {
    name: "get_taxonomy",
    title: "讀取分類樹",
    description: "Read Gleaner's current taxonomy: every card category (with its hint), every tag grouped (with its guide), "
      + "how many cards use each one, Notion option usage against the 100-option limit, and how many change proposals "
      + "are waiting for the user. Read this before proposing any change.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: READ_ONLY,
  },
  {
    name: "list_cards",
    title: "列出某分類或標籤的卡片",
    description: "List the cards (title, Notion URL, category, tags) that use one category or one tag. Give exactly one of "
      + "`category` or `tag`. Counts come from Gleaner's own copy of the cards: cards Gleaner writes show up at once, edits made directly in Notion within about 15 minutes.",
    inputSchema: {
      type: "object",
      properties: {
        category: { type: "string", maxLength: MAX_NAME, description: "Category name, exactly as get_taxonomy returns it." },
        tag: { type: "string", maxLength: MAX_NAME, description: "Tag name, exactly as get_taxonomy returns it." },
        limit: { type: "integer", minimum: 1, maximum: MAX_CARD_PAGE, default: DEFAULT_CARD_PAGE },
        offset: { type: "integer", minimum: 0, default: 0 },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "propose_change",
    title: "提出分類樹修改",
    description: "Propose ONE change to the taxonomy. Nothing changes yet: the user gets a Telegram message and approves or "
      + "rejects it there or in Gleaner's admin screen; on approval Gleaner applies it (renames, merges and deletes relabel "
      + "every affected card in the background and can be undone). Use get_proposal to follow it. Kinds and their fields: "
      + "addCategory(name, hint, before?), addTag(name, guide, group), editCategory(name, hint), editTag(name, guide), "
      + "renameCategory(name, to), renameTag(name, to), mergeCategory(name, into), mergeTag(name, into), deleteTag(name). "
      + "Keep concepts broad: prefer reusing or merging over adding narrow categories or tags. Write names, hints and the "
      + "reason in Traditional Chinese (Taiwan), like the existing taxonomy.",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["addCategory", "addTag", "editCategory", "editTag", "renameCategory", "renameTag",
          "mergeCategory", "mergeTag", "deleteTag"] },
        name: { type: "string", maxLength: MAX_NAME, description: "The category or tag to add or change." },
        to: { type: "string", maxLength: MAX_NAME, description: "New name (rename)." },
        into: { type: "string", maxLength: MAX_NAME, description: "Existing category or tag to merge into (merge)." },
        hint: { type: "string", maxLength: MAX_HINT, description: "What belongs in the category (addCategory, editCategory)." },
        guide: { type: "string", maxLength: MAX_HINT, description: "When to use the tag (addTag, editTag)." },
        group: { type: "string", maxLength: MAX_NAME, description: "Tag group for a new tag (addTag)." },
        before: { type: "string", maxLength: MAX_NAME, description: "Put the new category before this one (optional)." },
        reason: { type: "string", maxLength: MAX_REASON, description: "Why, shown to the user when they decide." },
      },
      required: ["kind", "name", "reason"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "get_proposal",
    title: "查詢提案狀態",
    description: "Check one proposal made with propose_change: waiting for the user, approved and being applied, applied, "
      + "rejected, or failed (with the reason).",
    inputSchema: {
      type: "object",
      properties: { id: { type: "integer", minimum: 1 } },
      required: ["id"],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "reread_card",
    title: "重抓卡片原文",
    description: "Read one card and fetch its source links again, the same way Gleaner reads a new share (the site, then Exa "
      + "when the site refuses; YouTube captions and full Threads posts through Exa). Returns the card's title, category, "
      + "tags, body (Markdown), the transcripts stored on the card, and the text read from each link. Use it before "
      + "rewriting an old card: the card is a lossy summary, the source is not. Changes nothing, but Exa reads cost money "
      + `(about US$0.001 a page), so call it once per card. At most ${MAX_REREAD_URLS} links per call; when nextFrom is `
      + "returned, call again with from = nextFrom for the rest.",
    inputSchema: {
      type: "object",
      properties: {
        card: { type: "string", maxLength: 300, description: "The card's Notion URL (as list_cards returns it) or page ID." },
        from: { type: "integer", minimum: 0, default: 0, description: "Index of the first source link to fetch." },
      },
      required: ["card"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "find_cards",
    title: "用一句話找卡片",
    description: "Find cards by meaning, the same ranking as the Telegram /find command: a bge-m3 vector of the card's title, "
      + "summary and key points, mixed with keyword matches in the title and that text. Sections merged "
      + "into a topic card are searched too, by their title, summary, points and details. It does not search the details of other "
      + "cards, transcripts or sources. Returns title, Notion URL (url; pass it to get_card), the original link (sourceUrl, null for "
      + "media shares), category, tags, vector similarity (score), whether a keyword matched, and up to 3 matching sections with "
      + "their original link (null when it cannot be determined). weak: true means even the first card is not very similar, so there may be no card on this topic. "
      + "Each call uses one small Workers AI embedding (well under 1 Neuron). Cards are searchable as soon as Gleaner has organized them. "
      + "keywordOnly: true means Workers AI is unavailable and only keyword matches were searched (score is null).",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", maxLength: FIND_QUERY_MAX, description: "What the card is about, in any language." },
        limit: { type: "integer", minimum: 1, maximum: MAX_FIND, default: FIND_LIMIT },
      },
      required: ["query"],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "get_card",
    title: "讀取卡片內容",
    description: "Read one card from Gleaner's own copy (updated as soon as Gleaner writes the card; edits made directly in Notion take about 15 minutes), without Notion: title, category, tags, "
      + "source URLs, created and updated dates, and the Markdown body (summary, key points, details, sources). Transcripts "
      + `and screen descriptions are not included; use reread_card for those and for the source text. Bodies over ${MAX_CARD_BODY} `
      + "characters are cut (truncated: true).",
    inputSchema: {
      type: "object",
      properties: {
        card: { type: "string", maxLength: 300, description: "The card's Notion URL (as list_cards or find_cards returns it) or page ID." },
      },
      required: ["card"],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "get_status",
    title: "查看 Gleaner 狀態",
    description: "Gleaner's status, the same text as the Telegram /status command: inbox (received, written, waiting), "
      + "classification and organizing, Notion connection, card export to Obsidian, usage this month, and the Worker version. "
      + "Checks the Notion connection once.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: READ_ONLY,
  },
  {
    name: "clear_undo",
    title: "清掉來源的「已復原」紀錄",
    description: "Propose clearing Gleaner's 'undone' record for one source. When the user presses Undo on an auto-organized "
      + "reply, Gleaner remembers the source as undone and stops auto-organizing it (its inbox page gets Status 不自動整理). "
      + "After you organize such a page into a card yourself (for example the user pressed Undo by mistake), call this so "
      + "later shares of the same link merge into that card automatically. Give `key` (the inbox page's Key property) or "
      + "`url` (the shared link). Nothing changes yet: the user approves or rejects it in Telegram or the admin screen; "
      + "follow it with get_proposal and tell the user to approve. Write the reason in Traditional Chinese (Taiwan).",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", maxLength: MAX_REF, description: "The source Key (the inbox page's Key property)." },
        url: { type: "string", maxLength: MAX_REF, description: "The shared link, if you do not have the Key." },
        reason: { type: "string", maxLength: MAX_REASON, description: "Why, shown to the user when they decide." },
      },
      required: ["reason"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
];

/** Notion 頁面網址或 ID（有沒有連字號都可以）→ 32 位小寫十六進位 ID；認不出來時 null。 */
export function cardPageId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const hex = value.trim().split(/[?#]/u)[0].replace(/-/gu, "").match(/([0-9a-f]{32})$/iu);
  return hex ? hex[1].toLowerCase() : null;
}

export const AGENT_INSTRUCTIONS = "Gleaner files the links the user shares on Telegram into Notion cards. These tools find and "
  + "read cards (find_cards, get_card, list_cards), show Gleaner's status (get_status), read the taxonomy (card categories "
  + "and tags) and let you propose changes. Prefer these over the Notion connector for reading cards. Every change needs the "
  + "user's approval: propose_change only creates a proposal. Read get_taxonomy first; propose broad, reusable concepts.";

const intArg = (v: unknown, min: number, max: number, fallback: number): number => {
  if (v === undefined) return fallback;
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min || v > max) throw new ToolError(`must be an integer from ${min} to ${max}`);
  return v;
};

const json = (data: Record<string, unknown>): ToolOutput => ({ text: JSON.stringify(data, null, 1), data });

/** 解析 propose_change 的參數；不對時丟 ToolError 說明原因。 */
export function parseProposal(args: Record<string, unknown>): { edit: TaxonomyEdit; reason: string } {
  const reason = typeof args.reason === "string" ? args.reason.replace(/\s+/gu, " ").trim() : "";
  if (!reason) throw new ToolError("reason is required: explain to the user why this change helps");
  if (reason.length > MAX_REASON) throw new ToolError(`reason is limited to ${MAX_REASON} characters`);
  // 新增標籤沒給群組時不猜，請 Agent 從現有群組挑一個。
  if (args.kind === "addTag" && typeof args.group !== "string") {
    throw new ToolError("addTag needs group: one of the tag groups get_taxonomy returns");
  }
  const { reason: _, ...rest } = args;
  const edit = parseTaxonomyEdit({ hint: "", guide: "", ...rest });
  if (!edit) {
    throw new ToolError("Invalid change. Check kind and the fields it needs (see the tool description); names are "
      + `1-${MAX_NAME} characters.`);
  }
  return { edit, reason };
}

/** 解析 clear_undo 的參數；不對時丟 ToolError 說明原因。 */
export function parseClearUndo(args: Record<string, unknown>): { ref: SourceRef; reason: string } {
  const reason = typeof args.reason === "string" ? args.reason.replace(/\s+/gu, " ").trim() : "";
  if (!reason) throw new ToolError("reason is required: explain to the user why the record should be cleared");
  if (reason.length > MAX_REASON) throw new ToolError(`reason is limited to ${MAX_REASON} characters`);
  const text = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  const key = text(args.key);
  const url = text(args.url);
  if (!key === !url) throw new ToolError("give exactly one of key or url");
  if ((key ?? url)!.length > MAX_REF) throw new ToolError(`key and url are limited to ${MAX_REF} characters`);
  return { ref: key ? { key } : { url }, reason };
}

/** 組出 MCP 伺服器：client 是這次連線的程式名稱（登入時記下）。 */
export function agentServer(backend: AgentBackend, client: string, version: string): McpServer {
  return {
    info: { name: "gleaner", version },
    instructions: AGENT_INSTRUCTIONS,
    tools: AGENT_TOOLS,
    async call(name, args) {
      switch (name) {
        case "get_taxonomy":
          return json({ ...await backend.taxonomy() });
        case "list_cards": {
          const { category, tag } = args;
          const field = typeof category === "string" ? "category" : typeof tag === "string" ? "tag" : null;
          if (!field || (category !== undefined && tag !== undefined)) throw new ToolError("give exactly one of category or tag");
          const label = (field === "category" ? category : tag) as string;
          const got = await backend.cards(field, label, intArg(args.limit, 1, MAX_CARD_PAGE, DEFAULT_CARD_PAGE),
            intArg(args.offset, 0, 1_000_000, 0));
          if (!got) throw new ToolError("Card lists are not available: Gleaner's Obsidian export is off or has not run yet.");
          return json({ ...got });
        }
        case "propose_change": {
          const { edit, reason } = parseProposal(args);
          const result = await backend.propose(edit, reason, client);
          if (!result.ok) throw new ToolError(result.error);
          return json({ ...result.proposal, note: "Waiting for the user's approval in Telegram or the admin screen. "
            + "Check later with get_proposal." });
        }
        case "clear_undo": {
          const { ref, reason } = parseClearUndo(args);
          const result = await backend.clearUndo(ref, reason, client);
          if (!result.ok) throw new ToolError(result.error);
          return json({ ...result.proposal, note: "Waiting for the user's approval in Telegram or the admin screen. "
            + "Tell the user to approve it, then check with get_proposal." });
        }
        case "get_proposal": {
          const id = intArg(args.id, 1, Number.MAX_SAFE_INTEGER, 0);
          const got = await backend.proposal(id);
          if (!got) throw new ToolError(`No proposal ${id}`);
          return json({ ...got });
        }
        case "find_cards": {
          const query = typeof args.query === "string" ? args.query.replace(/\s+/gu, " ").trim() : "";
          if (!query) throw new ToolError("query is required: describe the card in a few words");
          if (query.length > FIND_QUERY_MAX) throw new ToolError(`query is limited to ${FIND_QUERY_MAX} characters`);
          const got = await backend.find(query, intArg(args.limit, 1, MAX_FIND, FIND_LIMIT));
          if ("error" in got) throw new ToolError(got.error);
          return json({ ...got });
        }
        case "get_card": {
          const page = cardPageId(args.card);
          if (!page) throw new ToolError("card must be a Notion page URL or ID, as list_cards returns it");
          const got = await backend.card(page);
          if ("error" in got) throw new ToolError(got.error);
          if (!got.card) throw new ToolError("No such card: it was deleted, or it was added directly in Notion and has not been copied yet (about 15 minutes).");
          return json({ ...got.card });
        }
        case "get_status": {
          const text = await backend.status();
          return { text, data: { text } };
        }
        case "reread_card": {
          const page = cardPageId(args.card);
          if (!page) throw new ToolError("card must be a Notion page URL or ID, as list_cards returns it");
          const got = await backend.reread(page, intArg(args.from, 0, 1000, 0));
          if ("error" in got) throw new ToolError(got.error);
          if (!got.card) throw new ToolError("No such card: it was deleted or moved to the trash.");
          return json({ ...got.card });
        }
        default:
          throw new ToolError(`Unknown tool ${name}`);
      }
    },
  };
}
