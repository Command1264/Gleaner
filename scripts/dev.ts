// 用 repo 外的憑證檔啟動本機 `wrangler dev`。Windows、macOS、Linux 都能執行（#2）。
//
// Wrangler 預設只讀設定檔同資料夾的 .dev.vars／.env。本腳本改用 `wrangler dev --env-file <路徑>` 讀 repo 外的憑證檔；
// wrangler.jsonc 的 secrets.required 限定 Worker 只拿到列出的變數。腳本本身只讀變數名稱，不印出、不保存值。
// Wrangler 的 log 與 dev registry 導到專案內被 Git 忽略的 .wrangler/，不寫入使用者設定資料夾。詳見 docs/ARCHITECTURE.md 第 6 節。
//
// 用法（在專案根目錄）：
//   node scripts/dev.ts --check-only                  只檢查憑證檔格式並列出已填寫與缺少的變數名稱，不啟動 Wrangler
//   node scripts/dev.ts --port 8788                   認得以外的參數原樣交給 wrangler dev
//
// 參數：
//   --secrets-file <路徑>     憑證檔。預設依序是環境變數 GLEANER_SECRETS_FILE、<專案資料夾>/secrets/gleaner.env
//                            （專案資料夾 = 主要 checkout repo/ 的上一層）。
//   --acceptance              本機驗收模式：關掉 Telegram（不發回覆與通知），Notion 只寫進 --acceptance-data-source，
//                            不使用憑證檔裡的 NOTION_INBOX_DATA_SOURCE_ID。合成更新用 src/config.ts 的本機假擁有者與假 webhook secret。
//   --acceptance-data-source <ID>   驗收模式寫入的測試 data source ID（必填）。
//   --classify                開啟自動分類。測試預設只用免費的 Workers AI（Gemma 4 → Qwen3.8），不花 Claude API 額度
//                            （2026-11-29 使用者決定）；要測 Claude 時加 --use-claude，照 wrangler.jsonc 的正式順序。
//   --use-claude              搭配 --classify：呼叫 Claude（花 Claude API 額度）。只在必要時使用。
//   --auto-organize           驗收模式專用：分類後自動整理成卡片（Claude Opus，花 API 額度），
//                            卡片只寫進 --acceptance-cards-data-source。要搭配 --acceptance 與 --classify。
//   --acceptance-cards-data-source <ID>   測試卡片資料庫 data source ID：--auto-organize 必填；不自動整理時也可以給，
//                            讓分類樹的改名、合併、刪除（/__dev/taxonomy）改測試卡片。
//
// Workers AI 需要 Cloudflare 登入：與部署腳本共用 <專案資料夾>/secrets/wrangler-config（node scripts/deploy.ts --login 登入過的資料）；
// 沒有登入資料時退回專案內的 .wrangler/xdg-config。
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DATA_SOURCE_ID, isInside, OPTIONAL_SECRETS, parseDevArgs, scanEnvFile } from "../tools/deploy/cli.ts";
import { devWrangler } from "../tools/deploy/config.ts";
import { defaultSecretsFile, projectRoot, runMain, runWrangler, wranglerEnv } from "../tools/deploy/runtime.ts";

// 本機開發一定要的項目：wrangler.jsonc 的 secrets.required，加上 TELEGRAM_WEBHOOK_SECRET（部署按鈕可以不填，本機要用憑證檔的值）。
// 收件匣 1.4.0 以前叫 NOTION_DATA_SOURCE_ID（#223）：憑證檔用舊名稱也可以，Worker 兩個都認得（src/config.ts）。
const INBOX = "NOTION_INBOX_DATA_SOURCE_ID";
const LEGACY_INBOX = "NOTION_DATA_SOURCE_ID";
const EXPECTED = ["TELEGRAM_BOT_TOKEN", "TELEGRAM_ALLOWED_USER_ID", "TELEGRAM_WEBHOOK_SECRET", "NOTION_TOKEN", INBOX];

async function main(): Promise<number> {
  const args = parseDevArgs(process.argv.slice(2));
  let secretsFile = args.secretsFile || process.env.GLEANER_SECRETS_FILE || "";
  if (!secretsFile) {
    try { secretsFile = defaultSecretsFile(); } catch {
      throw new Error("找不到 Git repository，無法推算憑證檔位置。請用 --secrets-file 指定。");
    }
  }
  if (!existsSync(secretsFile) || !statSync(secretsFile).isFile()) {
    throw new Error(`找不到憑證檔：${secretsFile}。請依 .env.example 的變數名稱建立。`);
  }
  secretsFile = resolve(secretsFile);
  if (isInside(secretsFile, projectRoot)) {
    throw new Error(`憑證檔在 repository 內（${secretsFile}）。請移到 repo 外，見 docs/ARCHITECTURE.md 第 6 節。`);
  }

  // 防止 repo 內誤放的 .dev.vars／.env 被其他工具讀到；本專案的憑證只放 repo 外。
  const shadowing = readdirSync(projectRoot, { withFileTypes: true })
    .filter((e) => e.isFile() && (/^\.dev\.vars(\..+)?$/u.test(e.name) || (/^\.env(\..+)?$/u.test(e.name) && e.name !== ".env.example")))
    .map((e) => e.name);
  if (shadowing.length) throw new Error(`專案根目錄有 ${shadowing.join(", ")}。憑證只放 repo 外，請移除後再執行。`);

  // 只檢查格式與變數名稱；值不保存、不輸出。
  const { filled } = scanEnvFile(readFileSync(secretsFile, "utf8"));
  const legacyInbox = !filled.includes(INBOX) && filled.includes(LEGACY_INBOX);
  const missing = EXPECTED.filter((name) => !filled.includes(name) && !(name === INBOX && legacyInbox));
  console.log(`憑證檔：${secretsFile}`);
  console.log(`已填寫：${filled.length ? filled.join(", ") : "（無）"}`);
  console.log(`缺少：${missing.length ? missing.join(", ") : "（無）"}`);
  if (args.checkOnly) return 0;

  const modeArgs: string[] = [];
  if (args.acceptance) {
    if (!DATA_SOURCE_ID.test(args.acceptanceDataSource ?? "")) throw new Error("驗收模式需要 --acceptance-data-source <測試 data source ID>。");
    modeArgs.push("--var", "GLEANER_ACCEPTANCE:1", "--var", `GLEANER_ACCEPTANCE_DATA_SOURCE_ID:${args.acceptanceDataSource}`);
    console.log(`驗收模式：Telegram 關閉；Notion 只寫入 ${args.acceptanceDataSource}`);
  }
  if (args.classify) {
    modeArgs.push("--var", "GLEANER_CLASSIFY:1");
    if (args.useClaude) {
      console.log("自動分類：開啟，照正式順序（會呼叫 Claude，花 Claude API 額度）");
    } else {
      modeArgs.push("--var", "GLEANER_CLASSIFY_MODELS:workers-ai:@cf/google/gemma-4-26b-a4b-it,workers-ai:@cf/qwen/qwen3.8-27b");
      console.log("自動分類：開啟，只用 Workers AI（免費額度內；要測 Claude 加 --use-claude）");
    }
  }
  if (args.autoOrganize) {
    if (!args.acceptance || !args.classify) throw new Error("--auto-organize 只能搭配 --acceptance 與 --classify 使用（不寫正式卡片資料庫）。");
    if (!DATA_SOURCE_ID.test(args.acceptanceCardsDataSource ?? "")) {
      throw new Error("--auto-organize 需要 --acceptance-cards-data-source <測試卡片 data source ID>。");
    }
    modeArgs.push("--var", "GLEANER_AUTO_ORGANIZE:1", "--var", `GLEANER_ACCEPTANCE_CARDS_DATA_SOURCE_ID:${args.acceptanceCardsDataSource}`);
    console.log(`自動整理：開啟（會呼叫 Claude Opus 寫卡片，花 Claude API 額度）；卡片只寫入 ${args.acceptanceCardsDataSource}`);
  } else if (args.acceptanceCardsDataSource) {
    // 不自動整理、只接測試卡片資料庫（#133 第 2c 步 Q23：分類樹的改名、合併、刪除要改卡片，不花 Claude 額度）。
    if (!args.acceptance) throw new Error("--acceptance-cards-data-source 只能搭配 --acceptance 使用（不寫正式卡片資料庫）。");
    if (!DATA_SOURCE_ID.test(args.acceptanceCardsDataSource)) throw new Error("--acceptance-cards-data-source 要是 data source ID。");
    modeArgs.push("--var", `GLEANER_ACCEPTANCE_CARDS_DATA_SOURCE_ID:${args.acceptanceCardsDataSource}`);
    console.log(`卡片資料庫：只寫入 ${args.acceptanceCardsDataSource}（不自動整理；分類樹的改名、合併、刪除與稽核用）`);
  }

  // Wrangler 全域設定（含登入）：優先用部署腳本 --login 登入過的共用資料夾（repo 外），Workers AI 需要登入。
  const shared = join(dirname(secretsFile), "wrangler-config");
  const configHome = existsSync(shared) && statSync(shared).isDirectory() ? shared : join(projectRoot, ".wrangler", "xdg-config");
  // 選用的 secret 與 TELEGRAM_WEBHOOK_SECRET（#54）不在 wrangler.jsonc 的 secrets.required：有填的加進暫時的設定檔，Worker 才拿得到；結束時刪除。
  const generated = join(projectRoot, "wrangler.dev.json");
  const dev = devWrangler(readFileSync(join(projectRoot, "wrangler.jsonc"), "utf8"),
    ["TELEGRAM_WEBHOOK_SECRET", ...OPTIONAL_SECRETS].filter((name) => filled.includes(name)));
  // 憑證檔只有舊名稱：清單改成舊名稱，Wrangler 才會載入它。
  if (legacyInbox) {
    const secrets = dev.secrets as { required: string[] };
    secrets.required = secrets.required.map((name) => (name === INBOX ? LEGACY_INBOX : name));
  }
  writeFileSync(generated, `${JSON.stringify(dev, null, 2)}\n`, "utf8");
  const remove = () => rmSync(generated, { force: true });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => { remove(); process.exit(130); });
  try {
    // 本機用 src/dev-entry.ts：與正式進入點相同，另外注入驗收用的測試影片（正式 bundle 不含 mp4，#52）。
    const result = await runWrangler(["dev", "src/dev-entry.ts", "--config", generated, "--env-file", secretsFile,
      "--var", "GLEANER_DEV_ROUTES:1", ...modeArgs, ...args.passthrough], wranglerEnv(configHome));
    return result.code;
  } finally {
    remove();
  }
}

runMain(main);
