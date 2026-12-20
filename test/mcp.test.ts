// 遠端 MCP（#133 第 4 步，Q45～Q50）：協定處理（2026-07-28 與舊版 initialize）、9 個工具的參數、
// OAuth 登入（Telegram「允許」）、提案的同意與套用、管理畫面的提案與「已連線的 Agent」。
// 全部在本機 workerd 執行，Telegram 與 Notion 用假的，不連外部服務；OAuth 的資料存在本機模擬的 KV。
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { AGENT_TOOLS, type AgentBackend, agentServer, cardPageId, changeText, parseClearUndo, parseProposal }
  from "../src/core/agent-tools.ts";
import { parseCommandPress } from "../src/core/command-buttons.ts";
import { type McpHttpRequest, MODERN_VERSION, RPC, ToolError, handleMcp } from "../src/core/mcp.ts";
import type { InboxDO } from "../src/inbox-do.ts";
import { LOGIN_SECONDS } from "../src/inbox/agent-access.ts";
import { GRANT_CHECK_DELAY, checkGrant, grantIdOf, grantTag } from "../src/core/mcp-grant.ts";

const OWNER = 42;
const ORIGIN = "http://localhost";

// ── 協定 ─────────────────────────────────────────────

const backend = (over: Partial<AgentBackend> = {}): AgentBackend => ({
  taxonomy: async () => ({ version: 3, categories: [{ name: "VTuber", hint: "h", cards: 2 }], tagGroups: [], usage: { categoryOptions: 2,
    tagOptions: 0, limit: 100 }, countsAt: null, pendingProposals: 0 }),
  cards: async () => null,
  propose: async (edit, reason) => ({ ok: true, proposal: { id: 7, change: changeText(edit), reason, state: "pending", message: null,
    at: "2026-12-11T00:00:00.000Z" } }),
  proposal: async () => null,
  reread: async () => ({ card: null }),
  clearUndo: async (_ref, reason) => ({ ok: true, proposal: { id: 8, change: "清掉", reason, state: "pending", message: null,
    at: "2026-12-11T00:00:00.000Z" } }),
  find: async () => ({ error: "off" }),
  card: async () => ({ card: null }),
  status: async () => "Gleaner 狀態",
  ...over,
});
const server = agentServer(backend(), "Claude Code", "1.0.0");

const meta = { "io.modelcontextprotocol/protocolVersion": MODERN_VERSION, "io.modelcontextprotocol/clientCapabilities": {} };
function req(body: unknown, headers: Record<string, string> = {}, method = "POST"): McpHttpRequest {
  const h = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return { method, header: (n) => h.get(n) ?? null, body: typeof body === "string" ? body : JSON.stringify(body), selfOrigin: ORIGIN };
}
/** 2026-07-28 的請求：標頭與 _meta 都帶齊。 */
const modern = (method: string, params: Record<string, unknown> = {}, extra: Record<string, string> = {}) => req(
  { jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: meta } },
  { "MCP-Protocol-Version": MODERN_VERSION, "Mcp-Method": method, ...(typeof params.name === "string" ? { "Mcp-Name": params.name } : {}),
    ...extra });

describe("協定（core/mcp.ts）", () => {
  it("舊版 initialize：照客戶端要的版本回，附工具能力與說明；通知回 202", async () => {
    const out = await handleMcp(req({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }), server);
    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({ id: 1, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} },
      serverInfo: { name: "gleaner" } } });
    const unknown = await handleMcp(req({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "2099-01-01" } }), server);
    expect((unknown.body as { result: { protocolVersion: string } }).result.protocolVersion).toBe("2025-11-25");
    expect((await handleMcp(req({ jsonrpc: "2.0", method: "notifications/initialized" }), server)).status).toBe(202);
    const list = await handleMcp(req({ jsonrpc: "2.0", id: 3, method: "tools/list" }, { "MCP-Protocol-Version": "2025-06-18" }), server);
    expect((list.body as { result: { tools: unknown[]; resultType?: string } }).result.tools).toHaveLength(9);
    expect((list.body as { result: { resultType?: string } }).result.resultType).toBeUndefined();
  });

  it("2026-07-28：server/discover 與 tools/list 帶 resultType 與 serverInfo", async () => {
    const out = await handleMcp(modern("server/discover"), server);
    expect(out.body).toMatchObject({ result: { resultType: "complete", supportedVersions: expect.arrayContaining([MODERN_VERSION]),
      capabilities: { tools: {} }, _meta: { "io.modelcontextprotocol/serverInfo": { name: "gleaner", version: "1.0.0" } } } });
    const list = await handleMcp(modern("tools/list"), server);
    expect((list.body as { result: { tools: Array<{ name: string }> } }).result.tools.map((t) => t.name))
      .toEqual(["get_taxonomy", "list_cards", "propose_change", "get_proposal", "reread_card", "find_cards", "get_card", "get_status", "clear_undo"]);
  });

  it("2026-07-28：標頭和本文不一致回 400（-32020）；不支援的版本回 -32022 並列出支援的版本；缺能力回 -32602", async () => {
    const mismatch = await handleMcp(modern("tools/list", {}, { "Mcp-Method": "tools/call" }), server);
    expect(mismatch.status).toBe(400);
    expect((mismatch.body as { error: { code: number } }).error.code).toBe(RPC.headerMismatch);
    const name = await handleMcp(modern("tools/call", { name: "get_taxonomy", arguments: {} }, { "Mcp-Name": "list_cards" }), server);
    expect((name.body as { error: { code: number } }).error.code).toBe(RPC.headerMismatch);
    const version = await handleMcp(req({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { "MCP-Protocol-Version": "1999-01-01" }), server);
    expect(version.status).toBe(400);
    expect(version.body).toMatchObject({ error: { code: RPC.unsupportedVersion, data: { requested: "1999-01-01" } } });
    const caps = await handleMcp(req({ jsonrpc: "2.0", id: 1, method: "tools/list",
      params: { _meta: { "io.modelcontextprotocol/protocolVersion": MODERN_VERSION } } },
    { "MCP-Protocol-Version": MODERN_VERSION, "Mcp-Method": "tools/list" }), server);
    expect((caps.body as { error: { code: number } }).error.code).toBe(RPC.invalidParams);
  });

  it("不認得的方法：新版回 404、舊版回 200；GET 回 405；其他網站的 Origin 回 403；壞 JSON 與批次回 400", async () => {
    expect((await handleMcp(modern("resources/list"), server)).status).toBe(404);
    const legacy = await handleMcp(req({ jsonrpc: "2.0", id: 1, method: "resources/list" }), server);
    expect(legacy.status).toBe(200);
    expect((legacy.body as { error: { code: number } }).error.code).toBe(RPC.methodNotFound);
    expect((await handleMcp(req("", {}, "GET"), server)).status).toBe(405);
    expect((await handleMcp(req({ jsonrpc: "2.0", id: 1, method: "ping" }, { Origin: "https://evil.example" }), server)).status).toBe(403);
    expect((await handleMcp(req({ jsonrpc: "2.0", id: 1, method: "ping" }, { Origin: ORIGIN }), server)).status).toBe(200);
    expect((await handleMcp(req("{"), server)).status).toBe(400);
    expect((await handleMcp(req([{ jsonrpc: "2.0", id: 1, method: "ping" }]), server)).status).toBe(400);
  });

  it("工具用法錯誤回 isError 的結果（模型看得到原因）；不認得的工具回 -32602", async () => {
    const call = (name: string, args: unknown) => handleMcp(req({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }), server);
    const bad = await call("list_cards", { category: "A", tag: "B" });
    expect(bad.body).toMatchObject({ result: { isError: true, content: [{ type: "text", text: "give exactly one of category or tag" }] } });
    const none = await call("list_cards", { category: "VTuber" });
    expect((none.body as { result: { isError: boolean } }).result.isError).toBe(true);
    expect((await call("nope", {})).body).toMatchObject({ error: { code: RPC.invalidParams } });
    const ok = await call("get_taxonomy", {});
    expect(ok.body).toMatchObject({ result: { isError: false, structuredContent: { version: 3 } } });
  });
});

describe("工具的參數（core/agent-tools.ts）", () => {
  it("提案要有理由；種類與欄位要對；新增標籤要給群組", () => {
    expect(() => parseProposal({ kind: "renameTag", name: "A", to: "B" })).toThrow(ToolError);
    expect(() => parseProposal({ kind: "renameTag", name: "A", to: "B", reason: "x".repeat(301) })).toThrow(/300/u);
    expect(() => parseProposal({ kind: "renameTag", name: "A", reason: "r" })).toThrow(/Invalid change/u);
    expect(() => parseProposal({ kind: "addTag", name: "寵物", reason: "r" })).toThrow(/group/u);
    expect(parseProposal({ kind: "mergeTag", name: "A", into: "B", reason: " 太 像 " })).toEqual({
      edit: { kind: "mergeTag", name: "A", into: "B" }, reason: "太 像" });
    expect(parseProposal({ kind: "addCategory", name: "寵物", hint: "貓狗", reason: "r" }).edit)
      .toEqual({ kind: "addCategory", name: "寵物", hint: "貓狗" });
  });

  it("每種修改都有給人看的說明；工具的 schema 不收多餘的欄位", () => {
    expect(changeText({ kind: "mergeCategory", name: "A", into: "B" })).toBe("把分類「A」併入「B」");
    expect(changeText({ kind: "addTag", name: "寵物", guide: "", group: "生活" })).toBe("新增標籤「寵物」到「生活」群組：（沒有說明）");
    for (const tool of AGENT_TOOLS) expect(tool.inputSchema.additionalProperties).toBe(false);
  });

  it("clear_undo（#216）：要有理由，Key 與網址給一個；建立的是待同意的提案", async () => {
    expect(() => parseClearUndo({ key: "k1" })).toThrow(/reason/u);
    expect(() => parseClearUndo({ reason: "r" })).toThrow(/exactly one/u);
    expect(() => parseClearUndo({ key: "k1", url: "https://a.example", reason: "r" })).toThrow(/exactly one/u);
    expect(parseClearUndo({ key: " k1 ", reason: " 誤觸 復原 " })).toEqual({ ref: { key: "k1" }, reason: "誤觸 復原" });
    expect(parseClearUndo({ url: "https://a.example", reason: "r" })).toEqual({ ref: { url: "https://a.example" }, reason: "r" });
    expect(changeText({ kind: "clearUndo", key: "k1", title: "瑪格麗特" }))
      .toBe("清掉〈瑪格麗特〉的「已復原」紀錄：收件匣頁面還在就改回「待整理」並整理成卡片；已經整理掉的話，之後同一個網址再分享會照常併進卡片");
    const asked: unknown[] = [];
    const ok = agentServer(backend({ clearUndo: async (ref, reason, client) => {
      asked.push([ref, reason, client]);
      return { ok: false, error: "No source with this Key." };
    } }), "Claude Code", "1");
    await expect(ok.call("clear_undo", { key: "k1", reason: "r" })).rejects.toThrow(/No source/u);
    expect(asked).toEqual([[{ key: "k1" }, "r", "Claude Code"]]);
    expect((await server.call("clear_undo", { key: "k1", reason: "r" })).data).toMatchObject({ id: 8, state: "pending" });
  });

  it("reread_card（ADR 0009）：收 Notion 網址或 ID；卡片不存在、卡片資料庫沒設定時回清楚的錯誤", async () => {
    const id = "4334041fc29b8129b0b9c304932e116f";
    expect(cardPageId(`https://www.notion.so/Mia-${id}?pvs=4`)).toBe(id);
    expect(cardPageId("4334041f-c29b-8129-b0b9-c304932e116f")).toBe(id);
    expect(cardPageId("not a page")).toBeNull();
    const asked: Array<[string, number]> = [];
    const card = { title: "T", category: "C", tags: [], urls: [], body: "b", transcripts: [], sources: [], skipped: [] };
    const ok = agentServer(backend({ reread: async (page, from) => { asked.push([page, from]); return { card }; } }), "c", "1");
    expect((await ok.call("reread_card", { card: id, from: 4 })).data).toEqual(card);
    expect(asked).toEqual([[id, 4]]);
    await expect(ok.call("reread_card", { card: "x" })).rejects.toThrow(/Notion page URL or ID/u);
    await expect(server.call("reread_card", { card: id })).rejects.toThrow(/No such card/u);
    const off = agentServer(backend({ reread: async () => ({ error: "not set up" }) }), "c", "1");
    await expect(off.call("reread_card", { card: id })).rejects.toThrow(/not set up/u);
  });

  it("find_cards（storage-alternatives 第 1 步）：要有查詢、張數有上限；服務不能用時回清楚的錯誤", async () => {
    const asked: Array<[string, number]> = [];
    const found = { cards: [{ title: "T", url: "https://www.notion.so/ab", category: "C", tags: [], score: 0.6, keyword: true,
      sourceUrl: "https://x.test/a", sections: [{ title: "小節", url: null }] }], weak: false };
    const ok = agentServer(backend({ find: async (q, n) => { asked.push([q, n]); return found; } }), "c", "1");
    expect((await ok.call("find_cards", { query: "  三千 PR " })).data).toEqual(found);
    await ok.call("find_cards", { query: "x", limit: 20 });
    expect(asked).toEqual([["三千 PR", 8], ["x", 20]]);
    await expect(ok.call("find_cards", { query: " " })).rejects.toThrow(/query/u);
    await expect(ok.call("find_cards", { query: "x".repeat(501) })).rejects.toThrow(/500/u);
    await expect(ok.call("find_cards", { query: "x", limit: 21 })).rejects.toThrow(/1 to 20/u);
    await expect(server.call("find_cards", { query: "x" })).rejects.toThrow(/off/u);
  });

  it("get_card 與 get_status：卡片讀匯出的內容，不在時回清楚的錯誤；狀態是 /status 的文字", async () => {
    const id = "4334041fc29b8129b0b9c304932e116f";
    const card = { title: "T", url: `https://www.notion.so/${id}`, category: "C", tags: [], urls: [], created: "", updated: "",
      body: "b", truncated: false, exportedAt: null };
    const asked: string[] = [];
    const ok = agentServer(backend({ card: async (page) => { asked.push(page); return { card }; } }), "c", "1");
    expect((await ok.call("get_card", { card: `https://www.notion.so/T-${id}` })).data).toEqual(card);
    expect(asked).toEqual([id]);
    await expect(ok.call("get_card", { card: "x" })).rejects.toThrow(/Notion page URL or ID/u);
    await expect(server.call("get_card", { card: id })).rejects.toThrow(/No such card/u);
    const off = agentServer(backend({ card: async () => ({ error: "export is off" }) }), "c", "1");
    await expect(off.call("get_card", { card: id })).rejects.toThrow(/export is off/u);
    expect((await server.call("get_status", {})).text).toBe("Gleaner 狀態");
  });
});

// ── InboxDO：登入與提案 ─────────────────────────────────────────────

type Button = { text: string; data: string; url?: string };
class FakeTelegram {
  token = "t";
  sent: Array<{ text: string; buttons: Button[] }> = [];
  edits: Array<{ text: string; id: number; buttons: Button[] }> = [];
  async send() {
    return 1;
  }
  async notify(_chat: number, text: string, { buttons = [] }: { buttons?: Button[] } = {}) {
    this.sent.push({ text, buttons });
    return 100 + this.sent.length;
  }
  async edit(_chat: number, text: string, id: number, buttons: Button[] = []) {
    this.edits.push({ text, id, buttons });
    return id;
  }
}

/** 假的 Notion：新增選項都成功。 */
const fakeNotion = { addOptions: async (_p: string, names: readonly string[]) => [...names] };

async function withInbox(fn: (i: InboxDO, t: FakeTelegram, now: { t: number }) => Promise<void>, id = env.INBOX.newUniqueId()): Promise<void> {
  await runInDurableObject(env.INBOX.get(id), async (i: InboxDO) => {
    const telegram = new FakeTelegram();
    const now = { t: 1_000_000 };
    Object.assign(i, { notion: fakeNotion, auditCards: fakeNotion, telegram, owner: OWNER, clock: () => now.t,
      vault: { labelCounts: async () => ({ cards: 3, categories: { VTuber: 2 }, tags: { Claude: 1 }, at: 1_700_000_000 }),
        labelCards: async (_f: string, _n: string, limit: number, offset: number) => ({ total: 3, at: 1_700_000_000,
          cards: [{ id: "a-b", title: "卡片 A", category: "VTuber", tags: ["Claude"] }].slice(offset, offset + limit) }) } });
    Object.assign(i.schedule, { scheduleAt: async () => {} });
    await fn(i, telegram, now);
  });
}

/** 按下 Telegram 按鈕（登入與提案的按鈕由 AgentAccess 處理，先改訊息再回應）。回傳按鈕上方的提示，空字串是不顯示。 */
const press = async (i: InboxDO, data: string): Promise<string> => {
  const c = parseCommandPress(data)!;
  return c.kind === "mcp" ? i.agentAccess.pressLogin(c) : c.kind === "proposal" ? i.agentAccess.pressProposal(c) : i.replies.pressCommand(c);
};
const labels = (buttons: Button[]) => buttons.map((b) => b.text);

describe("登入（Q46）", () => {
  it("Bot 傳訊息附「允許」「拒絕」；按了允許才能完成登入，只能完成一次；訊息改成結果", async () => {
    await withInbox(async (i, t) => {
      const started = await i.mcpStartLogin({ client: "Claude Code", host: "localhost", loopback: true });
      if (!started.ok) throw new Error(started.error);
      expect(t.sent[0].text).toContain(`代碼：${started.code}`);
      expect(t.sent[0].text).toContain("妳電腦上的程式");
      expect(t.sent[0].buttons.map((b) => b.text)).toEqual(["允許", "拒絕"]);
      expect(i.mcpLoginStatus(started.secret)).toBe("pending");
      expect(i.mcpFinishLogin(started.secret)).toBeNull();
      // 按「允許」：不跳提示，按下的按鈕立刻變成「⏳ 允許中…」、「拒絕」收掉，文字不變；「處理中」按鈕再按沒有作用。
      expect(await press(i, t.sent[0].buttons[0].data)).toBe("");
      expect(t.edits).toHaveLength(1);
      expect(t.edits[0]).toMatchObject({ id: 101, text: t.sent[0].text });
      expect(labels(t.edits[0].buttons)).toEqual(["⏳ 允許中…"]);
      expect(await press(i, t.edits[0].buttons[0].data)).toBe("");
      expect(await press(i, t.sent[0].buttons[1].data)).toBe("已經允許了");
      expect(t.edits).toHaveLength(1);
      expect(i.sql.exec("SELECT notice FROM mcp_logins").one().notice).toBe("pending");
      expect(i.mcpLoginStatus(started.secret)).toBe("allowed");
      expect(i.mcpFinishLogin(started.secret)).toBe("Claude Code");
      expect(i.mcpFinishLogin(started.secret)).toBeNull();
      await i.agentAccess.step();
      expect(t.edits.at(-1)).toMatchObject({ id: 101, buttons: [] });
      expect(t.edits.at(-1)!.text).toContain("已允許");
    });
  });

  it("拒絕、過期都不能完成登入；等按的登入最多 3 個", async () => {
    await withInbox(async (i, t, now) => {
      const a = await i.mcpStartLogin({ client: "x", host: "h", loopback: false });
      const b = await i.mcpStartLogin({ client: "x", host: "h", loopback: false });
      const c = await i.mcpStartLogin({ client: "x", host: "h", loopback: false });
      expect(await i.mcpStartLogin({ client: "x", host: "h", loopback: false })).toMatchObject({ ok: false });
      if (!a.ok || !b.ok || !c.ok) throw new Error("start");
      expect(await press(i, t.sent[0].buttons[1].data)).toBe("");
      expect(labels(t.edits.at(-1)!.buttons)).toEqual(["⏳ 拒絕中…"]);
      expect(i.mcpLoginStatus(a.secret)).toBe("denied");
      now.t += LOGIN_SECONDS + 1;
      expect(await press(i, t.sent[1].buttons[0].data)).toContain("過期");
      expect(i.mcpLoginStatus(b.secret)).toBe("expired");
      expect(i.mcpLoginStatus("nope")).toBe("expired");
      expect(i.mcpFinishLogin(b.secret)).toBeNull();
      expect(await i.mcpStartLogin({ client: "x", host: "h", loopback: false })).toMatchObject({ ok: true });
      // 24 小時內最多 20 次（不論有沒有按）。
      for (let n = 0; n < 16; n++) {
        const s = await i.mcpStartLogin({ client: "x", host: "h", loopback: false });
        if (!s.ok) throw new Error(s.error);
        i.sql.exec("UPDATE mcp_logins SET state = 'denied' WHERE secret = ?", s.secret);
      }
      expect(await i.mcpStartLogin({ client: "x", host: "h", loopback: false })).toMatchObject({ ok: false, error: expect.stringContaining("明天") });
    });
  });
});

describe("Telegram 按鈕按下後（2026-12-12 使用者要求）", () => {
  it("回應 Telegram 時不跳提示；改「處理中」失敗也照樣排送結果，結果不會被「處理中」蓋回去", async () => {
    await withInbox(async (i, t) => {
      const answers: string[] = [];
      Object.assign(t, { answer: async (_id: string, text: string) => { answers.push(text); } });
      const started = await i.mcpStartLogin({ client: "Claude Code", host: "localhost", loopback: true });
      if (!started.ok) throw new Error(started.error);
      // 改「處理中」時 Telegram 出錯：不影響允許，通知改回 pending 讓 alarm 送結果。
      const edit = t.edit.bind(t);
      t.edit = async () => { throw new Error("edit failed"); };
      await i.pressButton("cb1", t.sent[0].buttons[0].data);
      expect(answers).toEqual([""]);
      expect(i.mcpLoginStatus(started.secret)).toBe("allowed");
      expect(i.sql.exec("SELECT notice FROM mcp_logins").one().notice).toBe("pending");
      t.edit = edit;
      await i.agentAccess.step();
      expect(t.edits.at(-1)).toMatchObject({ id: 101, buttons: [] });
      expect(t.edits.at(-1)!.text).toContain("✅ 已允許");
      // 認領後、改「處理中」之前，alarm 不送結果（notice 是 pressing）。
      const b = await i.mcpStartLogin({ client: "x", host: "h", loopback: false });
      if (!b.ok) throw new Error(b.error);
      const before = t.edits.length;
      t.edit = async (...args: Parameters<FakeTelegram["edit"]>) => {
        expect(i.sql.exec("SELECT notice FROM mcp_logins WHERE secret = ?", b.secret).one().notice).toBe("pressing");
        await i.agentAccess.step();
        return edit(...args);
      };
      await i.pressButton("cb2", t.sent[1].buttons[1].data);
      t.edit = edit;
      expect(t.edits.slice(before).map((e) => labels(e.buttons))).toEqual([["⏳ 拒絕中…"]]);
      await i.agentAccess.step();
      expect(t.edits.at(-1)!.text).toContain("已拒絕這次連線");
      expect(answers).toEqual(["", ""]);
    });
  });
});

describe("提案（Q48）", () => {
  it("套不上目前分類樹的修改直接回錯誤；提案先通知，按同意後在背景套用、通知改成結果", async () => {
    await withInbox(async (i, t) => {
      expect(await i.agentPropose({ kind: "renameCategory", name: "不存在", to: "X" }, "r", "Claude Code")).toMatchObject({ ok: false });
      const got = await i.agentPropose({ kind: "addCategory", name: "寵物", hint: "貓狗與寵物用品" }, "清單裡沒有寵物", "Claude Code");
      if (!got.ok) throw new Error(got.error);
      expect(got.proposal).toMatchObject({ state: "pending", change: "新增分類「寵物」：貓狗與寵物用品" });
      expect((await i.agentTaxonomy()).pendingProposals).toBe(1);
      expect((await i.taxonomyPage()).proposals).toEqual([{ id: got.proposal.id, client: "Claude Code", change: got.proposal.change,
        reason: "清單裡沒有寵物", state: "pending" }]);
      await i.agentAccess.step();
      const notice = t.sent.at(-1)!;
      expect(notice.text).toContain("Claude Code 提出修改分類樹");
      expect(notice.buttons.map((b) => b.text)).toEqual(["同意", "拒絕"]);
      expect(i.agentProposal(got.proposal.id)?.state).toBe("pending");
      expect(i.taxonomy.current().categories.some((c) => c.name === "寵物")).toBe(false);

      // 按「同意」：不跳提示，按鈕只剩「⏳ 套用中…」（「拒絕」「打開分類分頁」收掉），再按任何一顆都不會重複套用。
      expect(await press(i, notice.buttons[0].data)).toBe("");
      expect(labels(t.edits.at(-1)!.buttons)).toEqual(["⏳ 套用中…"]);
      const busy = t.edits.at(-1)!.buttons[0].data;
      expect(await press(i, busy)).toBe("");
      expect(await press(i, notice.buttons[0].data)).toContain("正在套用");
      expect(await press(i, notice.buttons[1].data)).toContain("正在套用");
      await i.agentAccess.step();
      expect(i.agentProposal(got.proposal.id)).toMatchObject({ state: "applied", message: "新增了分類「寵物」。" });
      expect(i.taxonomy.current().categories.some((c) => c.name === "寵物")).toBe(true);
      expect(t.edits.at(-1)!.text).toContain("✅ 新增了分類「寵物」。");
      expect(t.edits.at(-1)!.buttons).toEqual([]);
      expect((await i.taxonomyPage()).proposals).toEqual([]);
    });
  });

  it("同意時再檢查一次：分類樹已經改了就不套用並說明；拒絕的提案不套用；管理畫面也能同意", async () => {
    await withInbox(async (i) => {
      const a = await i.agentPropose({ kind: "addCategory", name: "寵物", hint: "h" }, "r", "c");
      const b = await i.agentPropose({ kind: "addCategory", name: "寵物", hint: "h2" }, "r", "c");
      const c = await i.agentPropose({ kind: "addCategory", name: "旅遊", hint: "h" }, "r", "c");
      if (!a.ok || !b.ok || !c.ok) throw new Error("propose");
      expect((await i.proposalAction(a.proposal.id, "approve")).done).toBe(true);
      await i.agentAccess.step();
      expect((await i.proposalAction(b.proposal.id, "approve")).done).toBe(true);
      await i.agentAccess.step();
      expect(i.agentProposal(b.proposal.id)?.state).toBe("failed");
      expect(i.agentProposal(b.proposal.id)?.message).toBeTruthy();
      expect((await i.proposalAction(c.proposal.id, "reject")).done).toBe(true);
      expect((await i.proposalAction(c.proposal.id, "approve")).message).toContain("拒絕");
      await i.agentAccess.step();
      expect(i.taxonomy.current().categories.some((x) => x.name === "旅遊")).toBe(false);
    });
  });

  it("list_cards 用匯出的卡片，附 Notion 連結", async () => {
    await withInbox(async (i) => {
      expect(await i.agentCards("category", "VTuber", 10, 0)).toEqual({ total: 3, offset: 0, countsAt: "2023-11-14T22:13:20.000Z",
        cards: [{ title: "卡片 A", url: "https://www.notion.so/ab", category: "VTuber", tags: ["Claude"] }] });
      const t = await i.agentTaxonomy();
      expect(t.categories.find((c) => c.name === "VTuber")?.cards).toBe(2);
    });
  });

  it("find_cards 與 get_card 用匯出的卡片（VaultDO），不讀 Notion；匯出沒開時回錯誤，Workers AI 不能用時只用關鍵字找", async () => {
    await withInbox(async (i) => {
      const asked: unknown[] = [];
      Object.assign(i.vault!, {
        similarCards: async (text: string, n: number, options: unknown) => {
          asked.push([text, n, options]);
          return { cards: [{ id: "a-b", title: "卡片 A", category: "VTuber", tags: [], score: 0.4, keyword: false,
            url: "https://x.test/", sections: [{ title: "小節", url: "https://x.test/s" }] }] };
        },
        cardBody: async (page: string) => (page === "ab" ? { id: "a-b", title: "卡片 A", category: "VTuber", tags: ["Claude"],
          urls: ["https://x.test/"], created: "2026-12-01", updated: "2026-12-02", body: "摘要", at: 1_700_000_000 } : null),
      });
      expect(await i.agentFind("三千 PR", 8)).toEqual({ weak: true,
        cards: [{ title: "卡片 A", url: "https://www.notion.so/ab", category: "VTuber", tags: [], score: 0.4, keyword: false,
          sourceUrl: "https://x.test/", sections: [{ title: "小節", url: "https://x.test/s" }] }] });
      expect(asked).toEqual([["三千 PR", 8, { keywords: true }]]);
      expect(await i.agentCard("ab")).toEqual({ card: { title: "卡片 A", url: "https://www.notion.so/ab", category: "VTuber",
        tags: ["Claude"], urls: ["https://x.test/"], created: "2026-12-01", updated: "2026-12-02", body: "摘要", truncated: false,
        exportedAt: "2023-11-14T22:13:20.000Z" } });
      expect(await i.agentCard("cd")).toEqual({ card: null });
      Object.assign(i.vault!, { similarCards: async () => ({ keywordOnly: true,
        cards: [{ id: "a-b", title: "卡片 A", category: "VTuber", tags: [], score: null, keyword: true }] }) });
      expect(await i.agentFind("卡片", 8)).toMatchObject({ weak: false, keywordOnly: true, cards: [{ score: null, keyword: true, sourceUrl: null, sections: [] }] });
      Object.assign(i, { vault: null });
      expect(await i.agentFind("x", 8)).toMatchObject({ error: expect.stringMatching(/export/u) });
      expect(await i.agentCard("ab")).toMatchObject({ error: expect.stringMatching(/export/u) });
    });
  });
});

// ── Worker：OAuth 登入到呼叫工具 ─────────────────────────────────────────────

const b64url = (bytes: ArrayBuffer | Uint8Array): string =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");

describe("OAuth 與 MCP 端點（Worker）", () => {
  it("沒有 token 時回 401 並指向資源說明；註冊、登入頁、Telegram 允許、換 token 之後能呼叫工具與提出修改", async () => {
    const fetchW = (path: string, init?: RequestInit) => exports.default.fetch(new Request(`${ORIGIN}${path}`, init));
    const unauth = await fetchW("/mcp", { method: "POST", body: "{}" });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("www-authenticate")).toContain("resource_metadata");
    expect((await fetchW("/.well-known/oauth-authorization-server")).status).toBe(200);

    const redirect = "http://localhost:33418/callback";
    const reg = await fetchW("/oauth/register", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Claude Code", redirect_uris: [redirect], token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }) });
    expect(reg.status).toBe(201);
    const { client_id: clientId } = await reg.json() as { client_id: string };

    const inboxId = env.INBOX.idFromName("inbox");
    const telegram = new FakeTelegram();
    await runInDurableObject(env.INBOX.get(inboxId), async (i: InboxDO) => {
      Object.assign(i, { telegram, owner: OWNER, notion: fakeNotion, auditCards: fakeNotion });
      Object.assign(i.schedule, { scheduleAt: async () => {} });
    });

    const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
    const query = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirect, state: "s1",
      code_challenge: challenge, code_challenge_method: "S256", resource: `${ORIGIN}/mcp` });
    const login = await fetchW(`/authorize?${query}`);
    expect(login.status).toBe(200);
    const html = await login.text();
    expect(html).toContain("Claude Code");
    expect(login.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
    const handle = /name="handle" value="([^"]+)"/u.exec(html)![1];
    const secret = /name="login" value="([^"]+)"/u.exec(html)![1];
    expect(telegram.sent[0].buttons[0].text).toBe("允許");

    const form = () => new URLSearchParams({ handle, login: secret });
    const submit = () => fetchW("/authorize", { method: "POST", redirect: "manual",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: form() });
    expect((await submit()).status).toBe(409);
    const status = async () => (await (await fetchW("/authorize/status", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ login: secret }) })).json() as { state: string }).state;
    expect(await status()).toBe("pending");
    await runInDurableObject(env.INBOX.get(inboxId), async (i: InboxDO) => {
      await press(i, telegram.sent[0].buttons[0].data);
    });
    expect(await status()).toBe("allowed");
    const done = await submit();
    expect(done.status).toBe(302);
    const back = new URL(done.headers.get("location")!);
    expect(`${back.origin}${back.pathname}`).toBe(redirect);
    expect(back.searchParams.get("state")).toBe("s1");

    const token = await fetchW("/oauth/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code: back.searchParams.get("code")!, redirect_uri: redirect,
        client_id: clientId, code_verifier: verifier, resource: `${ORIGIN}/mcp` }) });
    expect(token.status).toBe(200);
    const { access_token: access, refresh_token: refresh, expires_in: expiresIn } = await token.json() as
      { access_token: string; refresh_token: string; expires_in: number };
    expect(expiresIn).toBe(3600);
    expect(refresh).toBeTruthy();
    // 授權保險：換 token 成功後，InboxDO 記下這筆授權約 2 分鐘後檢查。
    const issued = grantIdOf(access)!;
    // 用 OAuth 套件真正寫進 KV 的 grant 判斷：換過 token 的是正式版本（authCodeId 留著也不能誤判成暫時版本）。
    const oauthKv = (env as unknown as { OAUTH_KV: KVNamespace }).OAUTH_KV;
    const stored = (await oauthKv.list({ prefix: `grant:owner:${issued}` })).keys[0];
    expect(checkGrant(await oauthKv.get(`grant:owner:${issued}`), stored?.expiration, Math.floor(Date.now() / 1000)))
      .toEqual({ state: "ok" });
    const checks = async () => runInDurableObject(env.INBOX.get(inboxId), async (i: InboxDO) =>
      JSON.parse(i.store.metaText("mcp_grant_checks") || "[]") as Array<{ grant: string }>);
    for (let n = 0; n < 50 && !(await checks()).length; n++) await new Promise((r) => setTimeout(r, 20));
    expect((await checks()).map((c) => c.grant)).toEqual([issued]);

    const rpc = async (method: string, params: Record<string, unknown> = {}) => {
      const res = await fetchW("/mcp", { method: "POST", headers: { authorization: `Bearer ${access}`, "content-type": "application/json",
        "MCP-Protocol-Version": MODERN_VERSION, "Mcp-Method": method, ...(typeof params.name === "string" ? { "Mcp-Name": params.name } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: meta } }) });
      return { status: res.status, body: await res.json() as { result?: Record<string, unknown>; error?: unknown } };
    };
    expect((await rpc("tools/list")).body.result?.tools).toHaveLength(9);
    const proposed = await rpc("tools/call", { name: "propose_change",
      arguments: { kind: "addCategory", name: "寵物", hint: "貓狗", reason: "清單裡沒有寵物" } });
    expect(proposed.body.result).toMatchObject({ isError: false, structuredContent: { state: "pending" } });
    const id = (proposed.body.result!.structuredContent as { id: number }).id;
    await runInDurableObject(env.INBOX.get(inboxId), async (i: InboxDO) => {
      expect(i.agentProposal(id)?.change).toContain("寵物");
      expect((i.agentAccess.list())[0].client).toBe("Claude Code");
    });
    const status2 = await rpc("tools/call", { name: "get_proposal", arguments: { id } });
    expect(status2.body.result).toMatchObject({ structuredContent: { id, state: "pending" } });

    // 「已連線的 Agent」：列出、取名、撤銷後 token 失效。
    const { listConnections, renameConnection, revokeConnection } = await import("../src/mcp/routes.ts");
    const kv = (env as unknown as { OAUTH_KV: KVNamespace }).OAUTH_KV;
    const listed = await listConnections(env, ORIGIN);
    expect(listed.enabled).toBe(true);
    expect(listed.connections.map((c) => [c.client, c.name])).toEqual([["Claude Code", null]]);
    const grantId = listed.connections[0].id;
    // 取名：空白合成一個、最多 40 字；不存在的連線不能取名；空白名稱拿掉名稱。
    expect(await renameConnection(env, ORIGIN, grantId, "  桌機的\n Claude   Code ")).toBe(true);
    expect((await listConnections(env, ORIGIN)).connections[0]).toMatchObject({ client: "Claude Code", name: "桌機的 Claude Code" });
    expect(await renameConnection(env, ORIGIN, "owner:nope:nope", "別台")).toBe(false);
    expect(await kv.get("gleaner-agent-name:owner:nope:nope")).toBeNull();
    expect(await renameConnection(env, ORIGIN, grantId, "字".repeat(50))).toBe(true);
    expect((await listConnections(env, ORIGIN)).connections[0].name).toBe("字".repeat(40));
    expect(await renameConnection(env, ORIGIN, grantId, "   ")).toBe(true);
    expect((await listConnections(env, ORIGIN)).connections[0].name).toBeNull();
    // 撤銷時名稱一起刪。
    await renameConnection(env, ORIGIN, grantId, "筆電");
    await revokeConnection(env, ORIGIN, grantId);
    expect(await kv.get(`gleaner-agent-name:${grantId}`)).toBeNull();
    // 撤銷後不再檢查（不見是正常的，不能請使用者重新登入）。
    expect(await checks()).toEqual([]);
    expect((await listConnections(env, ORIGIN)).connections).toEqual([]);
    expect((await rpc("tools/list")).status).toBe(401);
  });

  it("在 Telegram 拒絕時，登入頁轉回程式並帶 access_denied", async () => {
    const fetchW = (path: string, init?: RequestInit) => exports.default.fetch(new Request(`${ORIGIN}${path}`, init));
    const redirect = "http://127.0.0.1:40000/callback";
    const { client_id: clientId } = await (await fetchW("/oauth/register", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Other", redirect_uris: [redirect], token_endpoint_auth_method: "none" }) })).json() as { client_id: string };
    const telegram = new FakeTelegram();
    const inboxId = env.INBOX.idFromName("inbox");
    await runInDurableObject(env.INBOX.get(inboxId), async (i: InboxDO) => {
      Object.assign(i, { telegram, owner: OWNER });
    });
    const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("v".repeat(43))));
    const login = await fetchW(`/authorize?${new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirect,
      state: "s2", code_challenge: challenge, code_challenge_method: "S256" })}`);
    const html = await login.text();
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
    await runInDurableObject(env.INBOX.get(inboxId), async (i: InboxDO) => {
      await press(i, telegram.sent[0].buttons[1].data);
    });
    const res = await fetchW("/authorize", { method: "POST", redirect: "manual", headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ handle: /name="handle" value="([^"]+)"/u.exec(html)![1], login: /name="login" value="([^"]+)"/u.exec(html)![1] }) });
    expect(res.status).toBe(302);
    const back = new URL(res.headers.get("location")!);
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("state")).toBe("s2");
  });
});

describe("授權保險（core/mcp-grant.ts，2026-12-13）", () => {
  it("token 取出授權 ID；log 只記前 4 碼", () => {
    expect(grantIdOf("owner:abcDEF123456789x:secret")).toBe("abcDEF123456789x");
    expect(grantIdOf("other:abc:secret")).toBeNull();
    expect(grantIdOf("owner:abc")).toBeNull();
    expect(grantIdOf(42)).toBeNull();
    expect(grantTag("abcDEF123456789x")).toBe("abcD");
    expect(grantTag(null)).toBe("");
  });

  it("判斷：正式版本期限對就不動、太短就改回；暫時版本或不見了就請使用者重新登入", () => {
    const now = 1_800_000_000;
    const good = JSON.stringify({ expiresAt: now + 30 * 86400, metadata: { client: "Claude Code" } });
    expect(checkGrant(good, now + 30 * 86400, now)).toEqual({ state: "ok" });
    expect(checkGrant(good, now + 480, now)).toEqual({ state: "fix", expiration: now + 30 * 86400 });
    expect(checkGrant(JSON.stringify({}), now + 480, now)).toEqual({ state: "fix", expiration: null });
    expect(checkGrant(JSON.stringify({}), undefined, now)).toEqual({ state: "ok" });
    expect(checkGrant(JSON.stringify({ authCodeId: "h", authCodeWrappedKey: "k", metadata: { client: "Claude Code" } }), now + 480, now))
      .toEqual({ state: "lost", client: "Claude Code" });
    expect(checkGrant(JSON.stringify({ authCodeId: "h", expiresAt: now + 30 * 86400 }), now + 30 * 86400, now)).toEqual({ state: "ok" });
    expect(checkGrant(null, undefined, now)).toEqual({ state: "lost", client: "" });
    expect(checkGrant("{", undefined, now)).toEqual({ state: "lost", client: "" });
  });

  it("InboxDO 到時間才檢查：期限太短改回 30 天；暫時版本通知重新登入；撤銷過的不通知", async () => {
    const kv = (env as unknown as { OAUTH_KV: KVNamespace }).OAUTH_KV;
    const telegram = new FakeTelegram();
    const start = Math.floor(Date.now() / 1000);
    const clock = { t: start };
    const want = start + 30 * 86400;
    await kv.put("grant:owner:fixMe0000000001", JSON.stringify({ expiresAt: want, metadata: { client: "Claude Code" } }),
      { expirationTtl: 600, metadata: { clientId: "c1" } });
    await kv.put("grant:owner:lostMe000000001", JSON.stringify({ authCodeId: "h", authCodeWrappedKey: "k", metadata: { client: "Claude Code" } }), { expirationTtl: 600 });
    await runInDurableObject(env.INBOX.get(env.INBOX.idFromName("grant-check")), async (i: InboxDO) => {
      Object.assign(i, { telegram, owner: OWNER, clock: () => clock.t });
      Object.assign(i.schedule, { scheduleAt: async () => {} });
      await i.mcpGrantIssued("fixMe0000000001");
      await i.mcpGrantIssued("lostMe000000001");
      await i.mcpGrantIssued("revoked00000001");
      i.mcpGrantRevoked("revoked00000001");
      // 還沒到時間：不檢查。
      await i.agentAccess.checkGrants();
      expect(telegram.sent).toHaveLength(0);
      expect(i.agentAccess.wakeAt(clock.t)).toContain(start + GRANT_CHECK_DELAY);
      clock.t = start + GRANT_CHECK_DELAY;
      await i.agentAccess.checkGrants();
      expect(telegram.sent.map((m) => m.text)).toEqual([expect.stringContaining("「Claude Code」連線 Gleaner 的登入沒有存好")]);
      expect(telegram.sent[0].text).toContain("重新登入");
      expect(JSON.parse(i.store.metaText("mcp_grant_checks") || "[]")).toEqual([]);
    });
    const fixed = (await kv.list({ prefix: "grant:owner:fixMe0000000001" })).keys[0];
    expect(fixed.expiration).toBe(want);
    expect(fixed.metadata).toEqual({ clientId: "c1" });
  });
});
