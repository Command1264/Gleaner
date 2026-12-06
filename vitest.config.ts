import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// 測試在本機 workerd 執行，不連 Cloudflare、不需要憑證；secret 一律用明顯的假值。
// prototype/node-inbox 用 node:test，另以 `npm test --prefix prototype/node-inbox` 執行。
const FAKE_SECRETS = {
  // 空值：webhook 測試的 DO 不會嘗試發 Telegram 回覆；回覆流程的測試另外注入假 client。
  TELEGRAM_BOT_TOKEN: "",
  TELEGRAM_ALLOWED_USER_ID: "42",
  TELEGRAM_WEBHOOK_SECRET: "test-fake-webhook-secret",
  // 空值：webhook 測試的 DO 不會嘗試寫 Notion；寫入流程的測試另外注入假 client。
  NOTION_TOKEN: "",
  NOTION_DATA_SOURCE_ID: "test-fake-data-source",
  // 通道（#86 第二段）預設關閉：舊測試照 alarm 裡一則一則做；通道的測試另外注入。
  GLEANER_LANES: "0",
  // 首頁不自動設定 webhook：測試不連 Telegram（自動設定的測試注入假的 Telegram API）。
  GLEANER_AUTO_WEBHOOK: "0",
};

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // Workers AI 這類 binding 預設會連 Cloudflare；測試一律不連網，分類模型由測試注入假的。
      remoteBindings: false,
      miniflare: { bindings: FAKE_SECRETS },
    }),
  ],
  test: { include: ["test/**/*.test.ts"], setupFiles: ["./test/setup.ts"] },
});
