// 不用部署就能改的設定（#52，2026-12-09 使用者決定）：管理畫面改的值存在 InboxDO 的 settings 表，蓋過部署設定（env）。
// 最後改的生效：每筆同時記下改的時候部署設定的值；之後重新部署、部署設定的值變了，就改用部署設定（那筆不再生效）。
// 第一批只有 InboxDO 用到的設定（SETTING_DEFS）；自動分類、時區、模型 VaultDO 或 Worker 也會讀，之後再做。
import { autoAuditDays } from "../config.ts";
import { type AppSetting, SETTING_DEFS, type SettingKey, settingDef, settingOn } from "../miniapp/types.ts";
import { budgetFromEnv, budgetResetDayFromEnv } from "./governor.ts";

import type { SqlExec } from "./host.ts";

// 部署設定（env）；只讀字串值，所以接受任何物件（InboxEnv 沒有 index signature）。
type Env = object;

const raw = (env: Env, key: string): string => {
  const v = (env as Record<string, unknown>)[key];
  return typeof v === "string" ? v : v === undefined || v === null ? "" : String(v);
};

/** 設定值正規化成實際生效的值（沒設定時是預設值），畫面上顯示與比較都用它。 */
export function normalSetting(key: SettingKey, value: string): string {
  switch (key) {
    case "GLEANER_MONTHLY_BUDGET_USD": return String(budgetFromEnv({ GLEANER_MONTHLY_BUDGET_USD: value }));
    case "GLEANER_BUDGET_RESET_DAY": return String(budgetResetDayFromEnv({ GLEANER_BUDGET_RESET_DAY: value }));
    case "GLEANER_AUTO_AUDIT_DAYS": return String(autoAuditDays({ GLEANER_AUTO_AUDIT: "1", GLEANER_AUTO_AUDIT_DAYS: value }));
    case "GLEANER_LANES": return String(Math.min(Math.max(Math.floor(Number(value)) || 0, 0), 3));
    default: return settingOn(key, value) ? "1" : "0";
  }
}

/** 檢查管理畫面送來的值：合法時回傳要存的字串，否則回 null（不猜、不截斷）。 */
export function parseSetting(key: string, value: unknown): { key: SettingKey; value: string } | null {
  const def = settingDef(key);
  if (!def || typeof value !== "string") return null;
  const text = value.trim();
  if (def.kind === "bool") return text === "1" || text === "0" ? { key: def.key, value: text } : null;
  if (!/^\d+(\.\d{1,2})?$/u.test(text)) return null;
  const n = Number(text);
  if (def.kind === "int" && !Number.isInteger(n)) return null;
  if (n < (def.min ?? 0) || n > (def.max ?? Infinity)) return null;
  return { key: def.key, value: String(n) };
}

/** 給使用者看的值：開關是「開」「關」，數字照原樣。 */
export const settingText = (key: SettingKey, value: string): string =>
  settingDef(key)?.kind === "bool" ? (settingOn(key, value) ? "開" : "關") : value;

export class Settings {
  private readonly sql: SqlExec;
  private readonly clock: () => number;

  constructor(sql: SqlExec, clock: () => number) {
    this.sql = sql;
    this.clock = clock;
  }

  private rows(): Map<string, { value: string; env: string }> {
    return new Map(this.sql.exec<{ key: string; value: string; env: string }>("SELECT key, value, env FROM settings").toArray()
      .map((r) => [r.key, { value: r.value, env: r.env }]));
  }

  /** 還在生效的管理畫面設定（部署設定沒變的），用來蓋過 env。 */
  overrides(env: Env): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [key, row] of this.rows()) {
      if (settingDef(key) && row.env === raw(env, key)) out[key] = row.value;
    }
    return out;
  }

  /** 每項設定目前的值、部署設定的值與來源。 */
  list(env: Env): AppSetting[] {
    const active = this.overrides(env);
    return SETTING_DEFS.map(({ key }) => {
      const deployValue = normalSetting(key, raw(env, key));
      return Object.hasOwn(active, key)
        ? { key, value: normalSetting(key, active[key]), deployValue, source: "app" as const }
        : { key, value: deployValue, deployValue, source: "deploy" as const };
    });
  }

  /** 存管理畫面改的值（記下這時部署設定的值）。 */
  set(key: SettingKey, value: string, env: Env): void {
    this.sql.exec(`INSERT INTO settings (key, value, env, at) VALUES (?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, env = excluded.env, at = excluded.at`,
    key, value, raw(env, key), this.clock());
  }

  /** 改回部署設定。 */
  reset(key: SettingKey): void {
    this.sql.exec("DELETE FROM settings WHERE key = ?", key);
  }
}
