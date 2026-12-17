// 部署按鈕使用者的 repo 更新到新版本（#54）。由 .github/workflows/update.yml 呼叫 scripts/upgrade.ts 使用。
//
// 按鈕在使用者的 GitHub 建立的是複本，不保證和上游有共同的 commit 歷史，所以不用 git merge：
// 直接把檔案換成新版，只保留使用者的 Worker 名稱、wrangler.jsonc 的 vars 與 Obsidian 版的 R2 bucket 名稱（按鈕設定頁可以改這幾項）。
// .github 不動：workflow 用的 GITHUB_TOKEN 不能推送 workflow 檔的變更。
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseJsonc } from "../deploy/config.ts";
import { type Variant, variantFiles, variantWrangler } from "../variants/variants.ts";

type Bucket = { binding?: unknown; bucket_name?: unknown };
type WranglerShape = { name?: unknown; vars?: Record<string, unknown>; r2_buckets?: Bucket[]; secrets?: { required?: unknown[] } };

/**
 * 收件匣 secret 的新舊名稱（#223，1.4.0 改名）。1.4.0 以前的複本在 Cloudflare 上只有舊名稱的 secret，
 * 新版的 secrets.required 若列新名稱，Cloudflare 重新部署會因缺少 secret 失敗，所以升級時沿用舊名稱（Worker 兩個都認得）。
 */
const INBOX_SECRET = "NOTION_INBOX_DATA_SOURCE_ID";
const LEGACY_INBOX_SECRET = "NOTION_DATA_SOURCE_ID";
/**
 * 卡片資料庫以前是 var（GLEANER_CARDS_DATA_SOURCE_ID，值在複本的 wrangler.jsonc），新版是 secret。
 * 複本有這個 var 時保留它、不要求新的 secret（Cloudflare 上沒有，重新部署會失敗）；Worker 新名稱沒有值時讀舊名稱。
 */
const CARDS_SECRET = "NOTION_CARDS_DATA_SOURCE_ID";
const LEGACY_CARDS_VAR = "GLEANER_CARDS_DATA_SOURCE_ID";
const requiredOf = (w: WranglerShape): unknown[] => w.secrets?.required ?? [];

/** VAULT_BUCKET 綁定的 bucket 名稱（Obsidian 版，#194）。 */
const vaultBucket = (w: WranglerShape): unknown => w.r2_buckets?.find((b) => b.binding === "VAULT_BUCKET")?.bucket_name;

/** JSON 字串值（含跳脫字元）。 */
const STRING = String.raw`"(?:[^"\\]|\\.)*"`;

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

function replaceOnce(text: string, pattern: RegExp, value: string, what: string): string {
  const matches = text.match(new RegExp(pattern.source, `${pattern.flags}g`)) ?? [];
  if (matches.length !== 1) throw new Error(`新版 wrangler.jsonc 找不到唯一的「${what}」（找到 ${matches.length} 個），沒有更新。`);
  return text.replace(pattern, (_all, prefix: string) => `${prefix}${JSON.stringify(value)}`);
}

/**
 * 以新版 wrangler.jsonc 的原文為準（註解、綁定、遷移都照新版），換回使用者的 Worker 名稱、vars 的值與 VAULT_BUCKET 的 bucket 名稱。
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
  // Obsidian 版的 bucket 名稱按鈕頁可以改：保留使用者的，否則升級後 Worker 會改綁到另一個空的 bucket。
  const curBucket = vaultBucket(cur);
  const nxtBucket = vaultBucket(nxt);
  const bucket = typeof curBucket === "string" && typeof nxtBucket === "string" ? curBucket : nxtBucket;
  if (bucket !== nxtBucket) {
    text = replaceOnce(text, new RegExp(`("bucket_name"\\s*:\\s*)${escapeRegExp(JSON.stringify(nxtBucket))}`, "u"), bucket as string, "bucket_name");
  }
  const legacy = requiredOf(cur).includes(LEGACY_INBOX_SECRET) && !requiredOf(cur).includes(INBOX_SECRET)
    && requiredOf(nxt).includes(INBOX_SECRET);
  if (legacy) {
    text = replaceOnce(text, new RegExp(`("required"\\s*:\\s*\\[[^\\]]*?)"${INBOX_SECRET}"`, "u"), LEGACY_INBOX_SECRET, "secrets.required 的收件匣");
  }
  const legacyCards = LEGACY_CARDS_VAR in curVars && requiredOf(nxt).includes(CARDS_SECRET) && !requiredOf(cur).includes(CARDS_SECRET);
  if (legacyCards) {
    const line = new RegExp(`(,)?\\s*"${CARDS_SECRET}"(\\s*,)?`, "u");
    text = text.replace(line, (_all, before?: string, after?: string) => (before && after ? "," : ""));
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
  const required = requiredOf(nxt).map((n) => (legacy && n === INBOX_SECRET ? LEGACY_INBOX_SECRET : n))
    .filter((n) => !(legacyCards && n === CARDS_SECRET));
  if (merged.name !== name || !isDeepStrictEqual(merged.vars ?? {}, expected) || vaultBucket(merged) !== bucket
    || !isDeepStrictEqual(requiredOf(merged), required)) {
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

/** 部署按鈕的版本（#194）各自不同的檔案：由新版的這三個檔案產生，不直接複製。 */
const VARIANT_PATHS = { wrangler: "wrangler.jsonc", envExample: ".env.example", packageJson: "package.json" } as const;

/**
 * 把 to（使用者的 repo）的檔案換成 from（新版）的內容。
 * tracked 是使用者 repo 目前在 git 裡的檔案（git ls-files）：新版沒有的就刪掉；不在 git 裡的檔案不動。
 * variant：複本的版本（#194），版本不同的三個檔案先由新版轉成這個版本。switchFrom：換版本時原本的版本，
 * 這時功能開關改成新版本的（使用者填的卡片資料庫保留）；沒換版本時使用者的設定值一律保留。
 * 動手前先算好合併後的檔案，有問題就在改任何檔案前停下來。
 */
export function syncFiles(options: { from: string; to: string; tracked: string[]; variant?: Variant; switchFrom?: Variant }):
  { removed: string[]; copied: number } {
  const { from, to, tracked, variant, switchFrom } = options;
  const nextWrangler = join(from, "wrangler.jsonc");
  if (!existsSync(nextWrangler)) throw new Error(`新版裡沒有 wrangler.jsonc（${from}），沒有更新。`);
  const currentWrangler = join(to, "wrangler.jsonc");
  const generated: Map<string, string> = new Map();
  if (variant) {
    const read = (path: string): string => {
      if (!existsSync(join(from, path))) throw new Error(`新版裡沒有 ${path}（${from}），沒有更新。`);
      return readFileSync(join(from, path), "utf8");
    };
    const files = variantFiles({ wrangler: read(VARIANT_PATHS.wrangler), envExample: read(VARIANT_PATHS.envExample),
      packageJson: read(VARIANT_PATHS.packageJson) }, variant);
    generated.set(VARIANT_PATHS.envExample, files.envExample);
    generated.set(VARIANT_PATHS.packageJson, files.packageJson);
    generated.set(VARIANT_PATHS.wrangler, files.wrangler);
  }
  const nextText = generated.get(VARIANT_PATHS.wrangler) ?? readFileSync(nextWrangler, "utf8");
  let merged = existsSync(currentWrangler) ? mergeWrangler(readFileSync(currentWrangler, "utf8"), nextText) : nextText;
  if (variant && switchFrom && switchFrom !== variant) merged = variantWrangler(merged, variant);

  const incoming = listFiles(from).filter((path) => !keptByUser(path));
  const incomingSet = new Set(incoming);
  const removed = tracked.filter((path) => !keptByUser(path) && !incomingSet.has(path)).sort();
  for (const path of removed) rmSync(join(to, path), { force: true });
  for (const path of incoming) {
    if (path === "wrangler.jsonc") continue;
    mkdirSync(dirname(join(to, path)), { recursive: true });
    const text = generated.get(path);
    if (text === undefined) copyFileSync(join(from, path), join(to, path));
    else writeFileSync(join(to, path), text);
  }
  writeFileSync(currentWrangler, merged);
  return { removed, copied: incoming.length };
}
