// 設定卡片匯出的加密金鑰 GLEANER_VAULT_KEY（ADR 0004）。只由使用者在自己的電腦上執行。Windows、macOS、Linux 都能執行（#2）。
//
// - 在終端機詢問 Remotely Save 的加密密碼兩次（輸入時不顯示），在這台電腦上推導 RClone Crypt 金鑰
//   （與 Remotely Save 相同：檔名 base64、預設 salt），再用 `wrangler secret put` 從標準輸入直接設成 Worker secret。
// - 密碼與金鑰都不顯示、不寫進任何檔案，也不經過 Agent。
// - 密碼要和電腦、手機上 Remotely Save 設定的加密密碼完全相同。忘記密碼就解不開 R2 上的檔案；
//   換密碼要先清空 R2 上的檔案，再重新設定兩台裝置並重新匯出。
// - `wrangler secret put` 會讓已部署的 Worker 立刻換上新的 secret（產生一個新版本）。
// - Wrangler 的登入資料用部署腳本 --login 登入過的 <專案資料夾>/secrets/wrangler-config。
//
// 用法：node scripts/vault-key.ts（要在終端機執行，不能用管線傳密碼）
import { dirname, join } from "node:path";
import { deriveVaultKey } from "../src/vault-crypt.ts";
import { hiddenInputStep, parseSimpleArgs } from "../tools/deploy/cli.ts";
import { defaultSecretsFile, runMain, runWrangler, wranglerEnv } from "../tools/deploy/runtime.ts";

/** 在終端機讀一行，輸入的字元不顯示。Ctrl+C 取消。 */
function readHidden(prompt: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) return Promise.reject(new Error("要在終端機執行（密碼不能用管線或檔案傳入）。"));
  process.stdout.write(`${prompt}: `);
  return new Promise((resolve, reject) => {
    let typed = "";
    stdin.setRawMode(true);
    stdin.setEncoding("utf8");
    const onData = (chunk: string) => {
      const step = hiddenInputStep(typed, chunk);
      typed = step.typed;
      if (!step.done) return;
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write("\n");
      if (step.cancelled) reject(new Error("已取消，沒有設定。"));
      else resolve(typed);
    };
    stdin.on("data", onData);
    stdin.resume();
  });
}

async function main(): Promise<number> {
  parseSimpleArgs(process.argv.slice(2), {});
  const secretsDir = dirname(defaultSecretsFile());
  const password = await readHidden("Remotely Save 的加密密碼");
  if (!password) throw new Error("密碼是空的，沒有設定。");
  if (password !== await readHidden("再輸入一次確認")) throw new Error("兩次輸入的密碼不同，沒有設定。");

  let key: string;
  try {
    key = await deriveVaultKey(password);
  } catch {
    throw new Error("推導金鑰失敗。");
  }
  // 金鑰從標準輸入交給 wrangler（不放在命令列參數，其他程式看不到）；wrangler 會去掉最後的空白。
  const result = await runWrangler(["secret", "put", "GLEANER_VAULT_KEY"], wranglerEnv(join(secretsDir, "wrangler-config")), { input: key });
  if (result.code !== 0) throw new Error("wrangler secret put 失敗。");
  console.log("已設定 GLEANER_VAULT_KEY（值不顯示）。");
  return 0;
}

runMain(main);
