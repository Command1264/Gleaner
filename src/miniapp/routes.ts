// 管理畫面（Telegram Mini App，#52 第一版：唯讀）的路由。
//   GET /app            畫面本身（不含任何資料，誰都能打開）
//   GET /app/app.js     打包好的前端（scripts/build-miniapp.ts 產生 bundle.generated.ts）
//   GET /app/app.css
//   GET /app/api/dashboard  資料：標頭 X-Telegram-Init-Data 帶 Telegram.WebApp.initData，驗證是擁有者才回傳
import { ownerId } from "../config.ts";
import { changelogSections } from "../core/release-notes.ts";
import { ANTHROPIC_PRICES, DEFAULT_CLASSIFY_MODELS, DEFAULT_ORGANIZE_MODEL } from "../llm.ts";
import { log } from "../log.ts";
import { CHANGELOG } from "../release-notes.ts";
import { released } from "../rpc.ts";
import { verifyInitData } from "./auth.ts";
import { APP_CSS, APP_JS } from "./bundle.generated.ts";
import type { SettingGroup } from "./types.ts";

export const MINIAPP_PATH = "/app";
export const INIT_DATA_HEADER = "X-Telegram-Init-Data";


type MiniAppEnv = Env & {
  EXA_API_KEY?: string;
  GLEANER_ORGANIZE_MODEL?: string;
};

const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

const PAGE = `<!doctype html>
<html lang="zh-Hant-TW">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Gleaner</title>
<script src="https://telegram.org/js/telegram-web-app.js"></script>
<link rel="stylesheet" href="${MINIAPP_PATH}/app.css">
</head>
<body>
<div id="root"></div>
<script type="module" src="${MINIAPP_PATH}/app.js"></script>
</body>
</html>
`;

const CSP = ["default-src 'none'", "script-src 'self' https://telegram.org", "style-src 'self' 'unsafe-inline'",
  "connect-src 'self'", "img-src 'self' data:", "base-uri 'none'", "form-action 'none'"].join("; ");

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status,
    headers: { ...SECURITY_HEADERS, "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}

function text(body: string, type: string, extra: Record<string, string> = {}): Response {
  return new Response(body, { headers: { ...SECURITY_HEADERS, "content-type": `${type}; charset=utf-8`,
    "cache-control": "no-cache", ...extra } });
}

const onOff = (value: string | undefined, on = "1"): string => (value === on ? "開" : "關");
const present = (value: unknown): string => (value ? "已設定" : "沒有設定");

/** 目前設定（#52「目前設定」）：版本、功能開關、模型、預算與選用的金鑰有沒有設定。 */
export function settingGroups(env: MiniAppEnv): SettingGroup[] {
  const release = changelogSections(CHANGELOG).find((s) => s.version !== null)?.version ?? "--";
  const version = env.CF_VERSION_METADATA?.id ? env.CF_VERSION_METADATA.id.slice(0, 8) : "--";
  const organizeModel = env.GLEANER_ORGANIZE_MODEL && Object.hasOwn(ANTHROPIC_PRICES, env.GLEANER_ORGANIZE_MODEL)
    ? env.GLEANER_ORGANIZE_MODEL : DEFAULT_ORGANIZE_MODEL;
  const models = (env.GLEANER_CLASSIFY_MODELS || DEFAULT_CLASSIFY_MODELS).split(",").map((m) => m.trim()).filter(Boolean);
  return [
    { title: "版本", items: [
      { label: "Gleaner", value: release },
      { label: "Worker 版本", value: version },
    ] },
    { title: "功能", items: [
      { label: "自動分類", value: onOff(env.GLEANER_CLASSIFY) },
      { label: "自動整理成卡片", value: onOff(env.GLEANER_AUTO_ORGANIZE) },
      { label: "Obsidian 同步", value: env.VAULT_BUCKET && env.GLEANER_VAULT_BASE ? "開" : "關" },
      { label: "檢查新版本", value: env.GLEANER_UPDATE_CHECK === "0" ? "關" : "開" },
      { label: "同時處理數", value: env.GLEANER_LANES || "0" },
    ] },
    { title: "模型與預算", items: [
      { label: "分類模型", value: models.join(" → ") || "--" },
      { label: "整理模型", value: organizeModel },
      { label: "每月 Claude 預算", value: `US$${env.GLEANER_MONTHLY_BUDGET_USD || "--"}` },
      { label: "預算換月日", value: `每月 ${env.GLEANER_BUDGET_RESET_DAY || "1"} 日` },
      { label: "時區", value: env.GLEANER_TIMEZONE || "--" },
    ] },
    { title: "Notion 與金鑰", items: [
      { label: "卡片資料庫", value: present(env.GLEANER_CARDS_DATA_SOURCE_ID) },
      { label: "Anthropic API key", value: present(env.ANTHROPIC_API_KEY) },
      { label: "YouTube API key", value: present(env.YOUTUBE_API_KEY) },
      { label: "Exa API key", value: present(env.EXA_API_KEY) },
    ] },
  ];
}

async function dashboard(request: Request, env: MiniAppEnv): Promise<Response> {
  const result = await verifyInitData(request.headers.get(INIT_DATA_HEADER), env.TELEGRAM_BOT_TOKEN ?? "", ownerId(env),
    Math.floor(Date.now() / 1000));
  if (!result.ok) {
    log("WARN", "miniapp_denied", { state: result.reason });
    return json({ ok: false, error: result.reason === "expired" ? "expired" : "unauthorized" }, 401);
  }
  try {
    const data = released(await env.INBOX.get(env.INBOX.idFromName("inbox")).dashboard());
    return json({ ok: true, data: { ...data, settings: settingGroups(env) } });
  } catch (error) {
    log("ERROR", "miniapp_dashboard_failed", { state: String((error as { name?: unknown })?.name ?? "error").slice(0, 60) });
    return json({ ok: false, error: "unavailable" }, 502);
  }
}

/** 管理畫面的請求；不是這裡的路徑回 null。 */
export async function handleMiniApp(request: Request, env: MiniAppEnv, url: URL): Promise<Response | null> {
  if (url.pathname !== MINIAPP_PATH && !url.pathname.startsWith(`${MINIAPP_PATH}/`)) return null;
  if (request.method !== "GET") return json({ ok: false, error: "method_not_allowed" }, 405);
  switch (url.pathname) {
    case MINIAPP_PATH:
      return text(PAGE, "text/html", { "content-security-policy": CSP });
    case `${MINIAPP_PATH}/app.js`:
      return text(APP_JS, "text/javascript");
    case `${MINIAPP_PATH}/app.css`:
      return text(APP_CSS, "text/css");
    case `${MINIAPP_PATH}/api/dashboard`:
      return dashboard(request, env);
    default:
      return json({ ok: false, error: "not_found" }, 404);
  }
}
