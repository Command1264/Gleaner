// 額度用完時把分享暫存到 R2（2026-12-01 使用者決定）：回 200 讓 Telegram 繼續送後面的訊息，恢復後由排程補存。
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index.ts";
import wranglerText from "../wrangler.jsonc?raw";
import { DRAIN_CRON, DRAIN_LOOPS, DRAIN_PER_RUN, FAILED_PREFIX, MAX_REPLAY_ATTEMPTS, OVERFLOW_PREFIX, drainOverflow, overflowCounts, overflowKey,
  stashShare } from "../src/overflow.ts";
import type { NotionClient, ReadyEvent, TelegramClient } from "../src/inbox/host.ts";
import { parseUpdate } from "../src/core/message.ts";
import { statusText } from "../src/core/status-text.ts";
import { withOrganize } from "../src/core/reply-text.ts";
import { VaultDO, vaultConfig } from "../src/vault-do.ts";
import { INGEST_COMMITTED } from "../src/quota-fallback.ts";
import { deriveVaultKey, vaultCipher, type VaultCipher } from "../src/vault-crypt.ts";
import { handleWebhook } from "../src/webhook.ts";
import type { ParsedShare } from "../src/core/message.ts";

const QUOTA = new Error("Exceeded allowed rows read in Durable Objects free tier.");
const NOW = Date.UTC(2026, 10, 30, 19, 30) / 1000;

/** 只實作用到的 R2 方法；內容存在記憶體。 */
class FakeBucket {
  objects = new Map<string, Uint8Array>();
  meta = new Map<string, Record<string, string>>();
  failPut = false;
  uploaded = new Date();
  async put(key: string, value: Uint8Array, options: { customMetadata?: Record<string, string> } = {}) {
    if (this.failPut) throw new Error("r2_down");
    this.objects.set(key, new Uint8Array(value));
    this.meta.set(key, options.customMetadata ?? {});
    return {};
  }
  async get(key: string) {
    const bytes = this.objects.get(key);
    return bytes ? { arrayBuffer: async () => bytes.slice().buffer, customMetadata: this.meta.get(key) ?? {} } : null;
  }
  async list({ prefix = "", limit = 1000 }: { prefix?: string; limit?: number } = {}) {
    const keys = [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort();
    return { objects: keys.slice(0, limit).map((key) => ({ key, uploaded: this.uploaded })), truncated: keys.length > limit };
  }
  async delete(key: string) { this.objects.delete(key); this.meta.delete(key); }
}
const asBucket = (b: FakeBucket) => b as unknown as R2Bucket; // 測試只用到 put／get／list／delete

// 金鑰推導（scrypt）很慢，整個檔案只做一次。
let keyPromise: Promise<string> | null = null;
const testKey = (): Promise<string> => (keyPromise ??= deriveVaultKey("overflow-test-not-real"));
let cipherPromise: Promise<VaultCipher> | null = null;
function cipher(): Promise<VaultCipher> {
  cipherPromise ??= testKey().then((key) => {
    const c = vaultCipher(key);
    if (!c) throw new Error("cipher");
    return c;
  });
  return cipherPromise;
}

function share(id: number, text = `https://example.com/${id}`): ParsedShare {
  return { id: `42:${id}`, chatId: 42, text, kind: "links", receivedAt: "2026-11-30T19:30:00.000Z",
    sharedAt: "2026-11-30T19:30:00.000Z", events: [] };
}

describe("暫存與補存", () => {
  it("暫存的內容有加密（R2 上看不到網址），key 依 update_id 排序，放在 Obsidian 同步範圍以外", async () => {
    const bucket = new FakeBucket();
    await stashShare(asBucket(bucket), await cipher(), { updateId: 7, share: share(7), receivedAt: "2026-11-30T19:30:00.000Z" });
    expect([...bucket.objects.keys()]).toEqual([overflowKey(7)]);
    expect(overflowKey(7).startsWith(OVERFLOW_PREFIX)).toBe(true);
    expect(overflowKey(7) < overflowKey(10)).toBe(true);
    const raw = new TextDecoder().decode(bucket.objects.get(overflowKey(7)));
    expect(raw).not.toContain("example.com");
  });

  it("補存：依順序交給 InboxDO，成功的才刪掉", async () => {
    const bucket = new FakeBucket();
    const c = await cipher();
    for (const id of [12, 3, 7]) await stashShare(asBucket(bucket), c, { updateId: id, share: share(id), receivedAt: "t" });
    const seen: number[] = [];
    const inbox = { ingest: async (updateId: number, s: ParsedShare | null) => { seen.push(updateId); expect(s?.id).toBe(`42:${updateId}`); return {}; } };
    const result = await drainOverflow({ bucket: asBucket(bucket), cipher: c, inbox });
    expect(seen).toEqual([3, 7, 12]);
    expect(result).toEqual({ replayed: 3, stopped: null, more: false });
    expect(bucket.objects.size).toBe(0);
  });

  it("額度還沒恢復（或存入後才出錯）：停下來、保留暫存，下次排程再試", async () => {
    const bucket = new FakeBucket();
    const c = await cipher();
    for (const id of [1, 2]) await stashShare(asBucket(bucket), c, { updateId: id, share: share(id), receivedAt: "t" });
    const quota = await drainOverflow({ bucket: asBucket(bucket), cipher: c, inbox: { ingest: async () => { throw QUOTA; } } });
    expect(quota).toEqual({ replayed: 0, stopped: "quota", more: false });
    const committed = await drainOverflow({ bucket: asBucket(bucket), cipher: c,
      inbox: { ingest: async () => { throw new Error(`${INGEST_COMMITTED}: ${QUOTA.message}`); } } });
    expect(committed).toEqual({ replayed: 0, stopped: "quota", more: false });
    expect(bucket.objects.size).toBe(2);
  });

  it("其他錯誤：保留那一筆、記下次數、繼續下一筆；失敗太多次就移到失敗資料夾，不擋後面的（egm 審查）", async () => {
    const bucket = new FakeBucket();
    const c = await cipher();
    for (const id of [1, 2]) await stashShare(asBucket(bucket), c, { updateId: id, share: share(id), receivedAt: "t" });
    const inbox = { ingest: async (updateId: number) => { if (updateId === 1) throw new TypeError("bug"); return {}; } };
    expect(await drainOverflow({ bucket: asBucket(bucket), cipher: c, inbox })).toEqual({ replayed: 1, stopped: null, more: false });
    expect([...bucket.objects.keys()]).toEqual([overflowKey(1)]);
    expect(bucket.meta.get(overflowKey(1))).toEqual({ attempts: "1" });
    for (let i = 1; i < MAX_REPLAY_ATTEMPTS; i++) await drainOverflow({ bucket: asBucket(bucket), cipher: c, inbox });
    expect([...bucket.objects.keys()]).toEqual([`${FAILED_PREFIX}${overflowKey(1).slice(OVERFLOW_PREFIX.length)}`]);
  });

  it("讀不出來的暫存：直接移到失敗資料夾（保留給人工檢查），不擋後面的", async () => {
    const bucket = new FakeBucket();
    const c = await cipher();
    bucket.objects.set(overflowKey(1), new TextEncoder().encode("not encrypted"));
    await stashShare(asBucket(bucket), c, { updateId: 2, share: share(2), receivedAt: "t" });
    const seen: number[] = [];
    const inbox = { ingest: async (updateId: number) => { seen.push(updateId); return {}; } };
    expect(await drainOverflow({ bucket: asBucket(bucket), cipher: c, inbox })).toEqual({ replayed: 1, stopped: null, more: false });
    expect(seen).toEqual([2]);
    expect([...bucket.objects.keys()]).toEqual([`${FAILED_PREFIX}${overflowKey(1).slice(OVERFLOW_PREFIX.length)}`]);
  });

  it("vault 資料夾不能設成暫存資料夾（否則暫存會被同步或被當成卡片處理）", () => {
    const env = { GLEANER_VAULT_BASE: "_gleaner-overflow", VAULT_BUCKET: {}, NOTION_CARDS_DATA_SOURCE_ID: "x" } as unknown as Env; // 只看資料夾檢查
    expect(vaultConfig(env).missing).toContain("GLEANER_VAULT_BASE");
  });
});

describe("排程補存在 VaultDO 執行（Worker 的排程只有 10 ms CPU，每筆解密約 3 ms）", () => {
  it("暫存超過 10 筆：一次排程全部補完，照原本的順序", async () => {
    const bucket = new FakeBucket();
    const c = await cipher();
    const ids = Array.from({ length: 12 }, (_, i) => i + 1);
    for (const id of ids) await stashShare(asBucket(bucket), c, { updateId: id, share: share(id), receivedAt: "t" });
    const seen: number[] = [];
    await runInDurableObject(env.VAULT.get(env.VAULT.idFromName("overflow")), async (_, state) => {
      const vault = new VaultDO(state, env);
      Object.assign(vault, { bucket: asBucket(bucket), cipher: c, inbox: { ingest: async (id: number) => { seen.push(id); return {}; } } });
      // 沒開卡片匯出、用量暫停時，暫存的分享照樣要補存。
      expect(vault.missing.length).toBeGreaterThan(0);
      vault.setMeta("usage_break_until", Date.now() / 1000 + 3600);
      expect(await vault.drainOverflow()).toEqual({ replayed: 12, stopped: null, more: false });
    });
    expect(seen).toEqual(ids);
    expect(bucket.objects.size).toBe(0);
  });

  it("沒有金鑰或 R2：不補存、不出錯", async () => {
    await runInDurableObject(env.VAULT.get(env.VAULT.idFromName("overflow-off")), async (_, state) => {
      const vault = new VaultDO(state, env);
      Object.assign(vault, { bucket: null, cipher: null });
      expect(await vault.drainOverflow()).toEqual({ replayed: 0, stopped: null, more: false });
    });
  });

  function scheduled(results: Array<{ more: boolean }>) {
    const calls = { drains: 0, scans: 0 };
    const vault = { idFromName: (name: string) => name, get: () => ({ scan: async () => { calls.scans++; },
      drainOverflow: async () => results[calls.drains++] ?? { more: false } }) };
    const run = async (cron: string, bucket: FakeBucket | undefined = new FakeBucket()) => {
      const waits: Promise<unknown>[] = [];
      const ctx = { waitUntil: (p: Promise<unknown>) => { waits.push(p); } } as unknown as ExecutionContext; // 排程只用到 waitUntil
      await worker.scheduled({ cron } as ScheduledController, { VAULT: vault, VAULT_BUCKET: bucket } as unknown as Env, ctx); // 只看補存的呼叫
      await Promise.all(waits);
    };
    return { calls, run, vault };
  }

  it("一批做完還有就立刻接下一批，不等下一次排程；有次數上限", async () => {
    const t = scheduled([{ more: true }, { more: true }, { more: false }]);
    await t.run("*/15 * * * *");
    expect(t.calls).toEqual({ drains: 3, scans: 1 });
    const endless = scheduled(Array.from({ length: 50 }, () => ({ more: true })));
    await endless.run("*/15 * * * *");
    expect(endless.calls.drains).toBe(DRAIN_LOOPS);
  });

  it("額度重設後的排程只補存，不做其他例行工作；wrangler.jsonc 有登記同一個時間", async () => {
    const t = scheduled([]);
    await t.run(DRAIN_CRON);
    expect(t.calls).toEqual({ drains: 1, scans: 0 });
    expect(wranglerText).toContain(JSON.stringify(DRAIN_CRON));
  });

  it("沒有綁定 R2 的部署不補存", async () => {
    const t = scheduled([]);
    const waits: Promise<unknown>[] = [];
    await worker.scheduled({ cron: "*/15 * * * *" } as ScheduledController, { VAULT: t.vault } as unknown as Env,
      { waitUntil: (p: Promise<unknown>) => { waits.push(p); } } as unknown as ExecutionContext); // 只看補存的呼叫
    await Promise.all(waits);
    expect(t.calls.drains).toBe(0);
  });
});

/** 記下補存時送出的通知與修改。 */
class FakeNotices {
  notes: string[] = [];
  edits: Array<{ text: string; id: number }> = [];
  async notify(_chat: number, text: string) { this.notes.push(text); return 1; }
  async edit(_chat: number, text: string, id: number) { this.edits.push({ text, id }); return id; }
}

describe("每一則暫存的分享都看得到結果", () => {
  const put = async (bucket: FakeBucket, id: number, notice?: number) => {
    await stashShare(asBucket(bucket), await cipher(), { updateId: id, share: share(id), receivedAt: "t" });
    if (notice) bucket.meta.set(overflowKey(id), { notice: String(notice) });
  };

  it("補存時把「已暫存」那則回覆的編號一起交給 InboxDO；沒有編號的照舊；開始時通知一次", async () => {
    const bucket = new FakeBucket();
    await put(bucket, 1, 501);
    await put(bucket, 2);
    const seen: Array<number | null | undefined> = [];
    const telegram = new FakeNotices();
    await drainOverflow({ bucket: asBucket(bucket), cipher: await cipher(), telegram,
      inbox: { ingest: async (_id, _share, _at, notice) => { seen.push(notice); return {}; } } });
    expect(seen).toEqual([501, null]);
    expect(telegram.notes).toEqual(["Cloudflare 免費額度恢復了，暫存的 2 則分享開始存入 Notion。每一則的結果會更新在各自的回覆上。"]);
    expect(telegram.notes[0]).not.toContain("已存入");
  });

  it("一直補存失敗：重試時保留編號；放棄時把那則回覆改成「沒有存入」，請使用者再傳", async () => {
    const bucket = new FakeBucket();
    await put(bucket, 1, 501);
    const telegram = new FakeNotices();
    const run = async () => drainOverflow({ bucket: asBucket(bucket), cipher: await cipher(), telegram,
      inbox: { ingest: async () => { throw new TypeError("bug"); } } });
    await run();
    expect(bucket.meta.get(overflowKey(1))).toEqual({ notice: "501", attempts: "1" });
    expect(telegram.edits).toEqual([]);
    for (let i = 1; i < MAX_REPLAY_ATTEMPTS; i++) await run();
    expect(telegram.edits).toEqual([{ id: 501, text: "這則分享沒有存入：額度恢復後試了 5 次都失敗。請再傳一次。" }]);
    expect(telegram.notes).toEqual([]);
  });

  it("還有下一批才回報 more；這一批有失敗的就不立刻重試", async () => {
    const bucket = new FakeBucket();
    for (const id of [1, 2, 3]) await put(bucket, id);
    const c = await cipher();
    const ok = { ingest: async () => ({}) };
    const bad = { ingest: async () => { throw new TypeError("bug"); } };
    expect(await drainOverflow({ bucket: asBucket(bucket), cipher: c, inbox: bad, limit: 2 })).toEqual({ replayed: 0, stopped: null, more: false });
    expect(await drainOverflow({ bucket: asBucket(bucket), cipher: c, inbox: ok, limit: 2 })).toEqual({ replayed: 2, stopped: null, more: true });
    expect(await drainOverflow({ bucket: asBucket(bucket), cipher: c, inbox: ok, limit: 2 })).toEqual({ replayed: 1, stopped: null, more: false });
    expect(DRAIN_PER_RUN).toBe(100);
  });

  it("計數：還在暫存的與最近 7 天沒有存入的", async () => {
    const bucket = new FakeBucket();
    await put(bucket, 1);
    await put(bucket, 2);
    await bucket.put(`${FAILED_PREFIX}x`, new Uint8Array());
    expect(await overflowCounts(asBucket(bucket), Date.now())).toEqual({ waiting: 2, failed: 1 });
    expect(await overflowCounts(asBucket(bucket), Date.now() + 8 * 86400_000)).toEqual({ waiting: 2, failed: 0 });
  });

  it("/status 列出暫存中與沒有存入的；都沒有時不寫", () => {
    const text = (stash: { waiting: number; failed: number } | null) => statusText({ events: { done: 3 }, repliesNeedingCheck: 0,
      notion: { state: "ok" }, lastWrittenSeconds: 0, oldestWaitingSeconds: null, stash });
    expect(text({ waiting: 12, failed: 1 })).toContain("暫存中：12 則還沒存入，會自動補存\n最近 7 天沒有存入：1 則，請把那幾則再傳一次");
    expect(text({ waiting: 0, failed: 0 })).toBe(text(null));
    expect(text(null)).not.toContain("暫存");
  });

  it("不寫排第幾時只有「排隊中。」（很多則各自一個回覆時，不會每輪都改全部）", () => {
    const base = { text: "已存入 Notion 收件匣。", final: true, progress: false };
    expect(withOrganize(base, [{ kind: "queued" }], "undo:").text).toBe("已存入 Notion 收件匣。\n排隊中。");
    expect(withOrganize(base, [{ kind: "queued", ahead: 0 }], "undo:").text).toContain("排隊中，下一則就輪到。");
  });

  it("InboxDO：同時補存的分享各自更新自己的回覆，不併成一批、不另外發訊息；之後的新分享也不併進來", async () => {
    const stub = env.INBOX.get(env.INBOX.newUniqueId());
    const pages = new Map<string, string>();
    const notion = { token: "t", source: "s", find: async (key: string) => pages.get(key) ?? null, pageState: async () => "live",
      hasEvent: async () => true, probe: async () => {}, append: async () => {},
      create: async (event: ReadyEvent) => { pages.set(event.source_key, `p${pages.size}`); return `p${pages.size - 1}`; } };
    const edits: Array<{ id: number; text: string }> = [];
    const sent: number[] = [];
    const telegram = { token: "t", notify: async () => 1, edit: async (_c: number, text: string, id: number) => { edits.push({ id, text }); return id; },
      send: async (_c: number, _t: string, replyTo: number) => { sent.push(replyTo); return 900 + sent.length; } };
    const parsed = async (id: number) => (await parseUpdate(update(id, `https://example.com/${id}`), 42, NOW)).share;
    let now = NOW;
    await runInDurableObject(stub, (instance) => {
      // 假 client 只實作這個測試會用到的方法。
      Object.assign(instance, { notion: notion as unknown as NotionClient, telegram: telegram as unknown as TelegramClient, owner: 42,
        immediateWrite: false, clock: () => now });
    });
    for (const id of [1, 2, 3]) await stub.ingest(id, await parsed(id), "2026-12-01T00:00:00.000Z", 500 + id);
    await stub.ingest(4, await parsed(4), "2026-12-01T00:00:00.000Z");
    for (let i = 0; i < 6; i++) { await runInDurableObject(stub, (instance) => instance.alarm()); now += 20; }
    for (const id of [501, 502, 503]) expect(edits.filter((e) => e.id === id).at(-1)?.text).toMatch(/^已存入 Notion/u);
    expect(sent).toEqual([4]);
  });
});

// webhook：額度用完時的分享先暫存再回 200；暫存不了（沒有金鑰或 R2 出錯）時照舊回 500 讓 Telegram 重送。
const OWNER = 42;
const SECRET = "test-secret";
function request(update: unknown): Request {
  return new Request("http://local/telegram/webhook", { method: "POST", body: JSON.stringify(update),
    headers: { "content-type": "application/json", "X-Telegram-Bot-Api-Secret-Token": SECRET } });
}
function update(id: number, text: string) {
  return { update_id: id, message: { message_id: id, date: NOW, from: { id: OWNER }, chat: { id: OWNER, type: "private" }, text } };
}
async function setup({ key = true, bucket = new FakeBucket(), appKey = null as string | null, vaultDown = false } = {}) {
  const sent: string[] = [];
  const env = {
    TELEGRAM_BOT_TOKEN: "fake-token", TELEGRAM_ALLOWED_USER_ID: String(OWNER), TELEGRAM_WEBHOOK_SECRET: SECRET,
    NOTION_TOKEN: "fake", NOTION_INBOX_DATA_SOURCE_ID: "fake", GLEANER_TIMEZONE: "Asia/Taipei",
    GLEANER_VAULT_KEY: key ? await testKey() : "", VAULT_BUCKET: bucket,
    INBOX: { idFromName: () => "inbox", get: () => ({ ingest: async () => { throw QUOTA; } }) },
    // 管理畫面設定的金鑰存在 VaultDO（#194）。
    VAULT: { idFromName: () => "vault", get: () => ({ storedVaultKey: async () => {
      if (vaultDown) throw QUOTA;
      return appKey;
    } }) },
  } as unknown as Env; // 測試只用到上面這些欄位
  const telegram = { send: async (_chat: number, text: string) => { sent.push(text); return 777; } };
  const call = (u: unknown) => handleWebhook(request(u), env, () => NOW * 1000, { telegram, notified: new Set() });
  return { sent, bucket, call };
}

describe("webhook：額度用完時暫存分享", () => {
  it("分享：暫存到 R2、回覆一次、回 200（後面的訊息不會被卡住）", async () => {
    const t = await setup();
    const res = await t.call(update(20, "https://example.com/x"));
    expect(res.status).toBe(200);
    expect([...t.bucket.objects.keys()]).toEqual([overflowKey(20)]);
    // 記下回覆的編號，補存後把同一則回覆改成結果；內容仍讀得出來。
    expect(t.bucket.meta.get(overflowKey(20))).toEqual({ notice: "777" });
    expect(new TextDecoder().decode(await (await cipher()).decryptData(t.bucket.objects.get(overflowKey(20))!))).toContain("example.com/x");
    expect(t.sent).toEqual(["已收到並暫存，但 Cloudflare 免費額度（資料庫）今天已用完，暫時無法存入 Notion。" +
      "預計 12/01 08:00（UTC+8）恢復後會自動存入，不用重傳。"]);
  });

  it("沒有 vault 金鑰或 R2 寫入失敗：不暫存，照舊回 500 讓 Telegram 重送", async () => {
    const noKey = await setup({ key: false });
    expect((await noKey.call(update(21, "https://example.com/y"))).status).toBe(500);
    expect(noKey.bucket.objects.size).toBe(0);
    const bucket = new FakeBucket();
    bucket.failPut = true;
    const down = await setup({ bucket });
    expect((await down.call(update(22, "https://example.com/z"))).status).toBe(500);
  });

  it("部署設定沒有金鑰時，用管理畫面設定、存在 VaultDO 的金鑰暫存（#194）", async () => {
    const t = await setup({ key: false, appKey: await testKey() });
    expect((await t.call(update(25, "https://example.com/app-key"))).status).toBe(200);
    expect([...t.bucket.objects.keys()]).toEqual([overflowKey(25)]);
  });

  it("部署設定沒有金鑰、VaultDO 也叫不到（Durable Objects 額度用完）：不暫存，照舊回 500 讓 Telegram 重送", async () => {
    const t = await setup({ key: false, appKey: await testKey(), vaultDown: true });
    expect((await t.call(update(26, "https://example.com/no-vault"))).status).toBe(500);
    expect(t.bucket.objects.size).toBe(0);
  });

  it("不是擁有者的訊息（陌生人、群組）：本來就不保存內容，回 200，不擋 Telegram 的佇列（egm 審查）", async () => {
    const t = await setup();
    const stranger = { update_id: 24, message: { message_id: 24, date: NOW, from: { id: 999 }, chat: { id: 999, type: "private" },
      text: "https://example.com/spam" } };
    expect((await t.call(stranger)).status).toBe(200);
    expect(t.bucket.objects.size).toBe(0);
    expect(t.sent).toEqual([]);
  });

  it("指令不暫存：照舊回「暫時無法執行」並回 200", async () => {
    const t = await setup();
    expect((await t.call(update(23, "/status"))).status).toBe(200);
    expect(t.bucket.objects.size).toBe(0);
    expect(t.sent[0]).toContain("暫時無法執行 /status");
  });
});
