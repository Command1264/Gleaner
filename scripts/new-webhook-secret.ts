// 產生 Telegram webhook secret，寫進 repo 外的憑證檔。由使用者執行；畫面上不顯示 secret。Windows、macOS、Linux 都能執行（#2）。
//
// Telegram 的 webhook secret 不是向 Telegram 申請的，而是自己產生的隨機字串：設定 webhook（setWebhook 的 secret_token）時交給
// Telegram，之後 Telegram 每次推送更新都會在 X-Telegram-Bot-Api-Secret-Token 標頭帶上它，Worker 比對相同才接受。
// 規格：1–256 字元，只能用 A-Z a-z 0-9 _ -（https://core.telegram.org/bots/api#setwebhook，2026-11-24 查證）。
//
// 本腳本用作業系統的密碼學亂數產生 32 bytes，轉成 43 字元的 base64url（只含 A-Z a-z 0-9 _ -），
// 取代憑證檔裡的 TELEGRAM_WEBHOOK_SECRET 那一行（沒有就新增）。其他行與換行符號原樣保留。
//
//   --secrets-file <路徑>   憑證檔。預設 <專案資料夾>/secrets/gleaner.env（與 scripts/dev.ts 相同）。
//   --force                 憑證檔已經有非空的 TELEGRAM_WEBHOOK_SECRET 時，仍然換成新的。webhook 已設定時，換完要重新執行
//                           node scripts/telegram-webhook.ts --set，否則 Telegram 送來的請求會被 Worker 拒絕（401）。
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { parseSimpleArgs, readEnvValues, replaceEnvLine } from "../tools/deploy/cli.ts";
import { defaultSecretsFile, runMain } from "../tools/deploy/runtime.ts";

async function main(): Promise<number> {
  const args = parseSimpleArgs(process.argv.slice(2), { "--secrets-file": "value", "--force": "flag" });
  let secretsFile = args.values.get("--secrets-file") ?? "";
  if (!secretsFile) {
    try { secretsFile = defaultSecretsFile(); } catch { throw new Error("找不到 Git repository，請用 --secrets-file 指定憑證檔。"); }
  }
  if (!existsSync(secretsFile) || !statSync(secretsFile).isFile()) throw new Error(`找不到憑證檔：${secretsFile}`);

  const text = readFileSync(secretsFile, "utf8");
  if (readEnvValues(text, ["TELEGRAM_WEBHOOK_SECRET"]).TELEGRAM_WEBHOOK_SECRET && !args.flags.has("--force")) {
    console.log("憑證檔已經有 TELEGRAM_WEBHOOK_SECRET，沒有變更。要換新的請加 --force。");
    return 0;
  }
  // UTF-8 無 BOM；保留原本的檔案權限（writeFileSync 寫既有檔案不改權限）。
  writeFileSync(secretsFile, replaceEnvLine(text, "TELEGRAM_WEBHOOK_SECRET", randomBytes(32).toString("base64url")), "utf8");
  console.log(`已寫入 TELEGRAM_WEBHOOK_SECRET（43 字元，不顯示）到 ${secretsFile}`);
  return 0;
}

runMain(main);
