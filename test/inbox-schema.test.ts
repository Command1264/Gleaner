// 回退保護：較舊的程式碼遇到較新（只增不改）的 schema 時照常運作，讓 `wrangler rollback` 永遠可行。
// 見 docs/runbooks/rollback.md。
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { MIGRATIONS, migrate } from "../src/inbox-schema.ts";

describe("InboxDO schema migration", () => {
  it("資料庫版本比程式碼新時不丟錯、不降版，照常回應", async () => {
    const stub = env.INBOX.get(env.INBOX.newUniqueId());
    const result = await runInDurableObject(stub, (_i, state) => {
      const newer = MIGRATIONS.length + 2;
      state.storage.sql.exec("UPDATE meta SET value = ? WHERE key = 'schema_version'", String(newer));
      const version = migrate(state.storage);
      const stored = state.storage.sql.exec("SELECT value FROM meta WHERE key = 'schema_version'").one().value;
      return { newer, version, stored };
    });
    expect(result.version).toBe(result.newer);
    expect(result.stored).toBe(String(result.newer));
    // DO 仍能處理請求（建構時的 migrate 沒有丟錯）
    expect(await stub.ingest(1, null, new Date().toISOString())).toBeTruthy();
  });

  it("版本值損壞時仍然停下來，不在未知狀態上寫入", async () => {
    const stub = env.INBOX.get(env.INBOX.newUniqueId());
    const error = await runInDurableObject(stub, (_i, state) => {
      state.storage.sql.exec("UPDATE meta SET value = 'x' WHERE key = 'schema_version'");
      try { migrate(state.storage); return null; } catch (e) { return (e as Error).message; }
    });
    expect(error).toBe("unsupported_schema_version");
  });
});
