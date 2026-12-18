// 管理畫面（Telegram Mini App，#52 第一版：唯讀）：initData 驗證、路由與資料。全部用假資料，不連 Telegram 或 Notion。
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { INIT_DATA_MAX_AGE_SECONDS, verifyInitData } from "../src/miniapp/auth.ts";
import { INIT_DATA_HEADER, handleMiniApp, pageHtml, settingGroups } from "../src/miniapp/routes.ts";
import { usageSeries } from "../src/core/usage.ts";
import type { AuditActionResponse, CommandActionResponse, DashboardResponse, DomainActionResponse, ProgressResponse } from "../src/miniapp/types.ts";

const TOKEN = "123456:fake-token-for-miniapp-test";
const OWNER = 42;
const NOW = 1_800_000_000;
const encoder = new TextEncoder();

async function hmacHex(key: Uint8Array | string, data: string): Promise<{ hex: string; raw: Uint8Array }> {
  const k = await crypto.subtle.importKey("raw", typeof key === "string" ? encoder.encode(key) : key,
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const raw = new Uint8Array(await crypto.subtle.sign("HMAC", k, encoder.encode(data)));
  return { raw, hex: [...raw].map((b) => b.toString(16).padStart(2, "0")).join("") };
}

/** 照 Telegram 的做法簽一份 initData。signed 決定哪些欄位放進 data_check_string（預設：hash 以外全部）。 */
async function initData(fields: Record<string, string>, { token = TOKEN, exclude = [] as string[] } = {}): Promise<string> {
  const secret = (await hmacHex("WebAppData", token)).raw;
  const check = Object.entries(fields).filter(([k]) => !exclude.includes(k)).sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`).join("\n");
  const hash = (await hmacHex(secret, check)).hex;
  return new URLSearchParams({ ...fields, hash }).toString();
}

const user = (id: number) => JSON.stringify({ id, first_name: "Owner" });
const base = () => ({ auth_date: String(NOW - 60), query_id: "AAE-test", user: user(OWNER) });

describe("verifyInitData", () => {
  it("簽章正確、沒過期、是擁有者才通過", async () => {
    expect(await verifyInitData(await initData(base()), TOKEN, OWNER, NOW)).toEqual({ ok: true, userId: OWNER, authDate: NOW - 60 });
  });

  it("有 signature 欄位時，放進或不放進 data_check_string 都接受", async () => {
    const fields = { ...base(), signature: "c2lnbmF0dXJl" };
    expect((await verifyInitData(await initData(fields), TOKEN, OWNER, NOW)).ok).toBe(true);
    expect((await verifyInitData(await initData(fields, { exclude: ["signature"] }), TOKEN, OWNER, NOW)).ok).toBe(true);
  });

  it("改過任何欄位、用別的 Bot token 簽的都拒絕", async () => {
    const good = await initData(base());
    const tampered = good.replace(encodeURIComponent(user(OWNER)), encodeURIComponent(user(7)));
    expect(tampered).not.toBe(good);
    expect(await verifyInitData(tampered, TOKEN, OWNER, NOW)).toEqual({ ok: false, reason: "bad_signature" });
    expect(await verifyInitData(await initData(base(), { token: "999:other" }), TOKEN, OWNER, NOW))
      .toEqual({ ok: false, reason: "bad_signature" });
  });

  it("簽章正確但不是擁有者也拒絕", async () => {
    expect(await verifyInitData(await initData({ ...base(), user: user(7) }), TOKEN, OWNER, NOW))
      .toEqual({ ok: false, reason: "not_owner" });
    expect(await verifyInitData(await initData({ auth_date: String(NOW) }), TOKEN, OWNER, NOW))
      .toEqual({ ok: false, reason: "not_owner" });
  });

  it("太舊或時間在未來的拒絕", async () => {
    const old = await initData({ ...base(), auth_date: String(NOW - INIT_DATA_MAX_AGE_SECONDS - 1) });
    expect(await verifyInitData(old, TOKEN, OWNER, NOW)).toEqual({ ok: false, reason: "expired" });
    const future = await initData({ ...base(), auth_date: String(NOW + 3600) });
    expect(await verifyInitData(future, TOKEN, OWNER, NOW)).toEqual({ ok: false, reason: "expired" });
  });

  it("缺少、格式不對或重複欄位的拒絕，不需要 Bot token 以外的設定", async () => {
    expect(await verifyInitData(null, TOKEN, OWNER, NOW)).toEqual({ ok: false, reason: "missing" });
    expect(await verifyInitData(await initData(base()), "", OWNER, NOW)).toEqual({ ok: false, reason: "missing" });
    expect(await verifyInitData(await initData(base()), TOKEN, null, NOW)).toEqual({ ok: false, reason: "missing" });
    expect(await verifyInitData("auth_date=1&user=x", TOKEN, OWNER, NOW)).toEqual({ ok: false, reason: "malformed" });
    const good = await initData(base());
    expect(await verifyInitData(`${good}&auth_date=${NOW}`, TOKEN, OWNER, NOW)).toEqual({ ok: false, reason: "malformed" });
    expect(await verifyInitData("x".repeat(10_000), TOKEN, OWNER, NOW)).toEqual({ ok: false, reason: "malformed" });
  });
});

describe("管理畫面的路由", () => {
  const testEnv = () => ({ ...env, TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_ALLOWED_USER_ID: String(OWNER) }) as typeof env;
  const get = (path: string, headers: Record<string, string> = {}, method = "GET") =>
    handleMiniApp(new Request(`https://gleaner.test${path}`, { method, headers }), testEnv(), new URL(`https://gleaner.test${path}`));

  it("畫面本身不含資料，載入同網域的前端與 Telegram 的 JS，並設定 CSP", async () => {
    const res = (await exports.default.fetch("http://local/app"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    const html = await res.text();
    expect(html).toContain("https://telegram.org/js/telegram-web-app.js");
    expect(html).toContain("/app/app.js");
    const js = await exports.default.fetch("http://local/app/app.js");
    expect(js.headers.get("content-type")).toContain("text/javascript");
    expect((await js.text()).length).toBeGreaterThan(1000);
    expect((await exports.default.fetch("http://local/app/app.css")).headers.get("content-type")).toContain("text/css");
  });

  it("沒有 initData 或不是擁有者時回 401，不回任何資料", async () => {
    const none = await exports.default.fetch("http://local/app/api/dashboard");
    expect(none.status).toBe(401);
    expect(await none.json()).toEqual({ ok: false, error: "unauthorized" });
    const stranger = await get("/app/api/dashboard", { [INIT_DATA_HEADER]: await initData({ ...base(), auth_date: String(nowSeconds()),
      user: user(7) }) });
    expect(stranger?.status).toBe(401);
    const old = await get("/app/api/dashboard", { [INIT_DATA_HEADER]: await initData({ ...base(),
      auth_date: String(nowSeconds() - INIT_DATA_MAX_AGE_SECONDS - 10) }) });
    expect(await old?.json()).toEqual({ ok: false, error: "expired" });
  });

  it("擁有者拿到狀態、用量、設定、名單與稽核；設定裡沒有任何金鑰或 token 的值", async () => {
    const res = await get("/app/api/dashboard", { [INIT_DATA_HEADER]: await initData({ ...base(), auth_date: String(nowSeconds()) }) });
    expect(res?.status).toBe(200);
    expect(res?.headers.get("cache-control")).toBe("no-store");
    const raw = await res!.text();
    expect(raw).not.toContain(TOKEN);
    const body = JSON.parse(raw) as DashboardResponse;
    if (!body.ok) throw new Error(body.error);
    expect(body.data.status.some((lines) => lines[0] === "連線")).toBe(true);
    expect(body.data.usage.rows.length).toBeGreaterThan(0);
    expect(body.data.usage.days).toHaveLength(30);
    expect(body.data.usage.months).toHaveLength(12);
    expect(body.data.domains.allowed).toContain("youtube.com");
    expect(body.data.editable.map((s) => s.key)).toContain("GLEANER_MONTHLY_BUDGET_USD");
    expect(body.data.settings.map((g) => g.title)).toEqual(["版本", "要重新部署才能改", "Notion 與金鑰"]);
  });

  it("只接受 GET；其他路徑回 404，不是 /app 的路徑交給其他路由", async () => {
    expect((await get("/app/api/dashboard", {}, "POST"))?.status).toBe(405);
    expect((await get("/app/nothing"))?.status).toBe(404);
    expect(await get("/application")).toBeNull();
    expect(await get("/")).toBeNull();
  });
});

describe("管理畫面第二版：網域名單的增刪", () => {
  const testEnv = () => ({ ...env, TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_ALLOWED_USER_ID: String(OWNER) }) as typeof env;
  const post = async (body: string, { owner = true, type = "application/json" } = {}) => {
    const headers: Record<string, string> = { "content-type": type };
    if (owner) headers[INIT_DATA_HEADER] = await initData({ ...base(), auth_date: String(nowSeconds()) });
    const url = "https://gleaner.test/app/api/domains";
    return (await handleMiniApp(new Request(url, { method: "POST", headers, body }), testEnv(), new URL(url)))!;
  };
  const act = async (action: string, host: string) => {
    const res = await post(JSON.stringify({ action, host }));
    expect(res.status).toBe(200);
    const body = await res.json() as DomainActionResponse;
    if (!body.ok) throw new Error(body.error);
    return body.result;
  };

  it("不是擁有者回 401，不改名單；GET 回 405", async () => {
    const res = await post(JSON.stringify({ action: "block", host: "stranger.example" }), { owner: false });
    expect(res.status).toBe(401);
    expect((await act("unblock", "stranger.example")).done).toBe(false);
    const url = "https://gleaner.test/app/api/domains";
    expect((await handleMiniApp(new Request(url), testEnv(), new URL(url)))?.status).toBe(405);
  });

  it("格式不對的請求回 400：不是 JSON、未知的動作、缺網域、太長", async () => {
    expect((await post("action=block&host=a.example", { type: "application/x-www-form-urlencoded" })).status).toBe(400);
    expect((await post("{")).status).toBe(400);
    expect((await post(JSON.stringify({ action: "drop", host: "a.example" }))).status).toBe(400);
    expect((await post(JSON.stringify({ action: "block", host: " " }))).status).toBe(400);
    expect((await post(JSON.stringify({ action: "block", host: "a".repeat(3000) }))).status).toBe(400);
  });

  it("加入、移除讀不到的網站；網址也可以；看不懂的不改", async () => {
    const added = await act("block", "https://www.Edit-Test.example/post/1");
    expect(added).toMatchObject({ done: true, confirm: false, host: "edit-test.example" });
    expect(added.domains.blocked.map((d) => d.host)).toContain("edit-test.example");
    const removed = await act("unblock", "edit-test.example");
    expect(removed.done).toBe(true);
    expect(removed.domains.blocked.map((d) => d.host)).not.toContain("edit-test.example");
    expect(await act("unblock", "edit-test.example")).toMatchObject({ done: false, message: "讀不到的網站裡沒有 edit-test.example。" });
    expect(await act("block", "not a domain")).toMatchObject({ done: false, host: null });
  });

  it("白名單：加入、移出；封鎖白名單上的網域要先確認，確認後用 forceblock", async () => {
    const allowed = await act("allow", "allow-test.example");
    expect(allowed.done).toBe(true);
    expect(allowed.domains.allowed).toContain("allow-test.example");
    const asked = await act("block", "allow-test.example");
    expect(asked).toMatchObject({ done: false, confirm: true, host: "allow-test.example" });
    expect(asked.domains.blocked.map((d) => d.host)).not.toContain("allow-test.example");
    const forced = await act("forceblock", "allow-test.example");
    expect(forced.done).toBe(true);
    expect(forced.domains.allowed).not.toContain("allow-test.example");
    expect(forced.domains.blocked.map((d) => d.host)).toContain("allow-test.example");
    await act("unblock", "allow-test.example");
    expect((await act("unallow", "youtube.com")).domains.allowed).not.toContain("youtube.com");
    expect((await act("allow", "youtube.com")).domains.allowed).toContain("youtube.com");
  });
});

describe("管理畫面第三版：動作按鈕的路由", () => {
  const testEnv = () => ({ ...env, TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_ALLOWED_USER_ID: String(OWNER) }) as typeof env;
  const url = "https://gleaner.test/app/api/commands";
  const post = async (body: string, { owner = true, type = "application/json" } = {}) => {
    const headers: Record<string, string> = { "content-type": type };
    if (owner) headers[INIT_DATA_HEADER] = await initData({ ...base(), auth_date: String(nowSeconds()) });
    return (await handleMiniApp(new Request(url, { method: "POST", headers, body }), testEnv(), new URL(url)))!;
  };

  it("不是擁有者回 401；GET 回 405；格式不對或未知的動作回 400", async () => {
    expect((await post(JSON.stringify({ action: "retry" }), { owner: false })).status).toBe(401);
    expect((await handleMiniApp(new Request(url), testEnv(), new URL(url)))?.status).toBe(405);
    expect((await post("action=retry", { type: "application/x-www-form-urlencoded" })).status).toBe(400);
    expect((await post("[")).status).toBe(400);
    expect((await post("null")).status).toBe(400);
    expect((await post(JSON.stringify({ action: "status" }))).status).toBe(400);
    expect((await post(JSON.stringify({ action: "retry", pad: "a".repeat(3000) }))).status).toBe(400);
  });

  it("進度：不是擁有者回 401；擁有者拿到匯出與補讀的進度", async () => {
    const purl = "https://gleaner.test/app/api/progress";
    expect((await handleMiniApp(new Request(purl), testEnv(), new URL(purl)))?.status).toBe(401);
    const headers = { [INIT_DATA_HEADER]: await initData({ ...base(), auth_date: String(nowSeconds()) }) };
    const res = (await handleMiniApp(new Request(purl, { headers }), testEnv(), new URL(purl)))!;
    expect(res.status).toBe(200);
    const body = await res.json() as ProgressResponse;
    expect(body.ok && "export" in body.progress && "backfill" in body.progress).toBe(true);
  });

  it("稽核動作：不是擁有者回 401；GET 回 405；格式不對回 400；找不到那批時照實說明", async () => {
    const aurl = "https://gleaner.test/app/api/audit";
    const send = async (body: string, owner = true) => {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (owner) headers[INIT_DATA_HEADER] = await initData({ ...base(), auth_date: String(nowSeconds()) });
      return (await handleMiniApp(new Request(aurl, { method: "POST", headers, body }), testEnv(), new URL(aurl)))!;
    };
    expect((await send(JSON.stringify({ action: "apply", batch: 1 }), false)).status).toBe(401);
    expect((await handleMiniApp(new Request(aurl), testEnv(), new URL(aurl)))?.status).toBe(405);
    for (const bad of [{ action: "drop", batch: 1 }, { action: "apply" }, { action: "apply", batch: 0 }, { action: "apply", batch: 1.5 },
      { action: "apply", batch: "1" }, { action: "apply", batch: 1, n: 0 }, { action: "apply", batch: 1, n: 101 },
      { action: "cancel", batch: 1, n: 1 }]) {
      expect((await send(JSON.stringify(bad))).status).toBe(400);
    }
    const res = await send(JSON.stringify({ action: "apply", batch: 987654 }));
    expect(res.status).toBe(200);
    const body = await res.json() as AuditActionResponse;
    expect(body.ok && body.result.done).toBe(false);
  });

  it("擁有者按「重試」拿到結果文字", async () => {
    const res = await post(JSON.stringify({ action: "retry" }));
    expect(res.status).toBe(200);
    const body = await res.json() as CommandActionResponse;
    expect(body.ok && typeof body.result.message === "string" && body.result.confirm === null).toBe(true);
  });
});

describe("管理畫面的資料", () => {
  it("網域名單與稽核紀錄：每筆建議標出套用結果", async () => {
    const stub = env.INBOX.get(env.INBOX.newUniqueId());
    await runInDurableObject(stub, (instance) => {
      instance.clock = () => NOW;
      instance.domains.forceBlock("blocked.example", NOW);
      instance.domains.allow("mine.example", NOW);
      const run = instance.sql.exec<{ id: number }>(
        "INSERT INTO audit_runs (message_id, cards, judged, total, at) VALUES ('m1', 120, 20, 40, ?) RETURNING id", NOW).one().id;
      const change = (title: string) => ({ pageId: `p-${title}`, title, from: { category: "AI", tags: ["舊"] },
        to: { category: "AI", tags: ["新"] }, reason: "理由" });
      instance.sql.exec(`INSERT INTO audit_batches (run, seq, state, changes, results, message_id) VALUES (?, 1, 'applied', ?, ?, 'm1')`, run,
        JSON.stringify([change("甲"), change("乙"), change("丙")]),
        JSON.stringify([{ n: 1, title: "甲", result: "applied" }, { n: 3, title: "丙", result: "failed" }]));
      instance.sql.exec(`INSERT INTO audit_batches (run, seq, state, changes, message_id) VALUES (?, 2, 'shown', ?, 'm1:b2')`, run,
        JSON.stringify([change("丁")]));
      // 先判斷好、還沒給使用者看的批次不列。
      instance.sql.exec(`INSERT INTO audit_batches (run, seq, state, changes) VALUES (?, 3, 'judged', ?)`, run,
        JSON.stringify([change("戊")]));
    });
    const data = await stub.dashboard();
    expect(data.domains.blocked.map((d) => d.host)).toEqual(["blocked.example"]);
    expect(data.domains.blocked[0].status).toBeNull();
    expect(data.domains.allowed).toContain("mine.example");
    expect(data.audits).toHaveLength(1);
    expect(data.audits[0]).toMatchObject({ cards: 120, judged: 20, total: 40 });
    expect(data.audits[0].batches.map((b) => [b.canApply, b.items.map((i) => [i.n, i.title, i.result])])).toEqual([
      [false, [[1, "甲", "applied"], [2, "乙", "skipped"], [3, "丙", "failed"]]], [true, [[1, "丁", "open"]]]]);
  });

  it("用量圖表：每天的最高項目與每月的 Claude 花費，算法和 /usage history 相同", () => {
    const today = new Date(NOW * 1000).toISOString().slice(0, 10);
    const month = today.slice(0, 7);
    const series = usageSeries([
      { period: today, metric: "do_rows_written", amount: 85_000 },
      { period: today, metric: "do_rows_read", amount: 1_000_000 },
      { period: today, metric: "claude_classify_usd", amount: 0.5 },
      { period: today, metric: "claude_organize_usd", amount: 1.25 },
    ], NOW, 7);
    expect(series.days).toHaveLength(7);
    expect(series.days[6]).toMatchObject({ period: today, top: { label: "資料庫寫入", pct: 85 } });
    expect(series.days[6].daily).toEqual({ do_rows_read: 20, do_rows_written: 85 });
    expect(series.days[0].top).toBeNull();
    expect(series.months[11].period).toBe(month);
    expect(series.months[11].claudeUsd).toEqual({ classify: 0.5, organize: 1.25, audit: 0 });
  });

  it("版本區塊列出打開的 Worker 網址、版本 ID 前 8 碼與建立時間（#234）", () => {
    const meta = { id: "be690eb8-0171-431f-9d06-45d14d2c0c7e", tag: "", timestamp: "2026-12-18T07:13:28.000Z" };
    const groups = settingGroups({ ...env, GLEANER_TIMEZONE: "Asia/Taipei", CF_VERSION_METADATA: meta } as typeof env,
      "https://gleaner-release-test.example.workers.dev");
    const version = groups.find((g) => g.title === "版本")!;
    const flat = Object.fromEntries(version.items.map((i) => [i.label, i.value]));
    expect(flat["Worker 網址"]).toBe("gleaner-release-test.example.workers.dev");
    expect(flat["Worker 版本"]).toBe("be690eb8（12/18 15:13 建立）");
    // 沒有 Version metadata 或網址時不猜。
    const bare = Object.fromEntries(settingGroups({ ...env, CF_VERSION_METADATA: undefined } as unknown as typeof env).find((g) => g.title === "版本")!.items.map((i) => [i.label, i.value]));
    expect(bare["Worker 網址"]).toBe("--");
    expect(bare["Worker 版本"]).toBe("--");
  });

  it("畫面記下載入時的 Worker 版本，前端拿來和資料的版本比對，看得出是不是快取的舊畫面（#234）", () => {
    const html = pageHtml("be690eb8-0171-431f-9d06-45d14d2c0c7e");
    expect(html).toContain('<meta name="gleaner-version" content="be690eb8-0171-431f-9d06-45d14d2c0c7e">');
    expect(html).toContain("/app/app.js?v=be690eb8");
    // 版本 ID 只接受英數與連字號，其他字元不會進 HTML。
    expect(pageHtml('"><script>')).toContain('<meta name="gleaner-version" content="">');
  });

  it("設定只列開關、數字與有沒有設定", () => {
    const groups = settingGroups({ ...env, GLEANER_CLASSIFY: "1", ANTHROPIC_API_KEY: "sk-ant-secret-value",
      NOTION_CARDS_DATA_SOURCE_ID: "11111111-2222-3333-4444-555555555555" } as typeof env);
    const text = JSON.stringify(groups);
    expect(text).not.toContain("sk-ant-secret-value");
    expect(text).not.toContain("11111111-2222");
    const flat = Object.fromEntries(groups.flatMap((g) => g.items.map((i) => [i.label, i.value])));
    expect(flat["時區"]).toBeDefined();
    expect(flat["自動分類"]).toBeUndefined();
    expect(flat["Anthropic API key"]).toBe("已設定");
    expect(flat["YouTube API key"]).toBe("沒有設定");
    expect(flat["卡片資料庫"]).toBe("已設定");
  });
});

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}
