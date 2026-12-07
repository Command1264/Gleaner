// 查看、設定或移除正式 Bot 的 webhook。只能由使用者執行。Windows、macOS、Linux 都能執行（#2）。
//
// AGENTS.md 禁止 Agent 對正式 Bot token 呼叫 setWebhook、deleteWebhook、getUpdates，所以這支腳本由使用者自己執行。
// 腳本從 repo 外的憑證檔讀 TELEGRAM_BOT_TOKEN 與 TELEGRAM_WEBHOOK_SECRET，只印 webhook 狀態，不印 token 或 secret。
// 官方文件：https://core.telegram.org/bots/api#setwebhook（2026-11-24 查證）。
//
//   --info    getWebhookInfo：目前的 webhook 網址、待送更新數、最近一次錯誤。
//   --set     setWebhook：url = --url，secret_token = 憑證檔的 secret，
//             allowed_updates = ["message", "edited_message", "callback_query"]（callback_query：自動整理的「復原」按鈕；
//             編輯過的訊息只用來提醒「編輯不會更新收件匣」），drop_pending_updates = false。
//             設定前若還有待送的更新（舊 Bot 沒處理完）就停止，除非加 --allow-pending。
//             設定 webhook 後，舊 Bot 的 getUpdates 會失效（兩者互斥）；先停止舊 Bot 再執行。
//   --remove  deleteWebhook，drop_pending_updates = false：保留還沒送出的更新，讓重新啟動的舊 Bot 收走。
//   --secrets-file <路徑>   憑證檔。預設 <專案資料夾>/secrets/gleaner.env。
//
// 例：node scripts/telegram-webhook.ts --info
//     node scripts/telegram-webhook.ts --set --url https://gleaner.<子網域>.workers.dev/telegram/webhook
//     node scripts/telegram-webhook.ts --remove
import { existsSync, readFileSync, statSync } from "node:fs";
import { formatLocalTime, parseWebhookArgs, readEnvValues, WEBHOOK_SECRET } from "../tools/deploy/cli.ts";
import { defaultSecretsFile, runMain } from "../tools/deploy/runtime.ts";

type WebhookInfo = { url?: string; pending_update_count?: number; last_error_date?: number; last_error_message?: string;
  allowed_updates?: string[] };

async function main(): Promise<number> {
  const args = parseWebhookArgs(process.argv.slice(2));
  let secretsFile = args.secretsFile ?? "";
  if (!secretsFile) {
    try { secretsFile = defaultSecretsFile(); } catch { throw new Error("找不到 Git repository，請用 --secrets-file 指定憑證檔。"); }
  }
  if (!existsSync(secretsFile) || !statSync(secretsFile).isFile()) throw new Error(`找不到憑證檔：${secretsFile}`);
  const values = readEnvValues(readFileSync(secretsFile, "utf8"), ["TELEGRAM_BOT_TOKEN", "TELEGRAM_WEBHOOK_SECRET"]);
  if (!values.TELEGRAM_BOT_TOKEN) throw new Error("憑證檔缺少 TELEGRAM_BOT_TOKEN。");

  // 錯誤只顯示 Telegram 的說明與狀態碼；請求網址含 token，不顯示。
  async function telegram<T>(method: string, body: Record<string, unknown> = {}): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`https://api.telegram.org/bot${values.TELEGRAM_BOT_TOKEN}/${method}`, {
        method: "POST", headers: { "Content-Type": "application/json; charset=utf-8" }, body: JSON.stringify(body),
        redirect: "manual", signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new Error(`Telegram ${method} 失敗。連不上 Telegram。`);
    }
    let data: { ok?: boolean; result?: T; description?: string } = {};
    try { data = await res.json() as typeof data; } catch { /* 下面一起說明 */ }
    if (!res.ok || !data.ok) throw new Error(`Telegram ${method} 失敗。${data.description ?? `HTTP ${res.status}`}`);
    return data.result as T;
  }

  async function showInfo(): Promise<WebhookInfo> {
    const info = await telegram<WebhookInfo>("getWebhookInfo");
    console.log(`webhook 網址：${info.url ? info.url : "（沒有設定，Bot 使用 getUpdates 輪詢）"}`);
    console.log(`待送更新數：${info.pending_update_count ?? 0}`);
    if (info.last_error_message) {
      console.log(`最近一次送出錯誤：${formatLocalTime(info.last_error_date ?? 0)} ${info.last_error_message}`);
    }
    if (info.allowed_updates) console.log(`接收的更新種類：${info.allowed_updates.join(", ")}`);
    return info;
  }

  if (args.action === "info") { await showInfo(); return 0; }

  if (args.action === "set") {
    if (!/^https:\/\/[A-Za-z0-9.-]+\/telegram\/webhook$/u.test(args.url ?? "")) {
      throw new Error("--url 要是 https://<主機>/telegram/webhook，例如 https://gleaner.<子網域>.workers.dev/telegram/webhook。");
    }
    if (!WEBHOOK_SECRET.test(values.TELEGRAM_WEBHOOK_SECRET ?? "")) {
      throw new Error("憑證檔的 TELEGRAM_WEBHOOK_SECRET 缺少或格式不符。先執行 node scripts/new-webhook-secret.ts。");
    }
    const before = await showInfo();
    const pending = before.pending_update_count ?? 0;
    if (pending > 0 && !args.allowPending) {
      throw new Error(`還有 ${pending} 則待送更新。請先讓舊 Bot 處理完再停止；確定要讓新 Worker 收這些更新才加 --allow-pending。`);
    }
    await telegram("setWebhook", { url: args.url, secret_token: values.TELEGRAM_WEBHOOK_SECRET,
      allowed_updates: ["message", "edited_message", "callback_query"], drop_pending_updates: false });
    console.log("已設定 webhook。");
    await showInfo();
    return 0;
  }

  await telegram("deleteWebhook", { drop_pending_updates: false });
  console.log("已移除 webhook（保留待送更新）。現在可以重新啟動舊 Bot。");
  await showInfo();
  return 0;
}

runMain(main);
