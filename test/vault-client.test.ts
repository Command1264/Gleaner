// InboxDO 呼叫 VaultDO 一律經過有逾時的 client（#53）：VaultDO 卡住時不讓 InboxDO 的 alarm 一直等。
import { describe, expect, it } from "vitest";
import { VAULT_TIMEOUT_MS, vaultClient } from "../src/vault-client.ts";
import type { VaultClient } from "../src/inbox/host.ts";

const never = new Promise<never>(() => {});

describe("vaultClient", () => {
  it("每個方法都照原樣轉呼叫 VaultDO，回傳原本的結果", async () => {
    const calls: unknown[][] = [];
    const stub = {
      exchangeUsage: async (totals: Record<string, number>) => { calls.push(["exchangeUsage", totals]); return { r2_puts: 1 }; },
      usageHistory: async (from: string, to: string) => { calls.push(["usageHistory", from, to]); return []; },
      setUsageBreak: async (until: number) => { calls.push(["setUsageBreak", until]); return null; },
      exportProgress: async (since: number) => { calls.push(["exportProgress", since]); return null; },
      exportNow: async (o: { confirmDelete: boolean }) => { calls.push(["exportNow", o]); return { ready: true }; },
      stats: async () => { calls.push(["stats"]); return { ready: true }; },
    } as unknown as VaultClient; // 測試只用到這些方法
    const client = vaultClient(stub);
    expect(await client.exchangeUsage({ a: 1 })).toEqual({ r2_puts: 1 });
    await client.usageHistory("2026-12-01", "2026-12-02");
    await client.setUsageBreak(5);
    await client.exportProgress(7);
    expect(await client.exportNow({ confirmDelete: true })).toEqual({ ready: true });
    await client.stats();
    expect(calls.map((c) => c[0])).toEqual(["exchangeUsage", "usageHistory", "setUsageBreak", "exportProgress", "exportNow", "stats"]);
    expect(calls[1]).toEqual(["usageHistory", "2026-12-01", "2026-12-02"]);
  });

  it("VaultDO 沒有回應：逾時後丟出暫時性錯誤（vault_timeout，503），呼叫端照既有的失敗處理走", async () => {
    const stuck = { stats: () => never, exportNow: () => never } as unknown as VaultClient; // 測試只用到這兩個方法
    const client = vaultClient(stuck, 20);
    await expect(client.stats()).rejects.toMatchObject({ code: "vault_timeout", status: 503 });
    await expect(client.exportNow({ confirmDelete: false })).rejects.toMatchObject({ code: "vault_timeout" });
    expect(VAULT_TIMEOUT_MS).toBeGreaterThanOrEqual(10_000);
  });
});
