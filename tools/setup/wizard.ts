// 設定精靈（#51）的問答流程：一步一步問 Telegram、Notion、API key 與部署設定，當場用唯讀 API 驗證，
// 再寫入 repo 外的憑證檔與 gleaner.config.json。最後問要不要部署並設定 webhook（由使用者自己執行，見 AGENTS.md）。
// 輸入輸出、網路、檔案與執行的腳本都由呼叫端提供（scripts/setup.ts），方便測試。
// 憑證的值不顯示在畫面上，也不放進任何訊息。Notion 資料庫只檢查不建立（自動建立見 #53）。
import { CARD_FIELDS, CARD_OPTIONAL_FIELDS, CLASSIFY_FIELDS, type FieldProblem, type Fields, INBOX_FIELDS,
  INBOX_OPTIONAL_FIELDS } from "../../src/core/notion-schema.ts";
import { parseJsonc, resolveConfig } from "../deploy/config.ts";
import { readEnvValues, WEBHOOK_SECRET } from "../deploy/cli.ts";
import { checkAnthropic, checkNotionSource, checkTelegram, notionId } from "./checks.ts";

export type WizardIO = {
  /** 問一個問題；直接按 Enter 時回傳 fallback。 */
  ask(question: string, fallback?: string): Promise<string>;
  /** 問憑證；輸入的字元不顯示。 */
  secret(question: string): Promise<string>;
  say(text: string): void;
};

export type WizardStep = "login" | "deploy" | "webhook";

export type WizardDeps = {
  fetch: typeof fetch;
  /** 系統語系（例如 zh-TW、en-US），決定預設語言。 */
  locale: string;
  secretsFile: string;
  configFile: string;
  /** 沒有憑證檔時的範本（.env.example）。 */
  envTemplate: string;
  /** 新設定檔的 "// 說明"。 */
  configComment: string;
  readText(path: string): string | null;
  writeText(path: string, text: string): void;
  randomSecret(): string;
  /** 執行部署相關的腳本，回傳結束碼。 */
  run(step: WizardStep, args?: string[]): Promise<number>;
};

const SECRET_NAMES = ["TELEGRAM_BOT_TOKEN", "TELEGRAM_ALLOWED_USER_ID", "TELEGRAM_WEBHOOK_SECRET", "NOTION_TOKEN",
  "ANTHROPIC_API_KEY", "YOUTUBE_API_KEY", "EXA_API_KEY"];
const ENV_LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/u;

/** 換掉憑證檔裡 name 那一行的值（保留位置與註解）；沒有這一行就加在最後。 */
export function setEnvValue(text: string, name: string, value: string): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/u);
  if (lines.at(-1) === "") lines.pop();
  let found = false;
  const out = lines.map((line) => {
    if (ENV_LINE.exec(line)?.[1] !== name) return line;
    if (found) return null;
    found = true;
    return `${name}=${value}`;
  }).filter((line): line is string => line !== null);
  if (!found) out.push(`${name}=${value}`);
  return out.join(eol) + eol;
}

type Lang = "en" | "zh";

export async function runWizard(io: WizardIO, deps: WizardDeps): Promise<number> {
  const langDefault = /^zh/iu.test(deps.locale) ? "2" : "1";
  let lang: Lang = "zh";
  for (;;) {
    const a = await io.ask("Language / 語言: 1) English  2) 繁體中文", langDefault);
    if (a === "1" || a === "2") { lang = a === "1" ? "en" : "zh"; break; }
  }
  const L = (zh: string, en: string) => (lang === "zh" ? zh : en);

  async function yesNo(question: string, fallback: boolean): Promise<boolean> {
    for (;;) {
      const a = (await io.ask(`${question} (y/n)`, fallback ? "y" : "n")).toLowerCase();
      if (["y", "yes", "是"].includes(a)) return true;
      if (["n", "no", "否"].includes(a)) return false;
      io.say(L("請回答 y 或 n。", "Please answer y or n."));
    }
  }
  /** 問憑證；已有值時按 Enter 保留。required 時不接受空白。 */
  async function secret(label: string, current: string, required: boolean): Promise<string> {
    for (;;) {
      const hint = current ? L("（已設定，按 Enter 保留）", " (already set, press Enter to keep)")
        : required ? "" : L("（選用，按 Enter 略過）", " (optional, press Enter to skip)");
      const typed = (await io.secret(`${label}${hint}`)).trim();
      if (typed) return typed;
      if (current || !required) return current;
      io.say(L("這一項是必要的。", "This one is required."));
    }
  }
  /** 問一個值並檢查；不合格時說明並重問。 */
  async function value(question: string, fallback: string, check: (v: string) => string | null): Promise<string> {
    for (;;) {
      const a = await io.ask(question, fallback);
      const problem = check(a);
      if (!problem) return a;
      io.say(problem);
    }
  }

  // 讀現有的憑證檔與設定檔：現有的值當預設值，重跑精靈只改需要改的。
  let envText = deps.readText(deps.secretsFile) ?? deps.envTemplate;
  const env = readEnvValues(envText, SECRET_NAMES);
  const configText = deps.readText(deps.configFile);
  let config: Record<string, unknown> = {};
  if (configText !== null) {
    try {
      const parsed = parseJsonc(configText);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) config = parsed as Record<string, unknown>;
    } catch {
      io.say(L(`讀不了 ${deps.configFile}，這次從頭建立（原本的內容會被取代）。`,
        `Cannot read ${deps.configFile}; starting a new one (it will be replaced).`));
    }
  } else {
    config = { "// 說明": deps.configComment };
  }
  const str = (key: string, fallback = "") => (typeof config[key] === "string" ? config[key] as string : fallback);
  const bool = (key: string) => config[key] === true;
  const num = (key: string, fallback: number) => (typeof config[key] === "number" ? String(config[key]) : String(fallback));

  io.say(L(`憑證會寫進 ${deps.secretsFile}，設定寫進 ${deps.configFile}。憑證的值不會顯示在畫面上。`,
    `Credentials go to ${deps.secretsFile}; settings go to ${deps.configFile}. Credential values are never shown.`));

  // 1. Telegram
  io.say(L("\n== Telegram ==\n在 Telegram 找 @BotFather 建立 Bot，複製它給的 token。",
    "\n== Telegram ==\nCreate a bot with @BotFather in Telegram and copy the token it gives you."));
  for (;;) {
    env.TELEGRAM_BOT_TOKEN = await secret("Bot token", env.TELEGRAM_BOT_TOKEN ?? "", true);
    const result = await checkTelegram(env.TELEGRAM_BOT_TOKEN, deps.fetch);
    if (result.ok) { io.say(L(`Bot：${result.detail}`, `Bot: ${result.detail}`)); break; }
    if (result.detail === "network" && !await yesNo(L("連不上 Telegram。再試一次嗎？（n = 先不檢查）",
      "Cannot reach Telegram. Try again? (n = skip the check)"), true)) break;
    if (result.detail !== "network") {
      io.say(L("Telegram 不接受這個 token，請重新複製（@BotFather → /mybots → API Token）。",
        "Telegram rejected this token. Copy it again (@BotFather → /mybots → API Token)."));
      env.TELEGRAM_BOT_TOKEN = "";
    }
  }
  io.say(L("Bot 只接受妳自己的訊息，需要妳的 Telegram 數字使用者 ID（可以傳訊息給 @userinfobot 查詢）。",
    "The bot only accepts your own messages, so it needs your numeric Telegram user ID (ask @userinfobot to find it)."));
  env.TELEGRAM_ALLOWED_USER_ID = await value(L("妳的 Telegram 使用者 ID", "Your Telegram user ID"),
    env.TELEGRAM_ALLOWED_USER_ID ?? "",
    (v) => (/^[1-9][0-9]{0,19}$/u.test(v) ? null : L("使用者 ID 要是數字。", "The user ID must be a number.")));
  if (!WEBHOOK_SECRET.test(env.TELEGRAM_WEBHOOK_SECRET ?? "")) {
    env.TELEGRAM_WEBHOOK_SECRET = deps.randomSecret();
    io.say(L("已產生 webhook 驗證字串。", "Generated the webhook secret."));
  }

  // 2. 功能
  io.say(L("\n== 功能 ==", "\n== Features =="));
  let classify = await yesNo(L("自動分類收件（用 Claude API，花 API 額度）？", "Classify new items automatically (uses Claude API credit)?"),
    bool("classify"));
  const autoOrganize = await yesNo(L("自動整理成卡片（需要自動分類與卡片資料庫）？",
    "Organize items into cards automatically (needs classification and a cards database)?"), bool("autoOrganize"));
  if (autoOrganize && !classify) {
    classify = true;
    io.say(L("自動整理需要自動分類，已一併開啟。", "Card organizing needs classification, so classification is on too."));
  }
  const obsidianSync = await yesNo(L("同步卡片到 Obsidian（經 Cloudflare R2）？", "Sync cards to Obsidian (through Cloudflare R2)?"),
    bool("obsidianSync"));

  // 3. Notion
  io.say(L("\n== Notion ==\n在 https://www.notion.so/profile/integrations 建立內部整合，複製它的 token，並在資料庫的「連線」加入這個整合。",
    "\n== Notion ==\nCreate an internal integration at https://www.notion.so/profile/integrations, copy its token, and add it to each database under Connections."));
  env.NOTION_TOKEN = await secret("Notion token", env.NOTION_TOKEN ?? "", true);

  /** 問資料庫 ID 並檢查欄位。回傳 data source ID。 */
  async function notionSource(label: string, current: string, fields: Fields, optional: Fields): Promise<string> {
    for (;;) {
      const typed = await value(L(`${label}（資料庫網址或 data source ID）`, `${label} (database URL or data source ID)`), current,
        (v) => (notionId(v) ? null : L("找不到 32 位的 ID，請貼資料庫網址或 ID。", "No 32-character ID found; paste the database URL or ID.")));
      const id = notionId(typed)!;
      for (;;) {
        const result = await checkNotionSource(env.NOTION_TOKEN, id, { ...fields, ...optional }, deps.fetch);
        if (!result.ok) {
          io.say({
            unauthorized: L("Notion 不接受這個 token，或資料庫還沒在「連線」加入整合。", "Notion rejected the token, or the integration is not added to the database (Connections)."),
            not_found: L("找不到這個資料庫：確認 ID，並在資料庫的「連線」加入整合。", "Database not found: check the ID and add the integration under Connections."),
            many_sources: L("這個資料庫有多個資料來源，請改貼 data source ID（資料庫選單 → 管理資料來源 → 複製 ID）。",
              "This database has several data sources; paste the data source ID instead (database menu → Manage data sources → Copy ID)."),
            network: L("連不上 Notion，請檢查網路。", "Cannot reach Notion; check the network."),
          }[result.detail] ?? L(`Notion 回應錯誤（${result.detail}）。`, `Notion returned an error (${result.detail}).`));
          if (result.detail === "unauthorized") env.NOTION_TOKEN = await secret("Notion token", "", true);
          if (result.detail === "network" && !await yesNo(L("再試一次嗎？（n = 先不檢查）", "Try again? (n = skip the check)"), true)) return id;
          if (result.detail === "network" || result.detail === "unauthorized") continue;
          current = typed;
          break;
        }
        if (result.source !== id) io.say(L(`使用這個資料庫的 data source：${result.source}`, `Using this database's data source: ${result.source}`));
        // 選用欄位缺少沒關係，只回報型別不對的。
        const problems: FieldProblem[] = result.problems.filter((p) => !(p.name in optional && p.actual === null));
        if (!problems.length) { io.say(L("欄位都正確。", "All fields are correct.")); return result.source; }
        io.say(L("這些欄位要改（Notion 欄位名稱要完全相同）：", "These fields need fixing (names must match exactly):"));
        for (const p of problems) {
          io.say(p.actual === null ? L(`- 缺少「${p.name}」（${p.expected}）`, `- missing "${p.name}" (${p.expected})`)
            : L(`- 「${p.name}」要是 ${p.expected}，現在是 ${p.actual}`, `- "${p.name}" must be ${p.expected}, now ${p.actual}`));
        }
        const a = await value(L("改好後輸入 r 重新檢查，或 s 先略過", "Enter r to check again after fixing, or s to skip for now"), "r",
          (v) => (["r", "s"].includes(v.toLowerCase()) ? null : L("請輸入 r 或 s。", "Please enter r or s.")));
        if (a.toLowerCase() === "s") return result.source;
      }
    }
  }
  const inbox = await notionSource(L("收件匣資料庫", "Inbox database"), str("notionDataSource"),
    classify ? { ...INBOX_FIELDS, ...CLASSIFY_FIELDS } : INBOX_FIELDS, INBOX_OPTIONAL_FIELDS);
  let cards = str("cardsDataSource");
  if (autoOrganize || obsidianSync) {
    cards = await notionSource(L("卡片資料庫", "Cards database"), cards, CARD_FIELDS, CARD_OPTIONAL_FIELDS);
  }

  // 4. 其他 API key
  io.say(L("\n== API key ==\nAnthropic：https://platform.claude.com 的 API Keys 頁面。",
    "\n== API keys ==\nAnthropic: the API Keys page at https://platform.claude.com."));
  // 新手模式（#54）：沒開自動整理時 Anthropic key 是選用的，沒有就只用免費的 Workers AI 分類。
  for (;;) {
    env.ANTHROPIC_API_KEY = await secret("Anthropic API key", env.ANTHROPIC_API_KEY ?? "", autoOrganize);
    if (!env.ANTHROPIC_API_KEY) {
      io.say(L("沒有 Anthropic key：自動分類只用免費的 Workers AI，自動整理與 /audit 不能用。",
        "No Anthropic key: classification uses only the free Workers AI model; automatic organizing and /audit are off."));
      break;
    }
    const result = await checkAnthropic(env.ANTHROPIC_API_KEY, deps.fetch);
    if (result.ok) { io.say(L("Anthropic API key 有效。", "The Anthropic API key works.")); break; }
    if (result.detail === "network" && !await yesNo(L("連不上 Anthropic。再試一次嗎？（n = 先不檢查）",
      "Cannot reach Anthropic. Try again? (n = skip the check)"), true)) break;
    if (result.detail !== "network") {
      io.say(L(`Anthropic 不接受這個 key（${result.detail}）。`, `Anthropic rejected this key (${result.detail}).`));
      env.ANTHROPIC_API_KEY = "";
    }
  }
  io.say(L("YouTube Data API v3 key：在 Google Cloud Console 建立（讀影片標題、說明與留言）。",
    "YouTube Data API v3 key: create one in Google Cloud Console (reads video titles, descriptions and comments)."));
  env.YOUTUBE_API_KEY = await secret("YouTube API key", env.YOUTUBE_API_KEY ?? "", false);
  if (!env.YOUTUBE_API_KEY) {
    io.say(L("沒有 YouTube key：YouTube 影片只讀得到標題與作者。", "No YouTube key: only the title and author of YouTube videos are read."));
  }
  io.say(L("Exa API key（選用）：網站擋掉讀取時改向 Exa 拿內容。", "Exa API key (optional): fetches content when a site blocks reading."));
  env.EXA_API_KEY = await secret("Exa API key", env.EXA_API_KEY ?? "", false);

  // 5. Obsidian 與其他設定
  let vaultBase = str("vaultBase");
  let r2Bucket = str("r2Bucket", "gleaner-vault");
  if (obsidianSync) {
    io.say(L("\n== Obsidian ==", "\n== Obsidian =="));
    vaultBase = await value(L("R2 上的 vault 資料夾（Remotely Save 的 Remote Base Directory）", "Vault folder on R2 (Remotely Save's Remote Base Directory)"),
      vaultBase || "Gleaner", (v) => (/^[A-Za-z0-9_-]{1,64}$/u.test(v) && !v.startsWith("_gleaner-overflow") ? null
        : L("只能用英數、底線與連字號，例如 Gleaner。", "Use only letters, digits, _ and -, for example Gleaner.")));
    r2Bucket = await value(L("R2 bucket 名稱", "R2 bucket name"), r2Bucket,
      (v) => (/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/u.test(v) ? null : L("只能用小寫英數與連字號，3～63 個字元。", "Use 3–63 lowercase letters, digits and -.")));
    io.say(L("R2 bucket 要先在 Cloudflare 建立；加密金鑰在部署後用 node scripts/vault-key.ts 設定（見安裝文件）。",
      "Create the R2 bucket in Cloudflare first; set the encryption key after deploying with node scripts/vault-key.ts (see the install guide)."));
  }
  io.say(L("\n== 預算與時間 ==", "\n== Budget and time =="));
  const budgetResetDay = Number(await value(L("每月 Claude 預算的換月日（1～28）", "Day of month the Claude budget resets (1–28)"),
    num("budgetResetDay", 1), (v) => (/^[0-9]+$/u.test(v) && Number(v) >= 1 && Number(v) <= 28 ? null : L("要是 1～28 的整數。", "Use a whole number from 1 to 28."))));
  const monthlyBudgetUsd = Number(await value(L("每月 Claude 花費上限（美元）", "Monthly Claude spending limit (USD)"),
    num("monthlyBudgetUsd", 100), (v) => (v !== "" && Number.isFinite(Number(v)) && Number(v) >= 0 ? null : L("要是 0 以上的數字。", "Use a number of 0 or more."))));
  const timezone = await value(L("時區（IANA 名稱）", "Time zone (IANA name)"), str("timezone", "Asia/Taipei"), (v) => {
    try { new Intl.DateTimeFormat("en", { timeZone: v }); return v ? null : "?"; } catch {
      return L(`不是有效的時區：${v}（例如 Asia/Taipei）。`, `Not a valid time zone: ${v} (for example Asia/Taipei).`);
    }
  });
  const lanes = Number(await value(L("同時分類與整理幾則（0～3）", "How many items to process at once (0–3)"), num("lanes", 3),
    (v) => (/^[0-3]$/u.test(v) ? null : L("要是 0～3 的整數。", "Use a whole number from 0 to 3."))));

  Object.assign(config, { notionDataSource: inbox, classify, autoOrganize, cardsDataSource: cards, obsidianSync, vaultBase, r2Bucket,
    budgetResetDay, monthlyBudgetUsd, timezone, lanes });
  const saveConfig = () => {
    resolveConfig(config, {}); // 最後一道檢查：和部署腳本用同一套規則
    deps.writeText(deps.configFile, `${JSON.stringify(config, null, 2)}\n`);
  };
  saveConfig();
  for (const name of SECRET_NAMES) envText = setEnvValue(envText, name, env[name] ?? "");
  deps.writeText(deps.secretsFile, envText);
  io.say(L(`\n已寫入 ${deps.secretsFile}（值不顯示）與 ${deps.configFile}。`, `\nSaved ${deps.secretsFile} (values hidden) and ${deps.configFile}.`));

  // 6. 部署（使用者同意才執行）
  if (!await yesNo(L("現在部署並設定 webhook 嗎？", "Deploy now and set the webhook?"), false)) {
    io.say(L("之後可以自己執行：\n  npm run deploy -- --login   （第一次，登入 Cloudflare）\n  npm run deploy\n  node scripts/telegram-webhook.ts --set --url https://<Worker 網址>/telegram/webhook",
      "You can run these later:\n  npm run deploy -- --login   (first time, signs in to Cloudflare)\n  npm run deploy\n  node scripts/telegram-webhook.ts --set --url https://<worker URL>/telegram/webhook"));
    return 0;
  }
  if (await yesNo(L("要先登入 Cloudflare 嗎？（第一次部署選 y）", "Sign in to Cloudflare first? (y for the first deploy)"), !str("workerUrl"))) {
    const code = await deps.run("login");
    if (code !== 0) return code;
  }
  const deployed = await deps.run("deploy");
  if (deployed !== 0) {
    io.say(L("部署失敗，沒有設定 webhook。修正後重新執行 npm run setup 或 npm run deploy。",
      "Deploy failed; the webhook was not set. Fix the problem, then run npm run setup or npm run deploy again."));
    return deployed;
  }
  const url = (await value(L("Worker 網址（部署輸出裡的 https://….workers.dev）", "Worker URL (the https://….workers.dev in the deploy output)"),
    str("workerUrl"), (v) => {
      try { if (new URL(v).protocol === "https:") return null; } catch { /* 下面一起說明 */ }
      return L("要是 https 網址。", "Use an https URL.");
    })).replace(/\/+$/u, "");
  config.workerUrl = url;
  saveConfig();
  const code = await deps.run("webhook", ["--set", "--url", `${url}/telegram/webhook`]);
  if (code === 0) io.say(L("完成。在 Telegram 傳一個連結給 Bot 試試看。", "Done. Send the bot a link in Telegram to try it."));
  return code;
}

