// 部署 Gleaner Worker 到 Cloudflare。部署前必須取得使用者同意（AGENTS.md）。Windows、macOS、Linux 都能執行（#2）。
//
// 用法（在專案根目錄）：
//   node scripts/deploy.ts --dry-run                         只打包與檢查，不上傳
//   npm run deploy                                      正式部署
//   node scripts/deploy.ts --login [--browser=false]         只執行 wrangler login（由使用者登入 Cloudflare）
//   node scripts/deploy.ts --versions                        列出最近的版本與部署（回退前找版本 ID）
//   node scripts/deploy.ts --rollback --version <ID> --message "原因" [--dry-run]
// 也可以直接執行 node scripts/deploy.ts <參數>。
//
// 參數（命令列優先於設定檔）：
//   --config <路徑>              設定檔。預設是主要 checkout 根目錄的 gleaner.config.json；沒有時只用命令列參數。
//   --notion-data-source <ID>    Worker 寫入的 Notion data source（設定檔的 notionDataSource）。
//   --classify                   開啟自動分類（收件匣要先有分類欄位）。
//   --auto-organize              開啟自動整理（ADR 0005），要搭配 --classify 與 --cards-data-source。
//   --lanes <0～3>               同時分類與整理幾則（ADR 0006）；0 回到一則一則做。
//   --budget-reset-day <1～28>   每月 Claude 預算的換月日（UTC 00:00，#151）。
//   --cards-data-source <ID>     Notion 卡片資料庫（自動整理與 Obsidian 同步用，ADR 0004）。
//   --vault-base <資料夾>        給了就開啟 Obsidian 同步（R2 上的 vault 資料夾）。加密金鑰用 scripts/vault-key.ts 另外設定。
//   --secrets-file <路徑>        憑證檔。預設是設定檔的 secretsFile；都沒有時用 <專案資料夾>/secrets/gleaner.env。
//   --worker-url <網址>          部署或回退成功後呼叫 <網址>/deployed，讓 Bot 立刻發部署通知（#124）。
//   --message <文字>             --rollback 的原因（交給 wrangler rollback；不加時 wrangler 會互動確認）。
//   --                           之後的參數原樣交給 wrangler。
//
// 安全：
// - 從 repo 外的憑證檔只取 Worker 需要的變數，寫成暫存 JSON（放在憑證檔所在資料夾），以 `wrangler deploy --secrets-file`
//   上傳，結束（含 Ctrl+C）一定刪除。只印變數名稱，不印值。
// - 收件匣 NOTION_INBOX_DATA_SOURCE_ID 一律用設定檔或 --notion-data-source，不使用憑證檔裡的值，避免測試視窗誤寫正式收件匣。
//   卡片資料庫 NOTION_CARDS_DATA_SOURCE_ID 也是 secret（#223）：沒設定時上傳 "-"（Worker 當成沒設定），換掉上一次部署的值。
//   1.4.0 以前的收件匣 secret NOTION_DATA_SOURCE_ID 用同一個值一起上傳：回退到 1.4.0 以前的版本時舊程式讀得到
//   （回退只換程式碼、secret 不變，docs/runbooks/rollback.zh-TW.md）。
// - 設定由 tools/deploy/config.ts 檢查，產生這次部署用的 wrangler.deploy.json（部署完刪除）：Obsidian 同步關閉時不綁定 R2。
// - Wrangler 的登入資料放在憑證檔所在資料夾的 wrangler-config（repo 外、所有 worktree 共用）。Agent 不讀取這個資料夾。
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { configSets, checkDeploySecrets, DEPLOY_SECRETS, deployedVersionId, noticeText, OPTIONAL_SECRETS, parseDeployArgs, workersBuildArgs,
  readEnvValues } from "../tools/deploy/cli.ts";
import { CARDS_SECRET, deployPlan, INBOX_SECRET, LEGACY_SECRETS, resolveConfig } from "../tools/deploy/config.ts";
import { mainCheckoutRoot, projectRoot, runMain, runWrangler, warn, wranglerEnv } from "../tools/deploy/runtime.ts";

const isFile = (path: string) => existsSync(path) && statSync(path).isFile();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 結束時（含 Ctrl+C）一定刪除的檔案：暫存 secret 與產生的 wrangler 設定。 */
const cleanup = new Set<string>();
function removeAll(): void {
  for (const path of cleanup) rmSync(path, { force: true });
  cleanup.clear();
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => { removeAll(); process.exit(130); });
}

/**
 * 部署或回退成功後通知 Worker 立刻比對版本、發部署通知（#124）。帶上剛部署的版本 ID：
 * 回應的若是還沒換掉的舊版本（沒有 /deployed 的回 404，有的回 409；InboxDO 還在跑舊程式也回 409），每 5 秒再試，最多 12 次（約 1 分鐘，#137）。
 * 失敗只警告、不影響部署結果：新版本的通知會由 Worker 的排程在 15 分鐘內補送（回退的通知只由這裡送）。
 */
async function sendDeployNotice(workerUrl: string, secret: string | undefined, expected: string): Promise<void> {
  if (!workerUrl) { warn("沒有設定 workerUrl，不立刻通知；排程 15 分鐘內會送出新版本的部署通知。"); return; }
  if (!secret) { warn("憑證檔沒有 TELEGRAM_WEBHOOK_SECRET，不立刻通知；排程 15 分鐘內會送出新版本的部署通知。"); return; }
  const headers: Record<string, string> = { "X-Gleaner-Deploy-Secret": secret };
  if (expected) headers["X-Gleaner-Expected-Version"] = expected;
  for (let i = 1; i <= 12; i++) {
    await sleep(5000);
    let status = 0;
    try {
      const res = await fetch(`${workerUrl}/deployed`, { method: "POST", headers, signal: AbortSignal.timeout(30_000) });
      status = res.status;
      if (res.ok) {
        const reply = await res.json() as { result?: unknown; version?: unknown };
        // 不認得期望版本標頭的舊版本（#137 之前）會照常回 200：腳本這邊也比對，不是剛部署的版本就再試。
        if (expected && reply.version !== expected) continue;
        console.log(`已通知 Worker（版本 ${String(reply.version)}）：${noticeText(reply.result)}。`);
        return;
      }
    } catch { /* 連線失敗：status 維持 0 */ }
    if (status !== 404 && status !== 409) { warn(`通知 Worker 失敗（HTTP ${status}）：排程 15 分鐘內會送出新版本的部署通知。`); return; }
  }
  warn("新版本約 1 分鐘內還沒接手，或這個版本沒有部署通知（#124 之前的版本）：新版本的通知由排程 15 分鐘內補送。");
}

async function main(): Promise<number> {
  const buildArgs = workersBuildArgs(process.env, process.argv.slice(2));
  if (buildArgs) {
    console.log("在 Cloudflare Workers Builds 裡：直接執行 wrangler deploy（secret 已存在 Cloudflare）。");
    return (await runWrangler(buildArgs, process.env)).code;
  }
  const args = parseDeployArgs(process.argv.slice(2));
  const mainRoot = mainCheckoutRoot();

  // 設定檔：預設在主要 checkout 根目錄（所有 worktree 共用）。這裡先讀憑證檔與 Worker 網址，完整檢查交給 tools/deploy/config.ts。
  let configPath = "";
  if (args.config) {
    if (!isFile(args.config)) throw new Error(`找不到設定檔：${args.config}`);
    configPath = resolve(args.config);
  } else if (isFile(join(mainRoot, "gleaner.config.json"))) {
    configPath = join(mainRoot, "gleaner.config.json");
  }
  let fileConfig: unknown = {};
  if (configPath) {
    try {
      fileConfig = JSON.parse(readFileSync(configPath, "utf8"));
    } catch (error) {
      throw new Error(`讀不了設定檔 ${configPath}：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const configText = (name: string): string => {
    const value = fileConfig && typeof fileConfig === "object" ? (fileConfig as Record<string, unknown>)[name] : undefined;
    return typeof value === "string" ? value : "";
  };
  let secretsFile = args.secretsFile ?? "";
  if (!secretsFile) {
    secretsFile = configText("secretsFile");
    if (secretsFile && !isAbsolute(secretsFile)) secretsFile = resolve(dirname(configPath), secretsFile);
    if (!secretsFile) secretsFile = join(dirname(mainRoot), "secrets", "gleaner.env");
  }
  secretsFile = resolve(secretsFile);
  const secretsDir = dirname(secretsFile);
  let workerUrl = args.workerUrl ?? configText("workerUrl").replace(/\/+$/u, "");
  const env = wranglerEnv(join(secretsDir, "wrangler-config"));

  if (args.login) return (await runWrangler(["login", ...args.passthrough], env)).code;
  if (args.versions) {
    const listed = await runWrangler(["versions", "list"], env);
    if (listed.code !== 0) return listed.code;
    return (await runWrangler(["deployments", "list"], env)).code;
  }
  if (args.rollback) {
    // 只換程式碼版本；Durable Object 資料與 secret 不變（docs/runbooks/rollback.md）。
    const rollbackArgs = ["rollback", args.version as string, ...args.passthrough];
    if (args.dryRun) { console.log(`將執行：wrangler ${rollbackArgs.join(" ")}`); return 0; }
    const rolled = await runWrangler(rollbackArgs, env);
    if (rolled.code !== 0) return rolled.code;
    if (isFile(secretsFile)) {
      await sendDeployNotice(workerUrl, readEnvValues(readFileSync(secretsFile, "utf8"), ["TELEGRAM_WEBHOOK_SECRET"]).TELEGRAM_WEBHOOK_SECRET,
        args.version as string);
    } else {
      warn(`找不到憑證檔 ${secretsFile}，不立刻通知；排程 15 分鐘內會送出部署通知。`);
    }
    return 0;
  }

  // 合併設定檔與命令列參數、檢查，並產生這次部署用的 wrangler 設定（tools/deploy/config.ts）。
  console.log(`設定檔：${configPath || "（沒有，只用命令列參數）"}`);
  let plan: ReturnType<typeof deployPlan>;
  let notionDataSource: string;
  let cardsDataSource: string;
  try {
    const config = resolveConfig(fileConfig, configSets(args));
    plan = deployPlan(config, readFileSync(join(projectRoot, "wrangler.jsonc"), "utf8"));
    notionDataSource = config.notionDataSource;
    cardsDataSource = config.cardsDataSource;
    workerUrl = config.workerUrl;
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    throw new Error("部署設定有誤，請依上面的說明修改設定檔或參數。");
  }
  const generated = join(projectRoot, "wrangler.deploy.json");
  cleanup.add(generated);
  try {
    writeFileSync(generated, `${JSON.stringify(plan.wrangler, null, 2)}\n`, "utf8");
    if (!isFile(secretsFile)) throw new Error(`找不到憑證檔：${secretsFile}`);

    const values = readEnvValues(readFileSync(secretsFile, "utf8"), [...DEPLOY_SECRETS, ...OPTIONAL_SECRETS]);
    const { optionalSent, optionalMissing } = checkDeploySecrets(values);
    // 選用的 secret 沒寫或是空的：不上傳（不要上傳空字串）。
    const upload: Record<string, string> = {};
    for (const name of [...DEPLOY_SECRETS, ...optionalSent]) upload[name] = values[name];
    upload[INBOX_SECRET] = notionDataSource;
    upload[CARDS_SECRET] = cardsDataSource || "-";
    for (const name of LEGACY_SECRETS) upload[name] = notionDataSource;
    const deploySecret = values.TELEGRAM_WEBHOOK_SECRET;

    const temp = join(secretsDir, `.deploy-${randomUUID().replaceAll("-", "")}.json`);
    cleanup.add(temp);
    writeFileSync(temp, JSON.stringify(upload), { encoding: "utf8", mode: 0o600 });
    console.log(`上傳的 secret：${[...DEPLOY_SECRETS, ...optionalSent, INBOX_SECRET, CARDS_SECRET, ...LEGACY_SECRETS].join(", ")}（值不顯示）`);
    if (optionalMissing.length) console.log(`沒有設定的選用 secret：${optionalMissing.join(", ")}（對應功能會降級）`);
    for (const line of plan.lines) console.log(line);
    if (args.dryRun) console.log("只檢查，不上傳（--dry-run）");
    // 輸出照常顯示，同時留一份找「Current Version ID」，通知 Worker 時用來確認回應的是新版本（#137）。
    const deployed = await runWrangler(["deploy", "--config", generated, "--secrets-file", temp, ...(args.dryRun ? ["--dry-run"] : [])],
      env, { capture: true });
    if (deployed.code !== 0) return deployed.code;
    if (args.dryRun) return 0;
    rmSync(temp, { force: true });
    await sendDeployNotice(workerUrl, deploySecret, deployedVersionId(deployed.output));
    return 0;
  } finally {
    removeAll();
  }
}

runMain(main);
