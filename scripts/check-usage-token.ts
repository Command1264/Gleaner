// 確認 Cloudflare 用量權杖讀不讀得到官方用量（#332）。由使用者執行：權杖在 repo 外的憑證檔，Agent 不經手。
// 只讀 Cloudflare 的用量，不改任何設定；輸出不含權杖，帳號與 Durable Object 代號只留前 4 個字元。
//
// 憑證檔要先加兩行：GLEANER_USAGE_TOKEN（只有 Account Analytics 的 Read 權限）、GLEANER_USAGE_ACCOUNT_ID。
//   --day <YYYY-MM-DD>      要查的 UTC 日期。預設昨天。
//   --secrets-file <路徑>   憑證檔。預設 <專案資料夾>/secrets/gleaner.env。
import { existsSync, readFileSync, statSync } from "node:fs";
import { parseSimpleArgs, readEnvValues } from "../tools/deploy/cli.ts";
import { defaultSecretsFile, runMain } from "../tools/deploy/runtime.ts";
import { ACCOUNT_NAME, checkUsageToken, TOKEN_NAME } from "../tools/usage/check.ts";

async function main(): Promise<number> {
  const args = parseSimpleArgs(process.argv.slice(2), { "--secrets-file": "value", "--day": "value" });
  const now = Date.now();
  const day = args.values.get("--day") ?? new Date(now - 86_400_000).toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(day) || Number.isNaN(Date.parse(`${day}T00:00:00Z`))) throw new Error("--day 要是 YYYY-MM-DD。");
  const secretsFile = args.values.get("--secrets-file") ?? defaultSecretsFile();
  if (!existsSync(secretsFile) || !statSync(secretsFile).isFile()) throw new Error(`找不到憑證檔：${secretsFile}`);
  const values = readEnvValues(readFileSync(secretsFile, "utf8"), [TOKEN_NAME, ACCOUNT_NAME]);
  const missing = [TOKEN_NAME, ACCOUNT_NAME].filter((name) => !values[name]);
  if (missing.length) throw new Error(`憑證檔缺少 ${missing.join("、")}：${secretsFile}`);
  if (!/^[0-9a-f]{32}$/u.test(values[ACCOUNT_NAME])) throw new Error(`${ACCOUNT_NAME} 要是 32 個字元的帳號 ID（0-9、a-f）。`);
  if (!/^[\x21-\x7e]+$/u.test(values[TOKEN_NAME])) throw new Error(`${TOKEN_NAME} 含有空白或其他不該有的字元，請重新複製。`);
  const usable = await checkUsageToken({ token: values[TOKEN_NAME], accountId: values[ACCOUNT_NAME], day, now,
    fetcher: fetch, print: (line) => console.log(line) });
  return usable ? 0 : 1;
}

runMain(main);
