// 額度用完時把分享暫存到 R2（2026-12-01 使用者決定）：回 200 讓 Telegram 繼續送後面的訊息，恢復後由排程補存。
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index.ts";
import { FAILED_PREFIX, MAX_REPLAY_ATTEMPTS, OVERFLOW_PREFIX, drainOverflow, overflowKey, stashShare } from "../src/overflow.ts";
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
    return { objects: keys.slice(0, limit).map((key) => ({ key })), truncated: keys.length > limit };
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
    expect(result).toEqual({ replayed: 3, stopped: null });
    expect(bucket.objects.size).toBe(0);
  });

  it("額度還沒恢復（或存入後才出錯）：停下來、保留暫存，下次排程再試", async () => {
    const bucket = new FakeBucket();
    const c = await cipher();
    for (const id of [1, 2]) await stashShare(asBucket(bucket), c, { updateId: id, share: share(id), receivedAt: "t" });
    const quota = await drainOverflow({ bucket: asBucket(bucket), cipher: c, inbox: { ingest: async () => { throw QUOTA; } } });
    expect(quota).toEqual({ replayed: 0, stopped: "quota" });
    const committed = await drainOverflow({ bucket: asBucket(bucket), cipher: c,
      inbox: { ingest: async () => { throw new Error(`${INGEST_COMMITTED}: ${QUOTA.message}`); } } });
    expect(committed).toEqual({ replayed: 0, stopped: "quota" });
    expect(bucket.objects.size).toBe(2);
  });

  it("其他錯誤：保留那一筆、記下次數、繼續下一筆；失敗太多次就移到失敗資料夾，不擋後面的（egm 審查）", async () => {
    const bucket = new FakeBucket();
    const c = await cipher();
    for (const id of [1, 2]) await stashShare(asBucket(bucket), c, { updateId: id, share: share(id), receivedAt: "t" });
    const inbox = { ingest: async (updateId: number) => { if (updateId === 1) throw new TypeError("bug"); return {}; } };
    expect(await drainOverflow({ bucket: asBucket(bucket), cipher: c, inbox })).toEqual({ replayed: 1, stopped: null });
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
    expect(await drainOverflow({ bucket: asBucket(bucket), cipher: c, inbox })).toEqual({ replayed: 1, stopped: null });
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
      expect(await vault.drainOverflow()).toEqual({ replayed: 12, stopped: null });
    });
    expect(seen).toEqual(ids);
    expect(bucket.objects.size).toBe(0);
  });

  it("沒有金鑰或 R2：不補存、不出錯", async () => {
    await runInDurableObject(env.VAULT.get(env.VAULT.idFromName("overflow-off")), async (_, state) => {
      const vault = new VaultDO(state, env);
      Object.assign(vault, { bucket: null, cipher: null });
      expect(await vault.drainOverflow()).toEqual({ replayed: 0, stopped: null });
    });
  });

  it("每 15 分鐘的排程請 VaultDO 補存；沒有綁定 R2 的部署不呼叫", async () => {
    let drains = 0;
    const vault = { idFromName: (name: string) => name, get: () => ({ scan: async () => {}, drainOverflow: async () => { drains++; return {}; } }) };
    const waits: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => { waits.push(p); } } as unknown as ExecutionContext; // 排程只用到 waitUntil
    const run = (bucket?: FakeBucket) => worker.scheduled({} as ScheduledController,
      { VAULT: vault, VAULT_BUCKET: bucket } as unknown as Env, ctx); // 只看補存的呼叫
    await run(new FakeBucket());
    await run();
    await Promise.all(waits);
    expect(drains).toBe(1);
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
  const telegram = { send: async (_chat: number, text: string) => { sent.push(text); return 1; } };
  const call = (u: unknown) => handleWebhook(request(u), env, () => NOW * 1000, { telegram, notified: new Set() });
  return { sent, bucket, call };
}

describe("webhook：額度用完時暫存分享", () => {
  it("分享：暫存到 R2、回覆一次、回 200（後面的訊息不會被卡住）", async () => {
    const t = await setup();
    const res = await t.call(update(20, "https://example.com/x"));
    expect(res.status).toBe(200);
    expect([...t.bucket.objects.keys()]).toEqual([overflowKey(20)]);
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
