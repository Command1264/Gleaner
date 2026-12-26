import { type AcceptanceVars, cleanEnv, configStatus, runtimeEnv, webhookSecret } from "./config.ts";
import { WEBHOOK_PATH, handleWebhook, secretMatches } from "./webhook.ts";
import { log } from "./log.ts";
import { DEFAULT_CLASSIFY_MODELS, ModelRouter, modelsFromSpec } from "./llm.ts";
import { fetchMeta } from "./metadata.ts";
import { buildPrompt, noteText, parseResult, readingScope } from "./core/classify.ts";
import { released } from "./rpc.ts";
import { DRAIN_CRON, DRAIN_LOOPS } from "./overflow.ts";
import { handleHome } from "./home.ts";
import { handleMiniApp } from "./miniapp/routes.ts";
import { handleMcpRoutes } from "./mcp/routes.ts";
import { parseTaxonomyEdit } from "./core/taxonomy.ts";
import { runOfficialUsage } from "./official-usage.ts";
import { DEPLOYED_PATH, countRequest } from "./worker-requests.ts";

export { InboxDO } from "./inbox-do.ts";
export { VaultDO } from "./vault-do.ts";
export { LaneDO } from "./lane-do.ts";

/** 本機開發才有的設定（scripts/dev.ts 以 --var 傳入；部署的 Worker 沒有）。 */
type WorkerEnv = Env & AcceptanceVars;

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });

/** 錯誤物件上的欄位（例如 message、code）；沒有時為 undefined。丟出的可能是任何值，只能當成一般物件讀欄位。 */
const errorField = (error: unknown, field: string): unknown =>
  (error !== null && typeof error === "object" ? (error as Record<string, unknown>)[field] : undefined);

/**
 * 部署腳本（scripts/deploy.ts）部署或回退成功後呼叫：立刻比對版本、發部署通知（#124），不必等下一次排程。
 * 用 Telegram webhook 的 secret 驗證（部署腳本從憑證檔讀，Agent 不經手）。比對本身冪等，重複呼叫不會重複通知。
 * 腳本帶上剛部署的版本 ID（X-Gleaner-Expected-Version）：回應的若是還沒換掉的舊版本，回 409 不比對，
 * 腳本再試（#137：舊版本先回應會被誤判成「版本沒變」，甚至「已回退」）。回應附 announce 的結果。
 */
const DEPLOY_SECRET_HEADER = "X-Gleaner-Deploy-Secret";
const EXPECTED_VERSION_HEADER = "X-Gleaner-Expected-Version";

async function announceDeployed(request: Request, env: WorkerEnv): Promise<Response> {
  const expected = await webhookSecret(env);
  if (!expected
    || !(await secretMatches(request.headers.get(DEPLOY_SECRET_HEADER) ?? "", expected))) {
    log("WARN", "deployed_bad_secret");
    return json({ ok: false, error: "unauthorized" }, 401);
  }
  const version = env.CF_VERSION_METADATA;
  if (!env.INBOX || !version?.id) return json({ ok: false, error: "no_version" }, 503);
  const wanted = request.headers.get(EXPECTED_VERSION_HEADER);
  if (wanted && wanted !== version.id) return json({ ok: false, error: "version_mismatch", version: version.id }, 409);
  try {
    const result = await env.INBOX.get(env.INBOX.idFromName("inbox"))
      .announceVersion({ id: version.id, timestamp: version.timestamp }, true, new URL(request.url).origin);
    // InboxDO 還在跑舊程式：和「舊版本先回應」一樣回 409，部署腳本會再試。
    if (result === "stale") return json({ ok: false, error: "inbox_stale", version: version.id }, 409);
    return json({ ok: true, version: version.id, result });
  } catch (error) {
    log("ERROR", "deployed_announce_failed", { state: String(errorField(error, "name") ?? "error").slice(0, 60) });
    return json({ ok: false, error: "announce_failed", version: version.id }, 502);
  }
}

/** 補存額度用完時暫存的分享：一批做完還有就立刻接下一批（overflow.ts）。 */
async function drainStashed(vaults: NonNullable<WorkerEnv["VAULT"]>, ownRun: boolean): Promise<void> {
  const vault = vaults.get(vaults.idFromName("vault"));
  for (let i = 0; i < DRAIN_LOOPS; i++) {
    if (!released(await vault.drainOverflow(ownRun && i === 0)).more) return;
  }
}

const routes = {
  async fetch(request: Request, rawEnv: WorkerEnv, ctx: ExecutionContext): Promise<Response> {
    // 部署按鈕填的 "-" 當成沒設定、Notion 欄位的網址換成 ID（#194）。
    const env = cleanEnv(rawEnv);
    const url = new URL(request.url);

    if (url.pathname === WEBHOOK_PATH) {
      return handleWebhook(request, env);
    }

    // 首頁：顯示設定狀態；部署按鈕裝的 Worker 在這裡自動設定 webhook（home.ts，#54）。
    if (request.method === "GET" && url.pathname === "/") {
      return handleHome(env, url.origin, undefined,
        async () => released(await env.INBOX.get(env.INBOX.idFromName("inbox")).setupCheck()));
    }

    // 遠端 MCP 與它的 OAuth 登入（#133 第 4 步）：本機 Agent 讀分類樹、提出修改。
    const mcp = await handleMcpRoutes(request, env, ctx, url);
    if (mcp) return mcp;

    // 管理畫面（Telegram Mini App，#52）：畫面本身與擁有者才拿得到的資料。
    const miniApp = await handleMiniApp(request, env, url);
    if (miniApp) return miniApp;

    if (request.method === "GET" && url.pathname === "/health") {
      return json({ ok: true });
    }

    if (request.method === "POST" && url.pathname === DEPLOYED_PATH) {
      return announceDeployed(request, env);
    }

    // 本機驗收模式專用（#133 第 2c 步 Q23）：分類樹的改名、合併、刪除與全部復原。管理 API 要 Telegram 的簽章，
    // 驗收模式關掉了 Telegram，所以另開這個入口；寫入目標是驗收模式固定的測試資料庫（runtimeEnv）。
    if (env.GLEANER_DEV_ROUTES === "1" && env.GLEANER_ACCEPTANCE === "1" && url.pathname === "/__dev/taxonomy") {
      const inbox = env.INBOX.get(env.INBOX.idFromName("inbox"));
      if (request.method === "GET") {
        return json({ view: released(await inbox.taxonomyView()), jobs: released(await inbox.taxonomyJobList()) });
      }
      if (request.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
      const body = await request.json().catch(() => null) as { kind?: unknown; job?: unknown } | null;
      // 跟上 Notion 畫面裡的改名（第 2d 步）：平常由排程每 15 分鐘做，驗收時可以手動跑一次。
      if (body?.kind === "sync") return json({ ok: true, result: released(await inbox.syncTaxonomy()) });
      if (body?.kind === "undo") {
        if (!Number.isSafeInteger(body.job)) return json({ ok: false, error: "bad_request" }, 400);
        return json({ ok: true, result: released(await inbox.taxonomyUndo(body.job as number)) });
      }
      const edit = parseTaxonomyEdit(body);
      if (!edit) return json({ ok: false, error: "bad_request" }, 400);
      return json({ ok: true, result: released(await inbox.taxonomyAction(edit, "acceptance")) });
    }

    // 只在本機啟動腳本加上 --var GLEANER_DEV_ROUTES:1 時開放；部署的 Worker 沒有這個變數。
    if (env.GLEANER_DEV_ROUTES === "1" && request.method === "GET") {
      if (url.pathname === "/__dev/config") {
        // data source ID 不是秘密；顯示出來，驗收前才能確認寫入目標。
        const acceptance = env.GLEANER_ACCEPTANCE === "1";
        const effective = acceptance ? runtimeEnv(env) : env;
        return json({ ...configStatus(effective), acceptance,
          ...(acceptance ? { notionDataSource: effective.NOTION_INBOX_DATA_SOURCE_ID, telegram: "off",
            autoOrganize: effective.GLEANER_AUTO_ORGANIZE === "1", cardsDataSource: effective.NOTION_CARDS_DATA_SOURCE_ID } : {}) });
      }
      if (url.pathname === "/__dev/classify-preview") {
        // 試分類：抓網頁標題與簡介、呼叫模型，回傳結果但不寫 Notion。用來比較模型（階段 (b)）。
        const target = url.searchParams.get("url") ?? "";
        const model = url.searchParams.get("model") ?? "";
        if (!/^https?:\/\//u.test(target)) return json({ ok: false, error: "bad_request" }, 400);
        // model 可以是單一個「供應者:模型」或 @cf/ 開頭的 Workers AI 模型；沒給時照 GLEANER_CLASSIFY_MODELS 的順序。
        const spec = model ? (model.startsWith("@cf/") ? `workers-ai:${model}` : model)
          : env.GLEANER_CLASSIFY_MODELS || DEFAULT_CLASSIFY_MODELS;
        const models = modelsFromSpec(spec, env);
        if (!models.length) return json({ ok: false, error: "no_usable_model" }, 400);
        const classifier = new ModelRouter(models);
        const notes = noteText(url.searchParams.get("text") ?? "");
        const tags = (url.searchParams.get("tags") ?? "").split(",").filter(Boolean);
        const meta = await fetchMeta(target, { youtubeKey: env.YOUTUBE_API_KEY || "" });
        const started = Date.now();
        try {
          const { raw, name, costUsd } = await classifier.classify(buildPrompt({ url: target, notes, meta, tags }));
          let result = null;
          let error: unknown = null;
          try { result = parseResult(raw, tags); } catch (e) { error = errorField(e, "message"); }
          return json({ ok: true, model: name, costUsd, scope: readingScope({ note: notes, meta }), meta,
            result, error, raw, ms: Date.now() - started });
        } catch (e) {
          return json({ ok: false, model: classifier.name, error: errorField(e, "code") ?? "model_error", meta });
        }
      }
      if (url.pathname === "/__dev/inbox") {
        const inbox = env.INBOX.get(env.INBOX.idFromName("inbox"));
        return json({ ...released(await inbox.ping()), ...(env.GLEANER_ACCEPTANCE === "1" ? released(await inbox.devSnapshot()) : {}) });
      }
    }

    return json({ ok: false, error: "not_found" }, 404);
  },
};

export default {
  async fetch(request: Request, env: WorkerEnv, ctx: ExecutionContext): Promise<Response> {
    const response = await routes.fetch(request, env, ctx);
    if (env.INBOX) {
      countRequest(new URL(request.url).pathname, response.status, () => env.INBOX.get(env.INBOX.idFromName("inbox")),
        (work) => ctx.waitUntil(work));
    }
    return response;
  },

  // 每 15 分鐘：排一次卡片匯出掃描（ADR 0004；設定不完整時 VaultDO 自己不做事），補存額度用完時暫存在 R2 的分享（overflow.ts），
  // 並把目前的版本交給 InboxDO，部署了新版本或回退時通知擁有者（#124；平常由部署腳本呼叫 /deployed 立刻通知，這裡是備援）。
// 也讓 InboxDO 跟上使用者在 Notion 畫面裡改的選項名稱（#133 第 2d 步），每天查一次 GitHub 上有沒有更新的正式版本（#54；GLEANER_UPDATE_CHECK=0 時不查）。
  async scheduled(controller: ScheduledController, rawEnv: WorkerEnv, ctx: ExecutionContext): Promise<void> {
    const env = cleanEnv(rawEnv);
    if (env.VAULT && env.VAULT_BUCKET) {
      ctx.waitUntil(drainStashed(env.VAULT, controller.cron === DRAIN_CRON).catch(() => log("ERROR", "overflow_drain_failed")));
    }
    // 額度重設後的那兩次只補存暫存的分享，例行工作照每 15 分鐘的排程。
    if (controller.cron === DRAIN_CRON) return;
    const version = env.CF_VERSION_METADATA;
    if (env.INBOX && version?.id) {
      // 排程不判斷回退（可能碰到還沒換掉的舊執行個體，#137），只補送部署腳本沒送成的新版本通知。
      ctx.waitUntil(env.INBOX.get(env.INBOX.idFromName("inbox")).announceVersion({ id: version.id, timestamp: version.timestamp }, false)
        .then(() => undefined, () => log("ERROR", "deploy_notice_failed")));
    }
    if (env.INBOX) {
      ctx.waitUntil(env.INBOX.get(env.INBOX.idFromName("inbox")).checkUpdate(env.GLEANER_UPDATE_CHECK !== "0")
        .then(() => undefined, () => log("ERROR", "update_check_error")));
    }
    if (env.INBOX) {
      // 跟上使用者在 Notion 畫面裡改的分類、標籤名稱（#133 第 2d 步，Q24）。
      ctx.waitUntil(env.INBOX.get(env.INBOX.idFromName("inbox")).syncTaxonomy()
        .then(() => undefined, () => log("ERROR", "taxonomy_sync_error")));
    }
    if (env.VAULT) ctx.waitUntil(env.VAULT.get(env.VAULT.idFromName("vault")).scan());
    // Cloudflare 官方用量（#332）：要等查詢十幾秒，直接等它做完（排程可以跑 15 分鐘；waitUntil 在排程裡能延長多久，官方沒寫）。
    await runOfficialUsage(env).catch(() => log("ERROR", "official_usage_error"));
  },
};
