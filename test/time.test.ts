// 時區設定與時間顯示（2026-12-01 使用者決定：預設台灣時間，開源後使用者可用 GLEANER_TIMEZONE 調整）。
import { describe, expect, it } from "vitest";
import { DEFAULT_TIME_ZONE, formatLocal, offsetLabel, resetLabel, timeZoneFromEnv } from "../src/core/time.ts";
import { resetAt } from "../src/core/usage.ts";

// 2026-11-30 17:41:00 UTC = 2026-12-01 01:41 台灣時間
const T = Date.UTC(2026, 10, 30, 17, 41) / 1000;

describe("時區設定", () => {
  it("預設 Asia/Taipei；合法的 IANA 名稱照用；不合法或空白時退回預設", () => {
    expect(DEFAULT_TIME_ZONE).toBe("Asia/Taipei");
    expect(timeZoneFromEnv({})).toBe("Asia/Taipei");
    expect(timeZoneFromEnv({ GLEANER_TIMEZONE: "" })).toBe("Asia/Taipei");
    expect(timeZoneFromEnv({ GLEANER_TIMEZONE: "Asia/Tokyo" })).toBe("Asia/Tokyo");
    expect(timeZoneFromEnv({ GLEANER_TIMEZONE: " America/New_York " })).toBe("America/New_York");
    expect(timeZoneFromEnv({ GLEANER_TIMEZONE: "Mars/Olympus" })).toBe("Asia/Taipei");
  });
});

describe("時間顯示", () => {
  it("本地時間：年月日時分", () => {
    expect(formatLocal(T, "Asia/Taipei")).toBe("2026-12-01 01:41");
    expect(formatLocal(T, "UTC")).toBe("2026-11-30 17:41");
  });

  it("UTC 時差標示：整點與非整點、負時差", () => {
    expect(offsetLabel(T, "Asia/Taipei")).toBe("UTC+8");
    expect(offsetLabel(T, "UTC")).toBe("UTC");
    expect(offsetLabel(T, "Asia/Kolkata")).toBe("UTC+5:30");
    expect(offsetLabel(T, "America/New_York")).toBe("UTC-5");
  });

  it("重置時間的說明：本地的月／日 時:分，加上時差", () => {
    expect(resetLabel(resetAt("day", T), "Asia/Taipei")).toBe("12/01 08:00（UTC+8）");
    expect(resetLabel(resetAt("day", T), "America/New_York")).toBe("11/30 19:00（UTC-5）");
  });
});
