// 在管理畫面輸入 Remotely Save 的密碼（#194）：Worker 的請求推導金鑰，VaultDO 核對 R2 上現有的檔案、只存金鑰。
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { VaultDO } from "../src/vault-do.ts";
import { MAX_VAULT_PASSWORD } from "../src/miniapp/types.ts";
import { INIT_DATA_HEADER, handleMiniApp, readVaultKeyState } from "../src/miniapp/routes.ts";
import { deriveVaultKey, vaultCipher } from "../src/vault-crypt.ts";
import { OVERFLOW_PREFIX } from "../src/overflow.ts";

class FakeBucket {
  objects = new Map<string, Uint8Array>();
  listed = 0;
  async put(key: string, bytes: ArrayBuffer | Uint8Array) { this.objects.set(key, new Uint8Array(bytes)); }
  async list({ prefix = "", limit = 1000 }: { prefix?: string; limit?: number } = {}) {
    this.listed++;
    const objects = [...this.objects.keys()].filter((k) => k.startsWith(prefix)).slice(0, limit).map((key) => ({ key }));
    return { objects, truncated: false };
  }
}

let counter = 0;
async function inVault<R>(fn: (vault: VaultDO, bucket: FakeBucket) => Promise<R>, over: Record<string, unknown> = {}): Promise<R> {
  const stub = env.VAULT.get(env.VAULT.idFromName(`vault-key-test-${counter++}`));
  return runInDurableObject(stub, async (vault) => {
    const bucket = new FakeBucket();
    Object.assign(vault, { bucket, base: "Gleaner", ...over });
    return fn(vault, bucket);
  });
}

/** 和管理畫面的請求相同：先推導，再交給 VaultDO。 */
const setPassword = async (vault: VaultDO, password: string) => vault.setVaultKey(await deriveVaultKey(password));

/** 用某組密碼加密的檔名，放在 vault 資料夾底下（和匯出寫進 R2 的路徑相同）。 */
async function encryptedKey(password: string, path: string): Promise<string> {
  return `Gleaner/${await vaultCipher(await deriveVaultKey(password))!.name(path)}`;
}

describe("管理畫面設定 vault 金鑰（#194）", () => {
  it("沒有金鑰時：推導並只存金鑰，之後匯出用這把金鑰", async () => {
    await inVault(async (vault) => {
      expect(await vault.vaultKeyState()).toEqual({ source: "none", bucket: true });
      expect(vault.missing).toContain("GLEANER_VAULT_KEY");
      const result = await setPassword(vault, "my-remotely-save-password");
      expect(result.done).toBe(true);
      expect(await vault.vaultKeyState()).toEqual({ source: "app", bucket: true });
      expect(vault.missing).not.toContain("GLEANER_VAULT_KEY");
      const expected = await deriveVaultKey("my-remotely-save-password");
      expect(await vault.storedVaultKey()).toBe(expected);
      // 密碼本身不存在任何地方。
      const rows = vault.sql.exec<{ value: string }>("SELECT value FROM vault_meta").toArray();
      expect(rows.some((r) => r.value.includes("my-remotely-save-password"))).toBe(false);
      // 換了金鑰，設定指紋跟著變（第一次匯出前會全部重新匯出）。
      expect(vault.fingerprintSource.endsWith(expected)).toBe(true);
    });
  });

  it("R2 上已有檔案：密碼對得上才存，對不上就不存", async () => {
    await inVault(async (vault, bucket) => {
      bucket.objects.set(await encryptedKey("right-password", "卡片/一.md"), new Uint8Array());
      bucket.objects.set(await encryptedKey("right-password", "卡片/二.md"), new Uint8Array());
      // 暫存的分享不在 vault 資料夾裡，不拿來核對。
      bucket.objects.set(`${OVERFLOW_PREFIX}0000000000000001`, new Uint8Array());
      const wrong = await setPassword(vault, "wrong-password");
      expect(wrong.done).toBe(false);
      expect(wrong.message).toContain("不符");
      expect(await vault.storedVaultKey()).toBeNull();
      const right = await setPassword(vault, "right-password");
      expect(right.done).toBe(true);
      expect(await vault.storedVaultKey()).toBe(await deriveVaultKey("right-password"));
    });
  });

  it("已經設定過、vault 資料夾裡還有檔案：不能換，改說明先清空 R2", async () => {
    await inVault(async (vault, bucket) => {
      expect((await setPassword(vault, "first-password")).done).toBe(true);
      bucket.objects.set(await encryptedKey("first-password", "卡片/一.md"), new Uint8Array());
      const again = await setPassword(vault, "second-password");
      expect(again.done).toBe(false);
      expect(again.message).toContain("清空");
      expect(await vault.storedVaultKey()).toBe(await deriveVaultKey("first-password"));
      // 輸入同一組密碼也一樣不改（資料夾不是空的）。
      expect((await setPassword(vault, "first-password")).done).toBe(false);
    });
  });

  it("已經設定過、vault 資料夾是空的（第一次匯出前，或清空 R2 之後）：可以重新設定，並全部重新匯出", async () => {
    await inVault(async (vault, bucket) => {
      expect((await setPassword(vault, "typo-password")).done).toBe(true);
      // 暫存的分享不在 vault 資料夾裡，不算「還有檔案」。
      bucket.objects.set(`${OVERFLOW_PREFIX}0000000000000002`, new Uint8Array());
      const again = await setPassword(vault, "fixed-password");
      expect(again.done).toBe(true);
      const fixed = await deriveVaultKey("fixed-password");
      expect(await vault.storedVaultKey()).toBe(fixed);
      expect(vault.fingerprintSource.endsWith(`|${fixed}`)).toBe(true);
      expect(vault.fingerprintSource).not.toContain(await deriveVaultKey("typo-password"));
    });
  });

  it("重新建立 VaultDO（例如重新部署）後仍用存下的金鑰", async () => {
    const stub = env.VAULT.get(env.VAULT.idFromName("vault-key-restart"));
    await runInDurableObject(stub, async (vault) => {
      Object.assign(vault, { bucket: new FakeBucket(), base: "Gleaner" });
      expect((await setPassword(vault, "kept-password")).done).toBe(true);
    });
    await runInDurableObject(stub, async (vault, state) => {
      const fresh = new (vault.constructor as new (s: DurableObjectState, e: Env) => VaultDO)(state,
        { ...env, VAULT_BUCKET: new FakeBucket() as unknown as R2Bucket, GLEANER_VAULT_BASE: "Gleaner", GLEANER_CARDS_DATA_SOURCE_ID: "cards" });
      expect(fresh.missing).toEqual([]);
      expect(await fresh.vaultKeyState()).toEqual({ source: "app", bucket: true });
    });
  });

  it("部署設定有 GLEANER_VAULT_KEY 時優先用它，管理畫面不能設定", async () => {
    const deployKey = await deriveVaultKey("deploy-password");
    const stub = env.VAULT.get(env.VAULT.idFromName("vault-key-deploy"));
    await runInDurableObject(stub, async (vault, state) => {
      const fresh = new (vault.constructor as new (s: DurableObjectState, e: Env) => VaultDO)(state,
        { ...env, GLEANER_VAULT_KEY: deployKey, VAULT_BUCKET: new FakeBucket() as unknown as R2Bucket, GLEANER_VAULT_BASE: "Gleaner" });
      expect(await fresh.vaultKeyState()).toEqual({ source: "deploy", bucket: true });
      const result = await setPassword(fresh, "other-password");
      expect(result.done).toBe(false);
      expect(result.message).toContain("GLEANER_VAULT_KEY");
      // Worker 直接用部署設定的金鑰，不向 VaultDO 拿。
      expect(await fresh.storedVaultKey()).toBeNull();
    });
  });

  it("沒有綁定 R2 時不設定", async () => {
    await inVault(async (vault) => {
      expect(await vault.vaultKeyState()).toEqual({ source: "none", bucket: false });
      expect((await setPassword(vault, "some-password")).done).toBe(false);
      expect(await vault.storedVaultKey()).toBeNull();
    }, { bucket: null });
  });

  it("金鑰格式不對時不存", async () => {
    await inVault(async (vault) => {
      expect((await vault.setVaultKey("not-a-key")).done).toBe(false);
      expect(await vault.storedVaultKey()).toBeNull();
    });
  });
});

describe("管理畫面的 /app/api/vault-key（#194）", () => {
  const TOKEN = "123456:fake-token-for-vault-key-test";
  const OWNER = 42;
  const encoder = new TextEncoder();
  const hmac = async (key: Uint8Array | string, data: string): Promise<Uint8Array> => {
    const k = await crypto.subtle.importKey("raw", typeof key === "string" ? encoder.encode(key) : key,
      { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return new Uint8Array(await crypto.subtle.sign("HMAC", k, encoder.encode(data)));
  };
  const initData = async (): Promise<string> => {
    const fields = { auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: OWNER, first_name: "Owner" }) };
    const check = Object.entries(fields).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join("\n");
    const hash = [...await hmac(await hmac("WebAppData", TOKEN), check)].map((b) => b.toString(16).padStart(2, "0")).join("");
    return new URLSearchParams({ ...fields, hash }).toString();
  };
  const url = "https://gleaner.test/app/api/vault-key";
  const testEnv = (vault: Record<string, unknown>) => ({ ...env, TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_ALLOWED_USER_ID: String(OWNER),
    VAULT: { idFromName: () => "vault", get: () => vault } }) as unknown as typeof env;
  const post = async (vault: Record<string, unknown>, body: unknown, owner = true) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (owner) headers[INIT_DATA_HEADER] = await initData();
    return (await handleMiniApp(new Request(url, { method: "POST", headers, body: JSON.stringify(body) }), testEnv(vault), new URL(url)))!;
  };

  it("不是擁有者回 401；GET 回 405；密碼格式不對回 400，不呼叫 VaultDO", async () => {
    let calls = 0;
    const vault = { setVaultKey: async () => { calls++; return { done: true, message: "" }; } };
    expect((await post(vault, { password: "p" }, false)).status).toBe(401);
    expect((await handleMiniApp(new Request(url), testEnv(vault), new URL(url)))?.status).toBe(405);
    for (const bad of [{}, { password: 1 }, { password: "" }, { password: "x".repeat(MAX_VAULT_PASSWORD + 1) }]) {
      expect((await post(vault, bad)).status).toBe(400);
    }
    expect(calls).toBe(0);
  });

  it("擁有者送出密碼：這次請求推導金鑰，只把金鑰交給 VaultDO；VaultDO 出錯時回 vault_key_failed", async () => {
    const got: string[] = [];
    const ok = await post({ setVaultKey: async (k: string) => { got.push(k); return { done: true, message: "已設定" }; } }, { password: "pw" });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true, result: { done: true, message: "已設定" } });
    expect(got).toEqual([await deriveVaultKey("pw")]);
    const failed = await post({ setVaultKey: async () => { throw new Error("vault down"); } }, { password: "pw" });
    expect(failed.status).toBe(502);
    expect(await failed.json()).toEqual({ ok: false, error: "vault_key_failed" });
  });

  it("部署設定有金鑰時：不推導、不呼叫 VaultDO，回說明", async () => {
    let calls = 0;
    const res = await handleMiniApp(new Request(url, { method: "POST", body: JSON.stringify({ password: "pw" }),
      headers: { "content-type": "application/json", [INIT_DATA_HEADER]: await initData() } }),
    { ...testEnv({ setVaultKey: async () => { calls++; return { done: true, message: "" }; } }), GLEANER_VAULT_KEY: "deploy-key" } as typeof env, new URL(url));
    expect(await res!.json()).toEqual({ ok: true, result: { done: false, message: expect.stringContaining("GLEANER_VAULT_KEY") } });
    expect(calls).toBe(0);
  });
});

describe("管理畫面讀「Obsidian 加密密碼」的狀態（#194）", () => {
  const bucket = {} as R2Bucket;
  const withVault = (vault: Record<string, unknown>, over: Record<string, unknown> = {}) =>
    ({ ...env, VAULT_BUCKET: bucket, GLEANER_VAULT_BASE: "Gleaner", VAULT: { idFromName: () => "vault", get: () => vault }, ...over }) as unknown as typeof env;

  it("沒有綁定 R2：不顯示，也不叫 VaultDO", async () => {
    let calls = 0;
    expect(await readVaultKeyState({ ...withVault({ vaultKeyState: async () => { calls++; } }), VAULT_BUCKET: undefined } as typeof env)).toBeNull();
    expect(calls).toBe(0);
  });

  it("部署設定有金鑰：直接回 deploy，不叫 VaultDO", async () => {
    let calls = 0;
    const state = await readVaultKeyState(withVault({ vaultKeyState: async () => { calls++; } }, { GLEANER_VAULT_KEY: "k" }));
    expect(state).toEqual({ source: "deploy", bucket: true });
    expect(calls).toBe(0);
  });

  it("VaultDO 沒有回應：逾時後回 null，不擋管理畫面", async () => {
    const state = await readVaultKeyState(withVault({ vaultKeyState: () => new Promise(() => undefined) }), 50);
    expect(state).toBeNull();
  });

  it("VaultDO 回應：照它的狀態", async () => {
    expect(await readVaultKeyState(withVault({ vaultKeyState: async () => ({ source: "app", bucket: true }) })))
      .toEqual({ source: "app", bucket: true });
  });
});
