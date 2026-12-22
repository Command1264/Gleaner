// 不用部署就能改的設定（#52，2026-12-09 使用者決定）：管理畫面改的值存在 InboxDO 的 settings 表，蓋過部署設定（env）。
// 最後改的生效：每筆同時記下改的時候部署設定的值；之後重新部署、部署設定的值變了，就改用部署設定（那筆不再生效）。
// 可改的設定列在 SETTING_DEFS。自動分類 VaultDO 也讀（算卡片向量）：InboxDO 改設定時把那幾項的紀錄同步給 VaultDO，
// 兩邊用同一條規則（activeOverrides）算出生效的值。時區維持只能在部署設定改。
import { autoAuditDays } from "../config.ts";
import { findKeep } from "../core/find.ts";
import { suggestThreshold } from "../core/suggest.ts";
import { AUDIT_MODEL } from "../core/audit.ts";
import { OPENAI_PREFIX, openAiConfig, openAiModel } from "../core/openai-config.ts";
import { ANTHROPIC_PRICES, DEFAULT_CLASSIFY_MODELS, DEFAULT_ORGANIZE_MODEL, GEMMA_ENTRY, gemmaOrOpenAi, writerModel } from "../llm.ts";
import { type AppSetting, SETTING_DEFS, type SettingKey, settingDef, settingOn } from "../miniapp/types.ts";
import { budgetFromEnv, budgetResetDayFromEnv } from "./governor.ts";

import type { SqlExec } from "./host.ts";

// 部署設定（env）；只讀字串值，所以接受任何物件（InboxEnv 沒有 index signature）。
type Env = object;

const raw = (env: Env, key: string): string => {
  const v = (env as Record<string, unknown>)[key];
  return typeof v === "string" ? v : v === undefined || v === null ? "" : String(v);
};

/** VaultDO 也要知道的設定（InboxDO 改了就同步過去）。 */
export const VAULT_SETTING_KEYS: readonly SettingKey[] = ["GLEANER_CLASSIFY", "GLEANER_TERMS_MODEL", "GLEANER_CARD_STORE"];

/** 一筆管理畫面改的紀錄：值，以及改的時候部署設定的值。 */
export type SettingRows = Record<string, { value: string; env: string }>;

/** 還在生效的紀錄（部署設定的值和記下的一樣），回傳要蓋過 env 的值。 */
export function activeOverrides(rows: SettingRows, env: Env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, row] of Object.entries(rows)) {
    if (settingDef(key) && row.env === raw(env, key)) out[key] = row.value;
  }
  return out;
}

/** 模型清單的一項是不是認得的格式：anthropic:<價目表裡的 Claude 模型>、openai:<模型> 或 workers-ai:@cf/<模型>。 */
export function knownModel(entry: string): boolean {
  const at = entry.indexOf(":");
  const provider = entry.slice(0, at);
  const model = entry.slice(at + 1);
  if (at <= 0) return false;
  if (openAiModel(entry)) return true;
  if (provider === "anthropic") return Object.hasOwn(ANTHROPIC_PRICES, model);
  return provider === "workers-ai" && /^@cf\/[\w./-]+$/u.test(model);
}

/** 模型清單拆成一項一項（去掉空白與空項）。 */
export const modelEntries = (value: string): string[] => value.split(",").map((s) => s.trim()).filter(Boolean);

/** 看圖與聯想詞只有 Workers AI 的 Gemma 4 與 OpenAI 相容服務（#21）；整理與稽核只有 Claude 與 OpenAI 相容服務。 */
const GEMMA_KEYS: readonly string[] = ["GLEANER_VISION_MODEL", "GLEANER_TERMS_MODEL"];

// 版本號（5、5-10、3.3）當一段，其他文字當一段。
const NAME_PARTS = /\d+(?:[-.]\d+)*|\D+/gu;

/** 版本號由大到小；少一節的算比較舊（5 在 5-9 下面）。 */
function compareVersionsDesc(a: string, b: string): number {
  const [x, y] = [a.split(/[-.]/u).map(Number), b.split(/[-.]/u).map(Number)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const order = (y[i] ?? -1) - (x[i] ?? -1);
    if (order) return order;
  }
  return 0;
}

/** 文字照 A 到 Z、版本號由大到小，同系列的新版就在舊版上面（5-10、5-9、5-9-mini、5；2026-12-22 使用者決定）。 */
function compareNames(a: string, b: string): number {
  const partsA = a.match(NAME_PARTS) ?? [];
  const partsB = b.match(NAME_PARTS) ?? [];
  for (let i = 0; i < Math.min(partsA.length, partsB.length); i++) {
    const [x, y] = [partsA[i]!, partsB[i]!];
    const order = /^\d/u.test(x) && /^\d/u.test(y) ? compareVersionsDesc(x, y) : x.localeCompare(y, "en");
    if (order) return order;
  }
  return partsA.length - partsB.length;
}

/** 模型照名稱排序：先比「:」前面的供應者，再比後面的模型；沒有「:」的（整理與稽核的 Claude）整個當供應者比。 */
function sortModels(entries: string[]): string[] {
  const parts = (entry: string): [string, string] => {
    const at = entry.indexOf(":");
    return at < 0 ? [entry, ""] : [entry.slice(0, at), entry.slice(at + 1)];
  };
  return [...new Set(entries)].sort((a, b) => {
    const [providerA, modelA] = parts(a);
    const [providerB, modelB] = parts(b);
    return compareNames(providerA, providerB) || compareNames(modelA, modelB);
  });
}

/** 模型類設定的建議選項（畫面的下拉選單；也可以自己輸入），照名稱排序；包含填了價格的 OpenAI 相容服務模型。 */
export function settingOptions(key: SettingKey, env: Env = {}): string[] | undefined {
  const openai = Object.keys(openAiConfig(env)?.prices ?? {}).map((m) => `${OPENAI_PREFIX}${m}`);
  // 舊的 Llama 3.3 留在選單裡，想換回時不用自己打。
  const workers = "workers-ai:@cf/meta/llama-3.3-70b-instruct-fp8-fast";
  if (key === "GLEANER_ORGANIZE_MODEL" || key === "GLEANER_AUDIT_MODEL") return sortModels([...Object.keys(ANTHROPIC_PRICES), ...openai]);
  if (GEMMA_KEYS.includes(key)) return sortModels([GEMMA_ENTRY, ...openai]);
  if (key === "GLEANER_CLASSIFY_MODELS") {
    // 畫面一行放一個模型，建議也是一個一個的模型。
    return sortModels([...modelEntries(DEFAULT_CLASSIFY_MODELS), ...Object.keys(ANTHROPIC_PRICES).map((m) => `anthropic:${m}`), workers, ...openai]);
  }
  return undefined;
}

/** 設定值正規化成實際生效的值（沒設定時是預設值），畫面上顯示與比較都用它。 */
export function normalSetting(key: SettingKey, value: string): string {
  switch (key) {
    case "GLEANER_CLASSIFY_MODELS": return modelEntries(value).join(",") || DEFAULT_CLASSIFY_MODELS;
    case "GLEANER_ORGANIZE_MODEL": return writerModel(value, DEFAULT_ORGANIZE_MODEL);
    case "GLEANER_AUDIT_MODEL": return writerModel(value, AUDIT_MODEL);
    case "GLEANER_VISION_MODEL":
    case "GLEANER_TERMS_MODEL": return gemmaOrOpenAi(value);
    case "GLEANER_MONTHLY_BUDGET_USD": return String(budgetFromEnv({ GLEANER_MONTHLY_BUDGET_USD: value }));
    case "GLEANER_BUDGET_RESET_DAY": return String(budgetResetDayFromEnv({ GLEANER_BUDGET_RESET_DAY: value }));
    case "GLEANER_AUTO_AUDIT_DAYS": return String(autoAuditDays({ GLEANER_AUTO_AUDIT: "1", GLEANER_AUTO_AUDIT_DAYS: value }));
    case "GLEANER_LANES": return String(Math.min(Math.max(Math.floor(Number(value)) || 0, 0), 3));
    case "GLEANER_SUGGEST_THRESHOLD": return String(suggestThreshold(value));
    case "GLEANER_FIND_KEEP": return String(findKeep(value));
    default: return settingOn(key, value) ? "1" : "0";
  }
}

/** 檢查管理畫面送來的值：合法時回傳要存的字串，否則回 null（不猜、不截斷）。 */
export function parseSetting(key: string, value: unknown): { key: SettingKey; value: string } | null {
  const def = settingDef(key);
  if (!def || typeof value !== "string") return null;
  const text = value.trim();
  if (def.kind === "bool") return text === "1" || text === "0" ? { key: def.key, value: text } : null;
  if (def.kind === "model") {
    const known = openAiModel(text) || (GEMMA_KEYS.includes(def.key) ? text === GEMMA_ENTRY : Object.hasOwn(ANTHROPIC_PRICES, text));
    return known ? { key: def.key, value: text } : null;
  }
  if (def.kind === "models") {
    const entries = modelEntries(text);
    if (!entries.length || entries.length > 5 || new Set(entries).size !== entries.length || !entries.every(knownModel)) return null;
    return { key: def.key, value: entries.join(",") };
  }
  if (!/^\d+(\.\d{1,2})?$/u.test(text)) return null;
  const n = Number(text);
  if (def.kind === "int" && !Number.isInteger(n)) return null;
  if (n < (def.min ?? 0) || n > (def.max ?? Infinity)) return null;
  return { key: def.key, value: String(n) };
}

/** 給使用者看的值：開關是「開」「關」，數字照原樣。 */
export const settingText = (key: SettingKey, value: string): string =>
  settingDef(key)?.kind === "bool" ? (settingOn(key, value) ? "開" : "關") : value;

const options = (key: SettingKey, env: Env): { options?: string[] } => {
  const list = settingOptions(key, env);
  return list ? { options: list } : {};
};

export class Settings {
  private readonly sql: SqlExec;
  private readonly clock: () => number;

  constructor(sql: SqlExec, clock: () => number) {
    this.sql = sql;
    this.clock = clock;
  }

  /** 存著的紀錄（包含部署設定改過、已不生效的）；keys 只取其中幾項（同步給 VaultDO 用）。 */
  stored(keys?: readonly string[]): SettingRows {
    const rows = this.sql.exec<{ key: string; value: string; env: string }>("SELECT key, value, env FROM settings").toArray();
    return Object.fromEntries(rows.filter((r) => !keys || keys.includes(r.key)).map((r) => [r.key, { value: r.value, env: r.env }]));
  }

  /** 還在生效的管理畫面設定（部署設定沒變的），用來蓋過 env。 */
  overrides(env: Env): Record<string, string> {
    return activeOverrides(this.stored(), env);
  }

  /** 每項設定目前的值、部署設定的值與來源。 */
  list(env: Env): AppSetting[] {
    const active = this.overrides(env);
    return SETTING_DEFS.map(({ key }) => {
      const deployValue = normalSetting(key, raw(env, key));
      return Object.hasOwn(active, key)
        ? { key, value: normalSetting(key, active[key]), deployValue, source: "app" as const, ...options(key, env) }
        : { key, value: deployValue, deployValue, source: "deploy" as const, ...options(key, env) };
    });
  }

  /** 存管理畫面改的值（記下這時部署設定的值）。 */
  set(key: SettingKey, value: string, env: Env): void {
    this.sql.exec(`INSERT INTO settings (key, value, env, at) VALUES (?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, env = excluded.env, at = excluded.at`,
    key, value, raw(env, key), this.clock());
  }

  /** 還原成之前的紀錄（同步 VaultDO 失敗時用）；null 表示原本沒有紀錄。 */
  restore(key: SettingKey, row: { value: string; env: string } | null): void {
    if (!row) {
      this.reset(key);
      return;
    }
    this.sql.exec(`INSERT INTO settings (key, value, env, at) VALUES (?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, env = excluded.env, at = excluded.at`,
    key, row.value, row.env, this.clock());
  }

  /** 改回部署設定。 */
  reset(key: SettingKey): void {
    this.sql.exec("DELETE FROM settings WHERE key = ?", key);
  }
}
