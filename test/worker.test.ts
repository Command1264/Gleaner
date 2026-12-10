import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { REQUIRED_VARS, configStatus } from "../src/config.ts";
import type { AcceptanceVars } from "../src/config.ts";
import { InboxDO } from "../src/inbox-do.ts";

describe("Worker 路由", () => {
  it("GET /health 回 200", async () => {
    const res = await exports.default.fetch("http://local/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it("未知路徑回 404", async () => {
    const res = await exports.default.fetch("http://local/nope");
    expect(res.status).toBe(404);
  });

  it("沒有 GLEANER_DEV_ROUTES 時不開放開發路由", async () => {
    expect((env as AcceptanceVars).GLEANER_DEV_ROUTES).toBeUndefined();
    for (const path of ["/__dev/config", "/__dev/inbox", "/__dev/taxonomy"]) {
      const res = await exports.default.fetch(`http://local${path}`);
      expect(res.status).toBe(404);
    }
  });
});

describe("configStatus", () => {
  it("只回報有無，不回傳值", () => {
    const fake = Object.fromEntries(REQUIRED_VARS.map((n) => [n, `fake-${n}-value`]));
    const result = configStatus({ ...fake, NOTION_TOKEN: "" });
    expect(result.missing).toEqual(["NOTION_TOKEN"]);
    expect(result.present.TELEGRAM_BOT_TOKEN).toBe(true);
    expect(JSON.stringify(result)).not.toContain("fake-");
  });

  it("沒有 env 時全部列為缺少", () => {
    expect(configStatus(undefined).missing).toEqual([...REQUIRED_VARS]);
  });
});

describe("InboxDO（SQLite）", () => {
  it("ping 寫入 SQLite 後可從 storage 讀回", async () => {
    const stub = env.INBOX.get(env.INBOX.idFromName("inbox"));
    const first = await stub.ping();
    expect(first.sqlite).toBe(true);
    await runInDurableObject(stub, (instance, state) => {
      expect(instance).toBeInstanceOf(InboxDO);
      const row = state.storage.sql
        .exec("SELECT value FROM meta WHERE key = 'last_ping'")
        .one();
      expect(row.value).toBe(first.lastPing);
    });
  });
});
