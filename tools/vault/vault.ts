// 讀卡片只走本機的 Obsidian 檔案（2026-12-23 使用者決定）：不花 Notion 的查詢額度與 Cloudflare 的讀取量。
// 這裡放判斷用的純函式；執行外部程式的部分在 cli.ts（確認同步）與 guard.ts（專案 hook）。
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

/** 超過這個時間沒有成功同步，就先觸發一次。Remotely Save 可以設定定時同步，剛同步過就不重複。 */
export const FRESH_MS = 5 * 60_000;
export const FRESH_COMMAND = "node tools/vault/cli.ts fresh";

export interface Vault { name: string; path: string; cardsDir: string; open: boolean }

/** Obsidian 自己的 vault 清單放在哪裡（各作業系統不同）。 */
export function obsidianConfigPath(env: Record<string, string | undefined>, platform: string): string {
  if (platform === "win32") return join(env.APPDATA ?? "", "obsidian", "obsidian.json");
  if (platform === "darwin") return join(env.HOME ?? "", "Library", "Application Support", "obsidian", "obsidian.json");
  return join(env.XDG_CONFIG_HOME ?? join(env.HOME ?? "", ".config"), "obsidian", "obsidian.json");
}

/** 找出放 Gleaner 卡片的 vault（裡面有「Gleaner/卡片」資料夾）；這台電腦沒有就回 null。 */
export function findVault(configPath: string): Vault | null {
  if (!existsSync(configPath)) return null;
  const { vaults = {} } = JSON.parse(readFileSync(configPath, "utf8")) as { vaults?: Record<string, { path: string; open?: boolean }> };
  const found = Object.values(vaults)
    .map(({ path, open }) => ({ name: basename(path.replaceAll("\\", "/")), path, cardsDir: join(path, "Gleaner", "卡片"), open: open === true }))
    .filter((vault) => existsSync(vault.cardsDir));
  return found.find((vault) => vault.open) ?? found[0] ?? null;
}

/** Remotely Save 目前的狀態；時間是毫秒，沒有紀錄是 0。 */
export interface SyncStatus { path: string; syncing: boolean; success: number; failed: number }

/** 在 Obsidian 裡執行的程式：固定內容，只回傳同步時間，不碰外掛的設定（裡面有憑證）。 */
export const STATUS_CODE = "(async()=>{const p=app.plugins.plugins['remotely-save'];if(!p)return JSON.stringify({missing:true});"
  + "const t=p.db.simpleKVForMiscTbl,g=async(n)=>(await t.getItem(p.vaultRandomID+'-last'+n+'SyncMillis'))||0;"
  + "return JSON.stringify({path:app.vault.adapter.getBasePath(),syncing:!!p.isSyncing,success:await g('Success'),failed:await g('Failed')})})()";

/** 讀 `obsidian eval` 的輸出（「=> {…}」）。 */
export function parseStatus(output: string): SyncStatus {
  const line = output.split(/\r?\n/u).find((text) => text.startsWith("=> {"));
  if (!line) throw new Error(`Obsidian 沒有回傳同步狀態：${output.trim().slice(0, 200) || "沒有輸出"}`);
  const status = JSON.parse(line.slice(3)) as SyncStatus & { missing?: boolean };
  if (status.missing) throw new Error("這個 vault 沒有啟用 Remotely Save。");
  if (typeof status.success !== "number" || typeof status.failed !== "number") throw new Error("Remotely Save 的狀態格式和預期不同，可能是外掛更新了。");
  return status;
}

export interface SyncDeps { status: () => Promise<SyncStatus>; start: () => Promise<void>; now: () => number; sleep: (ms: number) => Promise<void> }

/**
 * 確認同步是最新的，需要時觸發一次並等它成功。只有「成功時間晚於開始等待的時間」才算完成：
 * 同步失敗時也會停止，不能只看有沒有在同步。
 */
export async function ensureFresh(deps: SyncDeps, timeoutMs = 120_000): Promise<{ success: number; synced: boolean }> {
  const before = await deps.status();
  const started = deps.now();
  if (started - before.success <= FRESH_MS) return { success: before.success, synced: false };
  if (!before.syncing) await deps.start();
  while (deps.now() - started < timeoutMs) {
    await deps.sleep(2_000);
    const status = await deps.status();
    if (status.success >= started) return { success: status.success, synced: true };
    if (status.failed >= started) throw new Error("Remotely Save 同步失敗，請在 Obsidian 看錯誤訊息。");
  }
  throw new Error(`等了 ${timeoutMs / 1000} 秒，Remotely Save 還沒同步完成。`);
}

export interface ToolCall { tool_name?: string; tool_input?: unknown }
const compactId = (text: string): string => text.replaceAll("-", "").toLowerCase();

/**
 * 專案 hook 的判斷：會讀卡片、本機檔案就能代替的呼叫回傳擋下的理由，其他回 null。
 * - Gleaner 連接器的 list_cards、get_card、find_cards：讀 Cloudflare。名稱含 test 的測試伺服器放行。
 * - 查 Notion 卡片資料庫：放行有「來源Key」的查詢，整理流程要用它核對剛寫入的卡片。
 */
export function blockReason(call: ToolCall, cardsDataSource: string | null): string | null {
  const [, server = "", tool = ""] = /^mcp__(.+)__([^_].*)$/u.exec(call.tool_name ?? "") ?? [];
  const input = JSON.stringify(call.tool_input ?? {});
  const gleaner = ["list_cards", "get_card", "find_cards"].includes(tool) && !/test/iu.test(server);
  const notion = tool === "notion-query-data-sources" && !!cardsDataSource
    && compactId(input).includes(compactId(cardsDataSource)) && !input.includes("來源Key");
  if (!gleaner && !notion) return null;
  return `讀卡片請用本機的 Obsidian 檔案，不查 ${gleaner ? "Cloudflare（Gleaner 連接器）" : "Notion"}，以免消耗額度。`
    + `先在 repository 根目錄執行 \`${FRESH_COMMAND}\`：它會確認同步是最新的（需要時觸發 Remotely Save），並印出卡片資料夾，再用 Grep、Read 讀。`
    + "指令失敗時把原因告訴使用者，不要改用其他方式查 Notion 或 Cloudflare。";
}
