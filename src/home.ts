// Worker 首頁（GET /）：顯示設定有沒有填（不顯示值），並在部署按鈕裝的 Worker 上自動設定 Telegram webhook（#54）。
//
// 自動設定只在 GLEANER_AUTO_WEBHOOK 是 "1" 時執行。repo 的 wrangler.jsonc 預設 "1"（給部署按鈕用）；
// npm run deploy（tools/deploy/config.ts 的 deployPlan）與本機開發（devWrangler）一律改成 "0"，
// 所以正式 Bot 的 webhook 不會被這段程式碼動到（AGENTS.md：Agent 不得對正式 Bot 呼叫 setWebhook）。
// 只在「沒有任何 webhook」時設定；已經指向別的網址時不覆蓋，只在頁面上說明。
// 官方文件：https://core.telegram.org/bots/api#setwebhook、#getwebhookinfo（2026-11-24 查證）。
import { REQUIRED_VARS, configStatus, missingKeysFromEnv, ownerId, webhookSecret } from "./config.ts";
import { keyLines } from "./core/status-text.ts";
import { checkLine, type NotionCheck } from "./core/notion-check.ts";
import { withDeadline } from "./http.ts";
import { log } from "./log.ts";
import { WEBHOOK_PATH } from "./webhook.ts";

/** 首頁顯示的 Notion 檢查（#224，InboxDO.setupCheck）：收件匣與卡片資料庫；沒有卡片資料庫時 cards 是 null。 */
export interface SetupCheck { inbox: NotionCheck; cards: NotionCheck | null }

export type WebhookState = "set_now" | "ours" | "other" | "disabled" | "missing_config" | "not_https" | "failed";

/** 首頁用到的 Telegram webhook API；測試注入假的。 */
export interface WebhookApi {
  info(): Promise<{ url: string }>;
  set(url: string, secret: string): Promise<void>;
}

type HomeEnv = Partial<Record<(typeof REQUIRED_VARS)[number], string>> & {
  TELEGRAM_WEBHOOK_SECRET?: string;
  GLEANER_AUTO_WEBHOOK?: string;
  GLEANER_AUTO_ORGANIZE?: string;
  ANTHROPIC_API_KEY?: string;
  YOUTUBE_API_KEY?: string;
};

/** 呼叫 Telegram 的 getWebhookInfo 與 setWebhook。請求網址含 token，錯誤訊息只帶方法與狀態碼。 */
export function telegramWebhookApi(token: string,
  fetcher: typeof fetch = (...args: Parameters<typeof fetch>) => fetch(...args)): WebhookApi {
  const call = (method: string, body: Record<string, unknown>): Promise<unknown> =>
    withDeadline(10_000, (signal) => send(method, body, signal));
  async function send(method: string, body: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    let res: Response;
    try {
      res = await fetcher(`https://api.telegram.org/bot${token}/${method}`, {
        method: "POST", headers: { "content-type": "application/json; charset=utf-8" }, body: JSON.stringify(body),
        redirect: "manual", signal,
      });
    } catch {
      throw new Error(`telegram_${method}_network`);
    }
    const data = await res.json().catch(() => ({})) as { ok?: boolean; result?: unknown };
    if (!res.ok || !data.ok) throw new Error(`telegram_${method}_${res.status}`);
    return data.result;
  }
  return {
    async info() {
      const result = await call("getWebhookInfo", {}) as { url?: unknown } | null;
      return { url: typeof result?.url === "string" ? result.url : "" };
    },
    async set(url, secret) {
      // 與 scripts/telegram-webhook.ts --set 相同的參數。
      await call("setWebhook", { url, secret_token: secret, allowed_updates: ["message", "edited_message", "callback_query"],
        drop_pending_updates: false });
    },
  };
}

/** 需要時把 webhook 設成 <origin>/telegram/webhook，回傳結果。不會丟錯。 */
export async function ensureWebhook(env: HomeEnv, origin: string, api: WebhookApi): Promise<WebhookState> {
  if (env.GLEANER_AUTO_WEBHOOK !== "1") return "disabled";
  const secret = await webhookSecret(env);
  if (configStatus(env as Partial<Env>).missing.length || ownerId(env as Partial<Env>) === null || !secret) return "missing_config";
  if (!origin.startsWith("https://")) return "not_https";
  const target = `${origin}${WEBHOOK_PATH}`;
  try {
    const { url } = await api.info();
    if (url === target) return "ours";
    if (url) return "other";
    await api.set(target, secret);
    log("INFO", "auto_webhook_set");
    return "set_now";
  } catch (error) {
    log("WARN", "auto_webhook_failed", { state: error instanceof Error ? error.message.slice(0, 60) : "error" });
    return "failed";
  }
}

const WEBHOOK_TEXT: Record<WebhookState, string> = {
  set_now: "已經把 webhook 設成這個 Worker。現在可以在 Telegram 傳 /status 給 Bot 試試看。",
  ours: "webhook 已經指向這個 Worker。在 Telegram 傳 /status 給 Bot 可以查看狀態。",
  other: "這個 Bot 的 webhook 指向其他網址，所以沒有自動更改。要改用這個 Worker：先在原本的地方移除 webhook，"
    + "再重新整理這一頁。",
  disabled: "這個 Worker 不自動設定 webhook（GLEANER_AUTO_WEBHOOK 不是 1）。用 npm run deploy 部署時，"
    + "webhook 由 scripts/telegram-webhook.ts 設定。",
  missing_config: "必填設定還沒填完，所以先不設定 webhook。到 Cloudflare 的 Worker → 設定 → 變數和秘密補上後，重新整理這一頁。",
  not_https: "這個網址不是 https（例如本機開發），Telegram 不接受，所以不設定 webhook。",
  failed: "向 Telegram 查詢或設定 webhook 失敗。請確認 TELEGRAM_BOT_TOKEN 正確，稍後再重新整理這一頁。",
};

/** 首頁 HTML。只顯示每個設定「有沒有填」，絕不顯示值；頁面上沒有任何來自請求的文字。 */
export function homePage(env: HomeEnv, state: WebhookState, notion: SetupCheck | null = null): string {
  const { present } = configStatus(env as Partial<Env>);
  const required = REQUIRED_VARS.map((name) => `<li>${name}：${present[name] ? "已設定" : "<strong>沒有設定</strong>"}</li>`);
  required.push(`<li>TELEGRAM_WEBHOOK_SECRET：${env.TELEGRAM_WEBHOOK_SECRET ? "已設定" : "沒有設定（改用由 Bot token 推導的值）"}</li>`);
  const optional = keyLines(missingKeysFromEnv(env));
  return `<!DOCTYPE html>
<html lang="zh-Hant-TW">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Gleaner</title>
<style>body{font:16px/1.6 system-ui,"Noto Sans TC",sans-serif;max-width:40rem;margin:2rem auto;padding:0 1rem}</style></head>
<body>
<h1>Gleaner</h1>
<p>這是 Gleaner 的 Worker。打開這一頁時會檢查設定，需要時設定 Telegram webhook。這一頁不顯示任何設定的值。</p>
<h2>Telegram webhook</h2>
<p>${WEBHOOK_TEXT[state]}</p>
<h2>必填設定</h2>
<ul>${required.join("")}</ul>
${notion ? `<h2>Notion</h2>
<ul><li>${checkLine("inbox", notion.inbox)}</li>${notion.cards ? `<li>${checkLine("cards", notion.cards)}</li>` : ""}</ul>
` : ""}<h2>選用的金鑰</h2>
${optional.length ? `<ul>${optional.map((line) => `<li>${line}</li>`).join("")}</ul>` : "<p>都已設定。</p>"}
</body>
</html>
`;
}

/** GET / 的回應。 */
export async function handleHome(env: HomeEnv, origin: string, api?: WebhookApi,
  notion?: () => Promise<SetupCheck | null>): Promise<Response> {
  const state = await ensureWebhook(env, origin, api ?? telegramWebhookApi(env.TELEGRAM_BOT_TOKEN ?? ""));
  // Notion 的檢查（#224）：必填設定都有時才問 InboxDO（它最多每分鐘實際檢查一次，公開的首頁不會一直呼叫 Notion）。
  let checked: SetupCheck | null = null;
  if (notion && !configStatus(env as Partial<Env>).missing.length) {
    checked = await notion().catch((error: unknown) => {
      log("WARN", "home_setup_check_failed", { state: String((error as { name?: unknown })?.name ?? "error").slice(0, 60) });
      return null;
    });
  }
  return new Response(homePage(env, state, checked), {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-robots-tag": "noindex",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
    },
  });
}
