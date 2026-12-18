// 本機驗收模式（node scripts/dev.ts --acceptance）：關掉 Telegram、固定寫入目標，設定不完整時拒絕啟動。
import { describe, expect, it } from "vitest";
import { ACCEPTANCE_OWNER, ACCEPTANCE_WEBHOOK_SECRET, runtimeEnv } from "../src/config.ts";

const real = {
  TELEGRAM_BOT_TOKEN: "real-token", TELEGRAM_ALLOWED_USER_ID: "7", TELEGRAM_WEBHOOK_SECRET: "real-secret",
  NOTION_TOKEN: "notion-token", NOTION_INBOX_DATA_SOURCE_ID: "production-source",
};
const TEST_SOURCE = "11111111-1111-4111-8111-111111111111";

describe("驗收模式", () => {
  it("沒開啟時設定原樣使用", () => {
    expect(runtimeEnv(real)).toBe(real);
  });

  it("開啟後關掉 Telegram、改用測試 data source 與本機假值；Notion token 沿用", () => {
    const env = runtimeEnv({ ...real, GLEANER_DEV_ROUTES: "1", GLEANER_ACCEPTANCE: "1", GLEANER_ACCEPTANCE_DATA_SOURCE_ID: TEST_SOURCE });
    expect(env).toMatchObject({
      TELEGRAM_BOT_TOKEN: "", TELEGRAM_ALLOWED_USER_ID: ACCEPTANCE_OWNER, TELEGRAM_WEBHOOK_SECRET: ACCEPTANCE_WEBHOOK_SECRET,
      NOTION_TOKEN: "notion-token", NOTION_INBOX_DATA_SOURCE_ID: TEST_SOURCE,
    });
  });

  it("沒有開發路由或測試 data source 時拒絕，不退回正式設定", () => {
    expect(() => runtimeEnv({ ...real, GLEANER_ACCEPTANCE: "1", GLEANER_ACCEPTANCE_DATA_SOURCE_ID: TEST_SOURCE }))
      .toThrow("acceptance_misconfigured");
    expect(() => runtimeEnv({ ...real, GLEANER_DEV_ROUTES: "1", GLEANER_ACCEPTANCE: "1" })).toThrow("acceptance_misconfigured");
    expect(() => runtimeEnv({ ...real, GLEANER_DEV_ROUTES: "1", GLEANER_ACCEPTANCE: "1", GLEANER_ACCEPTANCE_DATA_SOURCE_ID: "x" }))
      .toThrow("acceptance_misconfigured");
  });
});
