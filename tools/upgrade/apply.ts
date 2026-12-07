// 部署按鈕使用者的 repo 更新到新版本（#54）。由 .github/workflows/update.yml 呼叫 scripts/upgrade.ts 使用。
//
// 按鈕在使用者的 GitHub 建立的是複本，不保證和上游有共同的 commit 歷史，所以不用 git merge：
// 直接把檔案換成新版，只保留使用者的 Worker 名稱與 wrangler.jsonc 的 vars（按鈕設定頁可以改這兩項）。
// .github 不動：workflow 用的 GITHUB_TOKEN 不能推送 workflow 檔的變更。
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseJsonc } from "../deploy/config.ts";

type WranglerShape = { name?: unknown; vars?: Record<string, unknown> };

/** JSON 字串值（含跳脫字元）。 */
const STRING = String.raw`"(?:[^"\\]|\\.)*"`;

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

function replaceOnce(text: string, pattern: RegExp, value: string, what: string): string {
  const matches = text.match(new RegExp(pattern.source, `${pattern.flags}g`)) ?? [];
  if (matches.length !== 1) throw new Error(`新版 wrangler.jsonc 找不到唯一的「${what}」（找到 ${matches.length} 個），沒有更新。`);
  return text.replace(pattern, (_all, prefix: string) => `${prefix}${JSON.stringify(value)}`);
}

/**
 * 以新版 wrangler.jsonc 的原文為準（註解、綁定、遷移都照新版），換回使用者的 Worker 名稱與 vars 的值。
 * 新版新增的設定用預設值；使用者有、新版沒有的設定也保留。合併後重新解析核對，不一致就丟出錯誤。
 */
export function mergeWrangler(current: string, next: string): string {
  const cur = parseJsonc(current) as WranglerShape;
  const nxt = parseJsonc(next) as WranglerShape;
  const curVars = cur.vars ?? {};
  const nxtVars = nxt.vars ?? {};
  for (const [key, value] of Object.entries(curVars)) {
    if (typeof value !== "string") throw new Error(`wrangler.jsonc 的設定 ${key} 不是字串，沒有更新。請手動處理這一項。`);
  }

  let text = next;
  const name = typeof cur.name === "string" ? cur.name : nxt.name;
  if (typeof name === "string" && name !== nxt.name) {
    // 最上層的 name 在檔案開頭、獨占一行；綁定裡的 name 不在行首。合併後會再核對。
    text = replaceOnce(text, new RegExp(`^(\\s*"name"\\s*:\\s*)${STRING}`, "mu"), name, "name");
  }
  for (const [key, value] of Object.entries(curVars)) {
    if (key in nxtVars && nxtVars[key] !== value) {
      text = replaceOnce(text, new RegExp(`("${escapeRegExp(key)}"\\s*:\\s*)${STRING}`, "u"), value as string, key);
    }
  }
  const extra = Object.entries(curVars).filter(([key]) => !(key in nxtVars));
  if (extra.length > 0) {
    const lines = extra.map(([key, value]) => `${JSON.stringify(key)}: ${JSON.stringify(value)}`).join(",\n    ");
    const comma = Object.keys(nxtVars).length > 0 ? "," : "";
    const opening = /"vars"\s*:\s*\{/gu;
    if ((text.match(opening) ?? []).length !== 1) throw new Error("新版 wrangler.jsonc 找不到唯一的 vars，沒有更新。");
    text = text.replace(opening, (open) => `${open}\n    ${lines}${comma}`);
  }

  const merged = parseJsonc(text) as WranglerShape;
  const expected = { ...nxtVars, ...curVars };
  if (merged.name !== name || !isDeepStrictEqual(merged.vars ?? {}, expected)) {
    throw new Error("合併後的 wrangler.jsonc 和預期不同，沒有更新。");
  }
  return text;
}

/** .github 留給使用者：GITHUB_TOKEN 不能推送 workflow 檔。 */
const keptByUser = (path: string): boolean => path === ".github" || path.startsWith(".github/") || path === ".git" || path.startsWith(".git/");

function listFiles(root: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)).replaceAll("\\", "/"));
}

/**
 * 把 to（使用者的 repo）的檔案換成 from（新版）的內容。
 * tracked 是使用者 repo 目前在 git 裡的檔案（git ls-files）：新版沒有的就刪掉；不在 git 裡的檔案不動。
 * 動手前先算好合併後的 wrangler.jsonc，有問題就在改任何檔案前停下來。
 */
export function syncFiles(options: { from: string; to: string; tracked: string[] }): { removed: string[]; copied: number } {
  const { from, to, tracked } = options;
  const nextWrangler = join(from, "wrangler.jsonc");
  if (!existsSync(nextWrangler)) throw new Error(`新版裡沒有 wrangler.jsonc（${from}），沒有更新。`);
  const currentWrangler = join(to, "wrangler.jsonc");
  const nextText = readFileSync(nextWrangler, "utf8");
  const merged = existsSync(currentWrangler) ? mergeWrangler(readFileSync(currentWrangler, "utf8"), nextText) : nextText;

  const incoming = listFiles(from).filter((path) => !keptByUser(path));
  const incomingSet = new Set(incoming);
  const removed = tracked.filter((path) => !keptByUser(path) && !incomingSet.has(path)).sort();
  for (const path of removed) rmSync(join(to, path), { force: true });
  for (const path of incoming) {
    if (path === "wrangler.jsonc") continue;
    mkdirSync(dirname(join(to, path)), { recursive: true });
    copyFileSync(join(from, path), join(to, path));
  }
  writeFileSync(currentWrangler, merged);
  return { removed, copied: incoming.length };
}
