// 部署到 Cloudflare 測試帳戶的測試 Worker（固定名稱 gleaner-test）。設定和部署按鈕的 Obsidian 版相同，付費的 key 一律停用。
//
// 用法（在專案根目錄）：
//   node scripts/deploy-test.ts --login                          第一次：登入 Cloudflare，授權頁只選測試帳戶（由使用者執行）
//   node scripts/deploy-test.ts --account <測試帳戶 ID> --dry-run   只檢查與打包，不上傳
//   node scripts/deploy-test.ts --account <測試帳戶 ID>             部署，再打開首頁：設定 webhook 並顯示檢查結果
//   node scripts/deploy-test.ts --account <測試帳戶 ID> --delete    測完刪除測試 Worker（R2 與 Notion 的內容不動）
//
// 憑證檔：<專案資料夾>/secrets/gleaner.test.env，要有 TELEGRAM_BOT_TOKEN、TELEGRAM_ALLOWED_USER_ID、NOTION_TOKEN、
// NOTION_INBOX_DATA_SOURCE_ID、NOTION_CARDS_DATA_SOURCE_ID。
//
// 安全：
// - 登入資料放在 secrets/wrangler-config-test，和正式環境分開；帳戶 ID 寫進這次的設定，登入錯帳戶會失敗，不會部署到正式帳戶。
// - 部署前讀正式的 gleaner.env 與 gleaner.config.json 比對：Bot、資料庫或帳戶和正式的相同，或無法比對時都停止。
// - 只印變數名稱，不印值；暫存的 secret 檔結束（含 Ctrl+C）一定刪除。
// - 匯出的加密金鑰由測試 Bot token 推導：重新部署後解得開之前的檔案，也不必在管理畫面輸入密碼。
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { notionId } from "../src/config.ts";
import { NOTION_VERSION } from "../src/core/notion-schema.ts";
import { deriveVaultKey } from "../src/vault-crypt.ts";
import { parseSimpleArgs, readEnvValues } from "../tools/deploy/cli.ts";
import { CARDS_SECRET, INBOX_SECRET } from "../tools/deploy/config.ts";
import { homeText, singleDataSource, TEST_SECRETS, TEST_WORKER, testSecrets, testWorkerUrl, testWrangler, type Production } from "../tools/deploy/test-env.ts";
import { mainCheckoutRoot, projectRoot, runMain, runWrangler, wranglerEnv } from "../tools/deploy/runtime.ts";

const cleanup = new Set<string>();
function removeAll(): void {
  for (const path of cleanup) rmSync(path, { force: true });
  cleanup.clear();
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => { removeAll(); process.exit(130); });
}

function readText(path: string): string {
  if (!existsSync(path)) throw new Error(`找不到檔案：${path}`);
  return readFileSync(path, "utf8");
}

function productionValues(mainRoot: string, secretsDir: string): Production {
  const env = readEnvValues(readText(join(secretsDir, "gleaner.env")), ["TELEGRAM_BOT_TOKEN", "GLEANER_USAGE_ACCOUNT_ID"]);
  const config = JSON.parse(readText(join(mainRoot, "gleaner.config.json"))) as Record<string, unknown>;
  const ids = [config.notionDataSource, config.cardsDataSource].filter((id): id is string => typeof id === "string" && id !== "");
  return { botToken: env.TELEGRAM_BOT_TOKEN ?? "", dataSources: ids, accountId: env.GLEANER_USAGE_ACCOUNT_ID ?? "" };
}

/**
 * 憑證檔可以填 data source ID 或資料庫網址（和部署按鈕一樣）。用測試 token 唯讀查出真正的 data source ID，
 * 才能和正式資料庫比對；查不到就停止。
 */
async function dataSourceId(name: string, value: string, token: string): Promise<string> {
  const id = notionId(value);
  if (!id) throw new Error(`${name} 看不出 Notion 資料庫的 ID。`);
  const get = (path: string) => fetch(`https://api.notion.com/v1/${path}`, { redirect: "manual", signal: AbortSignal.timeout(20_000),
    headers: { Authorization: `Bearer ${token}`, "Notion-Version": NOTION_VERSION } })
    .catch(() => { throw new Error("連不上 Notion，無法確認資料庫，停止。"); });
  const source = await get(`data_sources/${id}`);
  if (source.ok) return id;
  if (source.status === 401) throw new Error("Notion 不接受 NOTION_TOKEN（401）：可能過期或貼錯。");
  const database = await get(`databases/${id}`);
  const found = database.ok ? singleDataSource(await database.json()) : null;
  if (!found) throw new Error(`${name}：這個 token 找不到資料庫，或裡面不只一個 data source（HTTP ${database.status}）。`);
  return found;
}

/** 打開首頁：Worker 會檢查設定，沒有 webhook 時設成自己。新網址剛建立時可能還連不上，最多試約 1 分鐘。 */
async function showHome(url: string): Promise<boolean> {
  for (let i = 0; i < 12; i++) {
    await new Promise((r) => setTimeout(r, 5000));
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      if (res.ok) { console.log(`\n${url}\n${homeText(await res.text())}`); return true; }
    } catch { /* 還沒生效，再試 */ }
  }
  process.stderr.write(`部署完成，但約 1 分鐘內打不開首頁：${url}\n`);
  return false;
}

async function main(): Promise<number> {
  const args = parseSimpleArgs(process.argv.slice(2), { "--login": "flag", "--account": "value", "--dry-run": "flag", "--delete": "flag" });
  const mainRoot = mainCheckoutRoot();
  const secretsDir = join(dirname(mainRoot), "secrets");
  const env = wranglerEnv(join(secretsDir, "wrangler-config-test"));
  // 環境變數裡的 Cloudflare 憑證優先於登入資料，可能是正式帳戶的：不傳給 Wrangler。
  for (const name of Object.keys(env)) if (/^(?:CLOUDFLARE|CF)_/iu.test(name)) delete env[name];
  if (args.flags.has("--login")) return (await runWrangler(["login"], env)).code;

  const accountId = args.values.get("--account") ?? "";
  const values = readEnvValues(readText(join(secretsDir, "gleaner.test.env")), TEST_SECRETS);
  for (const name of [INBOX_SECRET, CARDS_SECRET]) {
    if (values[name] && values.NOTION_TOKEN) values[name] = await dataSourceId(name, values[name], values.NOTION_TOKEN);
  }
  const upload = testSecrets(values, accountId, productionValues(mainRoot, secretsDir));
  const generated = join(projectRoot, "wrangler.deploy.json");
  const temp = join(secretsDir, `.deploy-${randomUUID().replaceAll("-", "")}.json`);
  cleanup.add(generated).add(temp);
  try {
    writeFileSync(generated, `${JSON.stringify(testWrangler(readText(join(projectRoot, "wrangler.jsonc")), accountId), null, 2)}\n`, "utf8");
    console.log(`測試 Worker：${TEST_WORKER}（帳戶 ${accountId.slice(0, 4)}…）`);
    if (args.flags.has("--delete")) return (await runWrangler(["delete", "--config", generated, "--force"], env)).code;

    upload.GLEANER_VAULT_KEY = await deriveVaultKey(`gleaner-test:${upload.TELEGRAM_BOT_TOKEN}`);
    writeFileSync(temp, JSON.stringify(upload), { encoding: "utf8", mode: 0o600 });
    console.log(`上傳的 secret：${Object.keys(upload).join(", ")}（值不顯示）`);
    const dryRun = args.flags.has("--dry-run");
    const deployed = await runWrangler(["deploy", "--config", generated, "--secrets-file", temp, ...(dryRun ? ["--dry-run"] : [])],
      env, { capture: true });
    if (deployed.code !== 0 || dryRun) return deployed.code;
    const url = testWorkerUrl(deployed.output);
    if (!url) throw new Error("部署完成，但輸出裡找不到測試 Worker 的網址。");
    return await showHome(url) ? 0 : 1;
  } finally {
    removeAll();
  }
}

runMain(main);
