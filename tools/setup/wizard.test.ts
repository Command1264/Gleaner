// tools/setup/wizard.ts 的測試：設定精靈（#51）的問答流程。答案預先排好，fetch、檔案與執行的腳本都是假的。
// 執行：npm run test:tools
import { test } from "node:test";
import assert from "node:assert/strict";
import { runWizard, setEnvValue, type WizardDeps, type WizardIO } from "./wizard.ts";
import { CARD_FIELDS, CLASSIFY_FIELDS, INBOX_FIELDS } from "../../src/core/notion-schema.ts";
import { readEnvValues } from "../deploy/cli.ts";
import { parseJsonc } from "../deploy/config.ts";

const INBOX = "11111111-2222-3333-4444-555555555555";
const CARDS = "66666666-7777-8888-9999-000000000000";
const TOKEN = "123456:telegram-secret-token";
const NOTION = "ntn_notion_secret";
const ANTHROPIC = "sk-ant-secret";
const YOUTUBE = "yt-secret";
const SECRETS = [TOKEN, NOTION, ANTHROPIC, YOUTUBE, "generated-webhook-secret"];
const props = (fields: Record<string, string>) => Object.fromEntries(Object.entries(fields).map(([k, type]) => [k, { type }]));
const TEMPLATE = "# 只列變數名稱\nTELEGRAM_BOT_TOKEN=\nTELEGRAM_ALLOWED_USER_ID=\nTELEGRAM_WEBHOOK_SECRET=\nANTHROPIC_API_KEY=\n" +
  "YOUTUBE_API_KEY=\nEXA_API_KEY=\nNOTION_TOKEN=\nNOTION_INBOX_DATA_SOURCE_ID=\n";

function setup({ answers = [] as string[], secrets = [] as string[], files = {} as Record<string, string>,
  routes = {} as Record<string, [number, unknown]> } = {}) {
  const said: string[] = [];
  const asked: string[] = [];
  const runs: Array<{ step: string; args: string[] }> = [];
  const store = new Map(Object.entries(files));
  const io: WizardIO = {
    async ask(question, fallback = "") {
      asked.push(question);
      if (!answers.length) throw new Error(`沒有準備的答案：${question}`);
      return answers.shift()!.trim() || fallback;
    },
    async secret(question) {
      asked.push(question);
      if (!secrets.length) throw new Error(`沒有準備的憑證：${question}`);
      return secrets.shift()!;
    },
    say(text) { said.push(text); },
  };
  const allRoutes: Record<string, [number, unknown]> = {
    [`https://api.telegram.org/bot${TOKEN}/getMe`]: [200, { ok: true, result: { username: "GleanerBot" } }],
    "https://api.telegram.org/": [401, { ok: false }],
    "https://api.anthropic.com/v1/models": [200, { data: [] }],
    [`https://api.notion.com/v1/data_sources/${INBOX}`]: [200, { properties: props({ ...INBOX_FIELDS, ...CLASSIFY_FIELDS }) }],
    [`https://api.notion.com/v1/data_sources/${CARDS}`]: [200, { properties: props(CARD_FIELDS) }],
    "https://www.googleapis.com/youtube/v3/videos": [200, { items: [] }],
    "https://api.exa.ai/contents": [200, { results: [] }],
    ...routes,
  };
  const fetcher = (async (input: string | URL | Request) => {
    const url = String(input);
    const hit = Object.entries(routes).find(([p]) => url.startsWith(p)) ?? Object.entries(allRoutes).find(([p]) => url.startsWith(p));
    if (!hit) throw new TypeError("fetch failed");
    return new Response(JSON.stringify(hit[1][1]), { status: hit[1][0] });
  }) as typeof fetch;
  const deps: WizardDeps = {
    fetch: fetcher, locale: "zh-TW",
    secretsFile: "/p/secrets/gleaner.env", configFile: "/p/repo/gleaner.config.json",
    envTemplate: TEMPLATE, configComment: "複製成 gleaner.config.json",
    readText: (path) => store.get(path) ?? null,
    writeText: (path, text) => { store.set(path, text); },
    randomSecret: () => "generated-webhook-secret",
    run: async (step, args = []) => { runs.push({ step, args }); return 0; },
  };
  return { io, deps, said, asked, runs, store, answers, secrets };
}
const envOf = (t: ReturnType<typeof setup>) => readEnvValues(t.store.get("/p/secrets/gleaner.env") ?? "",
  ["TELEGRAM_BOT_TOKEN", "TELEGRAM_ALLOWED_USER_ID", "TELEGRAM_WEBHOOK_SECRET", "NOTION_TOKEN", "ANTHROPIC_API_KEY",
    "YOUTUBE_API_KEY", "EXA_API_KEY"]);
const configOf = (t: ReturnType<typeof setup>) => parseJsonc(t.store.get("/p/repo/gleaner.config.json") ?? "{}") as Record<string, unknown>;

test("第一次安裝：問完寫入憑證檔與設定檔，驗證過的值才寫入；畫面上不出現任何憑證", async () => {
  const t = setup({
    // 語言、使用者 ID、自動分類、自動整理、Obsidian、收件匣、卡片資料庫、換月日、預算、時區、同時處理數、要部署、要先登入、Worker 網址
    answers: ["2", "987654321", "y", "y", "n", INBOX, CARDS, "20", "50", "Asia/Taipei", "3", "y", "y",
      "https://gleaner.me.workers.dev/"],
    secrets: [TOKEN, NOTION, ANTHROPIC, YOUTUBE, ""],
  });
  assert.equal(await runWizard(t.io, t.deps), 0);
  assert.deepEqual(envOf(t), { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_ALLOWED_USER_ID: "987654321",
    TELEGRAM_WEBHOOK_SECRET: "generated-webhook-secret", NOTION_TOKEN: NOTION, ANTHROPIC_API_KEY: ANTHROPIC,
    YOUTUBE_API_KEY: YOUTUBE, EXA_API_KEY: "" });
  const config = configOf(t);
  assert.equal(config.notionDataSource, INBOX);
  assert.equal(config.cardsDataSource, CARDS);
  assert.equal(config.classify, true);
  assert.equal(config.autoOrganize, true);
  assert.equal(config.obsidianSync, false);
  assert.equal(config.budgetResetDay, 20);
  assert.equal(config.monthlyBudgetUsd, 50);
  assert.equal(config.workerUrl, "https://gleaner.me.workers.dev");
  assert.deepEqual(t.runs, [{ step: "login", args: [] }, { step: "deploy", args: [] },
    { step: "webhook", args: ["--set", "--url", "https://gleaner.me.workers.dev/telegram/webhook"] }]);
  const screen = [...t.said, ...t.asked].join("\n");
  for (const secret of SECRETS) assert.ok(!screen.includes(secret), "畫面上出現了憑證");
  assert.ok(screen.includes("@GleanerBot"));
});

test("自動稽核（ADR 0007 補充）：開了 Obsidian 同步才問，開啟後問間隔，Anthropic key 變成必填", async () => {
  const t = setup({
    // 語言、使用者 ID、自動分類、自動整理、Obsidian、自動稽核、間隔、收件匣、卡片資料庫、vault 資料夾、bucket、換月日、預算、時區、同時處理數、不部署
    answers: ["2", "987654321", "y", "n", "y", "y", "0", "1", INBOX, CARDS, "", "", "20", "50", "Asia/Taipei", "3", "n"],
    secrets: [TOKEN, NOTION, ANTHROPIC, YOUTUBE, ""],
  });
  assert.equal(await runWizard(t.io, t.deps), 0);
  const config = configOf(t);
  assert.equal(config.autoAudit, true);
  assert.equal(config.autoAuditDays, 1);
  assert.ok(t.asked.some((q) => q.includes("自動稽核")));
  assert.ok(t.asked.some((q) => q.includes("開了自動整理或自動稽核，所以必填")));
});

test("重跑：直接按 Enter 保留原本的值（憑證不重問內容，只說已設定）；不部署時列出之後的指令", async () => {
  const env = TEMPLATE.replace("TELEGRAM_BOT_TOKEN=", `TELEGRAM_BOT_TOKEN=${TOKEN}`)
    .replace("TELEGRAM_ALLOWED_USER_ID=", "TELEGRAM_ALLOWED_USER_ID=42")
    .replace("TELEGRAM_WEBHOOK_SECRET=", "TELEGRAM_WEBHOOK_SECRET=keep_me")
    .replace("NOTION_TOKEN=", `NOTION_TOKEN=${NOTION}`).replace("ANTHROPIC_API_KEY=", `ANTHROPIC_API_KEY=${ANTHROPIC}`)
    .replace("YOUTUBE_API_KEY=", `YOUTUBE_API_KEY=${YOUTUBE}`);
  const config = JSON.stringify({ "// 說明": "舊的說明", notionDataSource: INBOX, classify: true, autoOrganize: false,
    obsidianSync: false, budgetResetDay: 20, timezone: "Asia/Taipei", secretsFile: "../secrets/gleaner.env" });
  const t = setup({
    answers: ["1", "", "", "", "", "", "", "", "", "", "n"],
    secrets: ["", "", "", "", ""],
    files: { "/p/secrets/gleaner.env": env, "/p/repo/gleaner.config.json": config },
  });
  assert.equal(await runWizard(t.io, t.deps), 0);
  assert.equal(envOf(t).TELEGRAM_WEBHOOK_SECRET, "keep_me");
  assert.equal(envOf(t).TELEGRAM_BOT_TOKEN, TOKEN);
  assert.equal(envOf(t).TELEGRAM_ALLOWED_USER_ID, "42");
  const c = configOf(t);
  assert.equal(c["// 說明"], "舊的說明");
  assert.equal(c.budgetResetDay, 20);
  assert.equal(c.secretsFile, "../secrets/gleaner.env");
  assert.deepEqual(t.runs, []);
  assert.ok(t.said.join("\n").includes("npm run deploy"));
});

test("貼上資料庫網址：查出 data source 存它；缺欄位時列出，可以先略過", async () => {
  const db = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const t = setup({
    answers: ["2", "1", "y", "n", "n", `https://www.notion.so/me/Inbox-${db.replaceAll("-", "")}?v=1`, "s",
      "1", "100", "Asia/Taipei", "3", "n"],
    secrets: [TOKEN, NOTION, ANTHROPIC, YOUTUBE, ""],
    routes: {
      [`https://api.notion.com/v1/data_sources/${db}`]: [404, {}],
      [`https://api.notion.com/v1/databases/${db}`]: [200, { data_sources: [{ id: INBOX }] }],
      [`https://api.notion.com/v1/data_sources/${INBOX}`]: [200, { properties: props(INBOX_FIELDS) }],
    },
  });
  assert.equal(await runWizard(t.io, t.deps), 0);
  assert.equal(configOf(t).notionDataSource, INBOX);
  const screen = t.said.join("\n");
  assert.ok(screen.includes("分類時間"));
  assert.ok(screen.includes("date"));
});

test("自動建立（#53）：資料庫輸入 new，取名、貼父頁面、看過要建立的欄位並同意後才建立，存新的 data source", async () => {
  const page = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const t = setup({
    answers: ["2", "1", "y", "n", "n", "new", "收件匣（驗收）", "2", `https://www.notion.so/me/Home-${page.replaceAll("-", "")}`, "y",
      "1", "100", "Asia/Taipei", "3", "n"],
    secrets: [TOKEN, NOTION, ANTHROPIC, YOUTUBE, ""],
    routes: { "https://api.notion.com/v1/databases": [200, { id: "db", data_sources: [{ id: INBOX }] }] },
  });
  const posts: Array<{ url: string; body: any }> = [];
  const inner = t.deps.fetch;
  t.deps.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === "POST") posts.push({ url: String(input), body: JSON.parse(String(init.body)) });
    return inner(input, init);
  }) as typeof fetch;
  assert.equal(await runWizard(t.io, t.deps), 0);
  assert.equal(configOf(t).notionDataSource, INBOX);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].body.parent.page_id, page);
  assert.equal(posts[0].body.title[0].text.content, "收件匣（驗收）", "要用使用者取的名稱");
  const screen = t.said.join("\n");
  assert.ok(screen.includes("Status") && screen.includes("待整理"), "建立前要列出欄位與選項");
  assert.ok(screen.includes("已建立「收件匣（驗收）」"));
  assert.ok(screen.includes("插入內容"), "中文介面的權限名稱也要寫出來");
  for (const secret of SECRETS) assert.ok(!screen.includes(secret), "畫面上出現了憑證");
});

test("自動建立：不同意就不建立，改問既有的資料庫；建立失敗（頁面沒連到整合）時說明並重問", async () => {
  const page = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const t = setup({
    answers: ["2", "1", "n", "n", "n", "new", "", "2", page, "n", "new", "", "2", page, "y", INBOX, "1", "100", "Asia/Taipei", "3", "n"],
    secrets: [TOKEN, NOTION, ANTHROPIC, YOUTUBE, ""],
    routes: { "https://api.notion.com/v1/databases": [404, {}] },
  });
  let posts = 0;
  const inner = t.deps.fetch;
  t.deps.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === "POST") posts++;
    return inner(input, init);
  }) as typeof fetch;
  assert.equal(await runWizard(t.io, t.deps), 0);
  assert.equal(posts, 1, "不同意的那一次不能呼叫 API");
  assert.equal(configOf(t).notionDataSource, INBOX);
  assert.ok(t.said.join("\n").includes("找不到這個頁面") && t.said.join("\n").includes("Content access"), "要說明在 Content access 分頁勾選頁面");
});

test("補欄位（#53）：直接按 Enter 不寫入；輸入 a 補上缺少的欄位（含選用欄位）再檢查一次；型別不同的欄位不動，只說明", async () => {
  const t = setup({
    answers: ["2", "1", "y", "n", "n", INBOX, "", "a", "s", "1", "100", "Asia/Taipei", "3", "n"],
    secrets: [TOKEN, NOTION, ANTHROPIC, YOUTUBE, ""],
  });
  const patches: any[] = [];
  let fields: Record<string, string> = { ...INBOX_FIELDS, URL: "rich_text" };
  t.deps.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("https://api.telegram.org/")) return new Response(JSON.stringify({ ok: true, result: { username: "B" } }));
    if (url.startsWith("https://api.anthropic.com/")) return new Response("{}");
    if (init?.method === "PATCH") {
      const body = JSON.parse(String(init.body));
      patches.push(body);
      fields = { ...fields, ...Object.fromEntries(Object.entries(body.properties).map(([k, v]) => [k, Object.keys(v as object)[0]])) };
      return new Response("{}");
    }
    return new Response(JSON.stringify({ properties: props(fields) }));
  }) as typeof fetch;
  assert.equal(await runWizard(t.io, t.deps), 0);
  assert.equal(patches.length, 1);
  assert.deepEqual(Object.keys(patches[0].properties).sort(), [...Object.keys(CLASSIFY_FIELDS), "人工補充（工具／Skill）"].sort());
  assert.ok(!("URL" in patches[0].properties), "型別不同的欄位不能送出");
  const screen = t.said.join("\n");
  assert.ok(screen.includes("已補上"));
  assert.ok(screen.includes("URL"));
});

test("Telegram token 錯誤時說明並重問；使用者 ID 不是數字時重問", async () => {
  const t = setup({
    answers: ["2", "abc", "77", "n", "n", "n", INBOX, "1", "100", "Asia/Taipei", "3", "n"],
    secrets: ["999:wrong", TOKEN, NOTION, ANTHROPIC, YOUTUBE, ""],
  });
  assert.equal(await runWizard(t.io, t.deps), 0);
  assert.equal(envOf(t).TELEGRAM_BOT_TOKEN, TOKEN);
  assert.equal(envOf(t).TELEGRAM_ALLOWED_USER_ID, "77");
  assert.ok(t.said.some((s) => s.includes("token")));
});

test("設定值不合法（換月日超過 28、時區打錯）時說明並重問", async () => {
  const t = setup({
    answers: ["2", "1", "n", "n", "n", INBOX, "31", "5", "100", "Asia/Taipe", "Asia/Tokyo", "3", "n"],
    secrets: [TOKEN, NOTION, ANTHROPIC, YOUTUBE, ""],
  });
  assert.equal(await runWizard(t.io, t.deps), 0);
  assert.equal(configOf(t).budgetResetDay, 5);
  assert.equal(configOf(t).timezone, "Asia/Tokyo");
});

test("新手模式（#54）：沒開自動整理時 Anthropic 與 YouTube key 都能略過，並說明少了什麼", async () => {
  const t = setup({
    answers: ["2", "1", "y", "n", "n", INBOX, "1", "100", "Asia/Taipei", "3", "n"],
    secrets: [TOKEN, NOTION, "", "", ""],
  });
  assert.equal(await runWizard(t.io, t.deps), 0);
  assert.equal(envOf(t).ANTHROPIC_API_KEY, "");
  assert.equal(envOf(t).YOUTUBE_API_KEY, "");
  const screen = t.said.join("\n");
  assert.ok(screen.includes("Workers AI"));
  assert.ok(screen.includes("標題與作者"));
});

test("開了自動整理時 Anthropic key 是必要的：空白會重問", async () => {
  const t = setup({
    answers: ["2", "1", "y", "y", "n", INBOX, CARDS, "1", "100", "Asia/Taipei", "3", "n"],
    secrets: [TOKEN, NOTION, "", ANTHROPIC, YOUTUBE, ""],
  });
  assert.equal(await runWizard(t.io, t.deps), 0);
  assert.equal(envOf(t).ANTHROPIC_API_KEY, ANTHROPIC);
});

test("部署失敗時不設定 webhook，回傳部署的結束碼", async () => {
  const t = setup({
    answers: ["2", "1", "n", "n", "n", INBOX, "1", "100", "Asia/Taipei", "3", "y", "n"],
    secrets: [TOKEN, NOTION, ANTHROPIC, YOUTUBE, ""],
  });
  t.deps.run = async (step) => { t.runs.push({ step, args: [] }); return step === "deploy" ? 2 : 0; };
  assert.equal(await runWizard(t.io, t.deps), 2);
  assert.deepEqual(t.runs.map((r) => r.step), ["deploy"]);
});

test("setEnvValue：原地換值、保留註解、順序與換行；重複的行只留一行；沒有就加在最後", () => {
  assert.equal(setEnvValue("# 註解\r\nA=1\r\nB=2\r\nA=3\r\n", "A", "x"), "# 註解\r\nA=x\r\nB=2\r\n");
  assert.equal(setEnvValue("A=1\n", "C", "y"), "A=1\nC=y\n");
});

test("建在工作區最上層（#72）：用一次短期 PAT 建立，不存檔；之後請使用者在 Content access 勾選並撤銷 PAT", async () => {
  const PAT = "ntn_pat_short_lived";
  const t = setup({
    answers: ["2", "1", "n", "n", "n", "new", "", "1", "y", "", "1", "100", "Asia/Taipei", "3", "n"],
    secrets: [TOKEN, NOTION, PAT, ANTHROPIC, YOUTUBE, ""],
  });
  const posts: Array<{ auth: string; parent: any }> = [];
  const inner = t.deps.fetch;
  t.deps.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === "POST" && String(input).startsWith("https://api.notion.com/v1/databases")) {
      posts.push({ auth: (init.headers as Record<string, string>).Authorization, parent: JSON.parse(String(init.body)).parent });
      return new Response(JSON.stringify({ id: "db", data_sources: [{ id: INBOX }] }), { status: 200 });
    }
    return inner(input, init);
  }) as typeof fetch;
  assert.equal(await runWizard(t.io, t.deps), 0);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].parent.type, "workspace");
  assert.equal(posts[0].auth, `Bearer ${PAT}`, "最上層要用 PAT 建立，不是內部整合的 token");
  assert.equal(configOf(t).notionDataSource, INBOX);
  const screen = t.said.join("\n");
  assert.ok(screen.includes("7 天") && screen.includes("Workers"), "要說明 PAT 的期限與只勾 Notion API");
  assert.ok(screen.includes("內容存取權限") && screen.includes("撤銷"), "建好後要請使用者勾選資料庫並撤銷 PAT");
  assert.ok(!screen.includes(PAT), "畫面上出現了 PAT");
  for (const text of t.store.values()) assert.ok(!text.includes(PAT), "PAT 不能寫進任何檔案");
});

test("建在工作區最上層：收件匣與卡片都選最上層時，同一次執行只問一次 PAT", async () => {
  const PAT = "ntn_pat_short_lived";
  const t = setup({
    answers: ["2", "1", "n", "y", "n", "new", "", "1", "y", "", "new", "", "1", "y", "", "1", "100", "Asia/Taipei", "3", "n"],
    secrets: [TOKEN, NOTION, PAT, ANTHROPIC, YOUTUBE, ""],
  });
  const auths: string[] = [];
  const inner = t.deps.fetch;
  t.deps.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === "POST" && String(input).startsWith("https://api.notion.com/v1/databases")) {
      auths.push((init.headers as Record<string, string>).Authorization);
      return new Response(JSON.stringify({ id: "db", data_sources: [{ id: auths.length === 1 ? INBOX : CARDS }] }), { status: 200 });
    }
    return inner(input, init);
  }) as typeof fetch;
  assert.equal(await runWizard(t.io, t.deps), 0);
  assert.deepEqual(auths, [`Bearer ${PAT}`, `Bearer ${PAT}`], "卡片資料庫要沿用同一個 PAT");
  assert.equal(t.said.filter((s) => s.includes("個人存取權杖」（PAT）")).length, 1, "PAT 的說明只出現一次");
  assert.equal(configOf(t).notionDataSource, INBOX);
  assert.equal(configOf(t).cardsDataSource, CARDS);
  for (const text of t.store.values()) assert.ok(!text.includes(PAT), "PAT 不能寫進任何檔案");
});

test("建在工作區最上層：PAT 被拒絕時說明並重問；PAT 留空回到選位置", async () => {
  const page = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const t = setup({
    answers: ["2", "1", "n", "n", "n", "new", "", "1", "y", "1", "y", "2", page, "y", "1", "100", "Asia/Taipei", "3", "n"],
    secrets: [TOKEN, NOTION, "ntn_bad", "", ANTHROPIC, YOUTUBE, ""],
  });
  const parents: any[] = [];
  const inner = t.deps.fetch;
  t.deps.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === "POST" && String(input).startsWith("https://api.notion.com/v1/databases")) {
      const parent = JSON.parse(String(init.body)).parent;
      parents.push(parent);
      return parent.type === "workspace"
        ? new Response(JSON.stringify({ code: "unauthorized" }), { status: 401 })
        : new Response(JSON.stringify({ id: "db", data_sources: [{ id: INBOX }] }), { status: 200 });
    }
    return inner(input, init);
  }) as typeof fetch;
  assert.equal(await runWizard(t.io, t.deps), 0);
  assert.deepEqual(parents.map((p) => p.type), ["workspace", "page_id"]);
  assert.equal(configOf(t).notionDataSource, INBOX);
  assert.ok(t.said.join("\n").includes("PAT"));
});

test("YouTube key 無效時說明並重問，可以留空略過；Exa key 先問要不要花約 US$0.001 驗證", async () => {
  const t = setup({
    answers: ["2", "1", "n", "n", "n", INBOX, "y", "1", "100", "Asia/Taipei", "3", "n"],
    secrets: [TOKEN, NOTION, ANTHROPIC, "yt-wrong", "", "exa-good"],
    routes: { "https://www.googleapis.com/youtube/v3/videos?part=id&id=dQw4w9WgXcQ&key=yt-wrong": [400, {}] },
  });
  let exaCalls = 0;
  const inner = t.deps.fetch;
  t.deps.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).startsWith("https://api.exa.ai/")) exaCalls++;
    return inner(input, init);
  }) as typeof fetch;
  assert.equal(await runWizard(t.io, t.deps), 0);
  assert.equal(envOf(t).YOUTUBE_API_KEY, "");
  assert.equal(envOf(t).EXA_API_KEY, "exa-good");
  assert.equal(exaCalls, 1);
  const screen = t.said.join("\n");
  assert.ok(screen.includes("YouTube 不接受"));
  assert.ok(screen.includes("Exa API key 有效"));
  assert.ok(t.asked.some((q) => q.includes("0.001")));
});

test("Exa：不同意花費就不呼叫，key 照樣保存", async () => {
  const t = setup({
    answers: ["2", "1", "n", "n", "n", INBOX, "n", "1", "100", "Asia/Taipei", "3", "n"],
    secrets: [TOKEN, NOTION, ANTHROPIC, YOUTUBE, "exa-unchecked"],
  });
  let exaCalls = 0;
  const inner = t.deps.fetch;
  t.deps.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).startsWith("https://api.exa.ai/")) exaCalls++;
    return inner(input, init);
  }) as typeof fetch;
  assert.equal(await runWizard(t.io, t.deps), 0);
  assert.equal(exaCalls, 0);
  assert.equal(envOf(t).EXA_API_KEY, "exa-unchecked");
});

test("開了自動整理時 Anthropic key 的問題寫明為什麼必填", async () => {
  const t = setup({
    answers: ["2", "1", "y", "y", "n", INBOX, CARDS, "1", "100", "Asia/Taipei", "3", "n"],
    secrets: [TOKEN, NOTION, ANTHROPIC, YOUTUBE, ""],
  });
  assert.equal(await runWizard(t.io, t.deps), 0);
  assert.ok(t.asked.some((q) => q.includes("Anthropic API key") && q.includes("自動整理")));
});
