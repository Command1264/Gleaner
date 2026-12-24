#!/usr/bin/env node
// 讀卡片前確認 Obsidian 的檔案是最新的，需要時觸發 Remotely Save 同步。只讀 vault，不寫任何檔案。
//
//   node tools/vault/cli.ts fresh
//
// 成功時印一行 JSON（卡片資料夾、張數、上次成功同步的時間）；失敗時在 stderr 印原因並以非 0 結束。
// 需要 Obsidian 開著，並在「設定 → 一般」開啟指令列工具（obsidian）。
// 只能確認本機和 R2 一致；Worker 每 15 分鐘才把 Notion 的變更匯出到 R2，更新的變更會晚一點。
import { execFile } from "node:child_process";
import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { STATUS_CODE, ensureFresh, findVault, obsidianConfigPath, parseStatus } from "./vault.ts";

const run = promisify(execFile);

/** Obsidian 沒開時，指令列工具會自己把它打開；先檢查，改成提醒使用者。 */
async function obsidianRunning(): Promise<boolean> {
  if (process.platform === "win32") return /obsidian\.exe/iu.test((await run("tasklist", ["/FI", "IMAGENAME eq Obsidian.exe", "/NH"])).stdout);
  return run("pgrep", ["-xi", "obsidian"]).then(() => true, () => false);
}

async function fresh(): Promise<void> {
  const vault = findVault(obsidianConfigPath(process.env, process.platform));
  if (!vault) throw new Error("這台電腦找不到放 Gleaner 卡片的 Obsidian vault。");
  if (!vault.open || !(await obsidianRunning())) throw new Error(`Obsidian 沒有開著「${vault.name}」，沒辦法同步。請使用者打開它再試一次。`);
  const obsidian = async (...args: string[]): Promise<string> =>
    (await run("obsidian", [`vault=${vault.name}`, ...args], { timeout: 30_000 })).stdout;
  const result = await ensureFresh({
    status: async () => {
      const status = parseStatus(await obsidian("eval", `code=${STATUS_CODE}`));
      if (resolve(status.path) !== resolve(vault.path)) throw new Error(`Obsidian 回應的是另一個同名的 vault：${status.path}`);
      return status;
    },
    start: async () => { await obsidian("command", "id=remotely-save:start-sync"); },
    now: Date.now,
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
  });
  const cards = readdirSync(vault.cardsDir).filter((name) => name.endsWith(".md")).length;
  console.log(JSON.stringify({ cardsDir: vault.cardsDir, cards, lastSync: new Date(result.success).toLocaleString("sv"), syncedNow: result.synced }));
}

try {
  if (process.argv[2] !== "fresh") throw new Error("用法：node tools/vault/cli.ts fresh");
  await fresh();
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exitCode = 1;
}
