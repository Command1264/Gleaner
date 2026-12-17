// 部署按鈕的各版本（#194）：由 main 的 wrangler.jsonc、.env.example、package.json 產生。
// 按鈕頁只問這三個檔案列出的欄位，所以每個版本只差這三個檔案；程式碼都一樣。
// 發版時用它產生各版本的分支（PR 4），升級時用同一份規則保留複本的版本（tools/upgrade/apply.ts）。
//
// 只改需要的地方：wrangler.jsonc 保留註解，用文字取代後再解析核對；package.json 只加 gleaner.variant。
import { isDeepStrictEqual } from "node:util";
import { parseJsonc } from "../deploy/config.ts";

export const VARIANTS = ["basic", "full", "obsidian"] as const;
export type Variant = (typeof VARIANTS)[number];

export interface VariantFiles { wrangler: string; envExample: string; packageJson: string }

/** 完整版多問的選用 key：按鈕頁不能留空，填 "-" 就是不用（src/config.ts 的 cleanEnv）。 */
const OPTIONAL_KEYS = ["ANTHROPIC_API_KEY", "YOUTUBE_API_KEY", "EXA_API_KEY", "GEMINI_API_KEY"];
/** 卡片資料庫是 secret（#223）：加在收件匣 NOTION_INBOX_DATA_SOURCE_ID 後面，按鈕頁上兩個 ID 相鄰。 */
const CARDS = "NOTION_CARDS_DATA_SOURCE_ID";
/** 1.4.0 開發中的複本把卡片資料庫存成這個 var：有它就不要求 CARDS secret（tools/upgrade/apply.ts），基本版拿掉它。 */
const LEGACY_CARDS = "GLEANER_CARDS_DATA_SOURCE_ID";
const VAULT_BASE = "GLEANER_VAULT_BASE";
/** Obsidian 版綁定的 R2 bucket：按鈕頁會建立這個名稱的 bucket（可以改名）；升級時保留使用者的名稱（tools/upgrade/apply.ts）。 */
export const VAULT_BUCKET = { binding: "VAULT_BUCKET", bucket_name: "gleaner-vault" } as const;

interface Rule {
  /** 沒有這個設定時才加上的預設值，已經有的值不動（例如使用者填的卡片資料庫）。加在 vars 的最前面：按鈕頁依 vars 的順序列出欄位。 */
  defaults: Record<string, string>;
  /** 一定設成這個值的功能開關。 */
  set: Record<string, string>;
  remove: string[];
  secrets: string[];
  /** 綁定 R2（VAULT_BUCKET）：卡片加密匯出到 Obsidian。 */
  r2: boolean;
}

const RULES: Record<Variant, Rule> = {
  // 收件＋自動分類（沒有 Claude key 時只用免費的 Workers AI）。
  basic: { defaults: {}, set: { GLEANER_CLASSIFY: "1" },
    remove: ["GLEANER_AUTO_ORGANIZE", "GLEANER_AUTO_AUDIT", "GLEANER_AUTO_AUDIT_DAYS", LEGACY_CARDS, VAULT_BASE], secrets: [], r2: false },
  // 加上自動整理成卡片；卡片資料庫要填。自動稽核要 Obsidian 同步，這一版沒有。
  full: { defaults: {}, set: { GLEANER_CLASSIFY: "1", GLEANER_AUTO_ORGANIZE: "1" },
    remove: ["GLEANER_AUTO_AUDIT", "GLEANER_AUTO_AUDIT_DAYS", VAULT_BASE], secrets: [CARDS, ...OPTIONAL_KEYS], r2: false },
  // 完整版加上 Obsidian 同步：綁定 R2、問 vault 資料夾；加密密碼部署後在管理畫面輸入（#194 Q2，2026-12-16）。
  // 自動稽核會花 Claude 費用，欄位留給使用者自己開（預設關）。
  obsidian: { defaults: { [VAULT_BASE]: "Gleaner", GLEANER_AUTO_AUDIT: "0", GLEANER_AUTO_AUDIT_DAYS: "7" },
    set: { GLEANER_CLASSIFY: "1", GLEANER_AUTO_ORGANIZE: "1" }, remove: [], secrets: [CARDS, ...OPTIONAL_KEYS], r2: true },
};

const STRING = String.raw`"(?:[^"\\]|\\.)*"`;
const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

type Bucket = { binding?: string; bucket_name?: string };
type WranglerShape = { vars?: Record<string, string>; secrets?: { required?: string[] }; r2_buckets?: Bucket[] };

/** 加上或拿掉 VAULT_BUCKET 綁定。已經有的綁定不動（bucket 名稱可能是使用者改過的）。 */
function editBuckets(text: string, before: WranglerShape, r2: boolean, eol: string): string {
  const buckets = before.r2_buckets ?? [];
  const bound = buckets.some((b) => b.binding === VAULT_BUCKET.binding);
  if (r2 === bound) return text;
  const line = /^[ \t]*"r2_buckets"\s*:\s*\[[^\r\n]*\]\s*,?[ \t]*\r?\n/mu;
  if (r2) {
    if (buckets.length) throw new Error("wrangler.jsonc 已經有其他 R2 綁定，沒有自動加上 VAULT_BUCKET。");
    const anchor = /^([ \t]*)"kv_namespaces"\s*:[^\r\n]*\r?\n/mu;
    onlyOnce(text, anchor, "kv_namespaces");
    return text.replace(anchor, (all, indent: string) => `${all}${indent}"r2_buckets": [{ "binding": "${VAULT_BUCKET.binding}", "bucket_name": "${VAULT_BUCKET.bucket_name}" }],${eol}`);
  }
  if (buckets.length !== 1) throw new Error("wrangler.jsonc 的 R2 綁定不只 VAULT_BUCKET，沒有自動拿掉。");
  onlyOnce(text, line, "r2_buckets");
  return text.replace(line, "");
}

function onlyOnce(text: string, pattern: RegExp, what: string): void {
  const count = (text.match(new RegExp(pattern.source, `${pattern.flags.replace("g", "")}g`)) ?? []).length;
  if (count !== 1) throw new Error(`wrangler.jsonc 找不到唯一的「${what}」（找到 ${count} 個）。`);
}

function editWrangler(text: string, rule: Rule): string {
  const before = parseJsonc(text) as WranglerShape;
  const vars = before.vars ?? {};
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  let out = text;
  for (const name of rule.remove.filter((n) => n in vars)) {
    const line = new RegExp(`^[ \\t]*"${escape(name)}"\\s*:\\s*${STRING}\\s*,?[ \\t]*\\r?\\n`, "mu");
    onlyOnce(out, line, name);
    out = out.replace(line, "");
  }
  const added: string[] = [];
  for (const [name, value] of Object.entries(rule.defaults)) {
    if (!(name in vars)) added.push(`${JSON.stringify(name)}: ${JSON.stringify(value)}`);
  }
  for (const [name, value] of Object.entries(rule.set)) {
    if (name in vars) {
      const pattern = new RegExp(`("${escape(name)}"\\s*:\\s*)${STRING}`, "u");
      onlyOnce(out, pattern, name);
      out = out.replace(pattern, (_all, prefix: string) => `${prefix}${JSON.stringify(value)}`);
    } else {
      added.push(`${JSON.stringify(name)}: ${JSON.stringify(value)}`);
    }
  }
  if (added.length) {
    const opening = /"vars"\s*:\s*\{/u;
    onlyOnce(out, opening, "vars");
    out = out.replace(opening, (open) => `${open}${eol}    ${added.join(`,${eol}    `)},`);
  }
  const required = before.secrets?.required ?? [];
  const keptVars = Object.keys(vars).filter((name) => !rule.remove.includes(name));
  const missing = rule.secrets.filter((name) => !required.includes(name) && !(name === CARDS && keptVars.includes(LEGACY_CARDS)));
  if (missing.length) {
    const last = required.at(-1);
    if (!last) throw new Error("wrangler.jsonc 沒有 secrets.required。");
    const pattern = new RegExp(`("required"\\s*:\\s*\\[[^\\]]*?"${escape(last)}")`, "u");
    onlyOnce(out, pattern, `secrets.required 的 ${last}`);
    out = out.replace(pattern, (all) => `${all},${eol}      ${missing.map((n) => JSON.stringify(n)).join(`,${eol}      `)}`);
  }
  out = editBuckets(out, before, rule.r2, eol);

  // 核對：只動了規則裡的設定與 secret。
  const after = parseJsonc(out) as WranglerShape;
  const expectedVars: Record<string, string> = {};
  for (const [name, value] of Object.entries({ ...rule.defaults, ...rule.set })) if (!(name in vars)) expectedVars[name] = value;
  for (const [name, value] of Object.entries(vars)) if (!rule.remove.includes(name)) expectedVars[name] = name in rule.set ? rule.set[name] : value;
  const expectedRequired = [...required, ...missing];
  const bound = (after.r2_buckets ?? []).some((b) => b.binding === VAULT_BUCKET.binding);
  if (!isDeepStrictEqual(after.vars, expectedVars) || !isDeepStrictEqual(after.secrets?.required ?? [], expectedRequired) || bound !== rule.r2) {
    throw new Error("產生的 wrangler.jsonc 和預期不同。");
  }
  return out;
}

function editEnvExample(text: string, rule: Rule): string {
  const present = new Set(text.split(/\r?\n/u).map((line) => /^([A-Z][A-Z0-9_]*)=/u.exec(line)?.[1]).filter(Boolean));
  const missing = rule.secrets.filter((name) => !present.has(name));
  if (!missing.length) return text;
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const body = text.endsWith(eol) ? text : text + eol;
  return `${body}${eol}# 完整版的卡片資料庫與選用的 key（#194、#223）：key 用不到就填 -${eol}${missing.map((n) => `${n}=`).join(eol)}${eol}`;
}

function editPackageJson(text: string, variant: Variant): string {
  const pkg = JSON.parse(text) as Record<string, unknown>;
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const next = { ...pkg, gleaner: { ...(pkg.gleaner as Record<string, unknown> | undefined), variant } };
  return JSON.stringify(next, null, 2).replace(/\n/gu, eol) + (text.endsWith("\n") ? eol : "");
}

function ruleOf(variant: Variant): Rule {
  const rule = RULES[variant];
  if (!rule) throw new Error(`沒有「${variant}」這個版本。可以用：${VARIANTS.join("、")}。`);
  return rule;
}

/** 換版本（tools/upgrade/apply.ts）時改複本的 wrangler.jsonc：功能開關換成新版本的，使用者填的設定保留。 */
export function variantWrangler(text: string, variant: Variant): string {
  return editWrangler(text, ruleOf(variant));
}

/** 由 main 的三個檔案產生某個版本的檔案。已經是這個版本的檔案再產生一次不會改變。 */
export function variantFiles(files: VariantFiles, variant: Variant): VariantFiles {
  const rule = ruleOf(variant);
  return {
    wrangler: editWrangler(files.wrangler, rule),
    envExample: editEnvExample(files.envExample, rule),
    packageJson: editPackageJson(files.packageJson, variant),
  };
}

export function isVariant(value: unknown): value is Variant {
  return typeof value === "string" && (VARIANTS as readonly string[]).includes(value);
}

/** 複本是哪個版本（package.json 的 gleaner.variant）。沒有記號的舊複本當成基本版（#194 Q7）。 */
export function readVariant(packageJsonText: string): Variant {
  const value = (JSON.parse(packageJsonText) as { gleaner?: { variant?: unknown } }).gleaner?.variant;
  if (value === undefined) return "basic";
  if (!isVariant(value)) throw new Error(`package.json 的 gleaner.variant 是「${String(value)}」，看不懂。可以用：${VARIANTS.join("、")}。`);
  return value;
}
