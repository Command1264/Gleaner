// 部署通知（#124）：每次部署新版本後，Worker 的排程發現版本 ID 變了，就把 CHANGELOG.md「未發布」的內容靜音送給擁有者。
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  LATEST_RELEASE_API, type ReleaseNotes, type ReleaseSection, RELEASES_URL, type SeenVersion, UPGRADE_GUIDE_URL, changelogSections,
  compareVersions, deployNoticeText, latestRelease, parseLatestRelease, pendingSections, rememberVersion, unreleasedNotes, versionAt,
  versionChange,
} from "../src/core/release-notes.ts";
import { ApiError } from "../src/http.ts";
import type { TelegramClient } from "../src/inbox/host.ts";
import { DEPLOY_VERSIONS_KEY } from "../src/inbox/releases.ts";
import { ALERT_INTERVAL_SECONDS } from "../src/inbox-do.ts";
import { CHANGELOG } from "../src/release-notes.ts";
import { Telegram } from "../src/telegram.ts";
import worker from "../src/index.ts";

const OWNER = 42;
const START = 1800000000;
const TZ = "Asia/Taipei";

const CHANGELOG_SAMPLE = `# 變更紀錄

說明文字。

## 未發布

### 新功能

- 部署後在 Telegram 通知。
- /block 清單附「移除」按鈕。

### 修正

- /usage 按鈕不再被截掉。

## 2026-12-03（版本 16b77e4a）

### 新功能

- 舊的項目。
`;

describe("CHANGELOG 的「未發布」", () => {
  it("讀出新功能與修正，不含已發布的版本", () => {
    expect(unreleasedNotes(CHANGELOG_SAMPLE)).toEqual({
      features: ["部署後在 Telegram 通知。", "/block 清單附「移除」按鈕。"],
      fixes: ["/usage 按鈕不再被截掉。"],
    });
  });

  it("沒有「未發布」或裡面是空的：兩邊都是空陣列", () => {
    expect(unreleasedNotes("# 變更紀錄\n")).toEqual({ features: [], fixes: [] });
    expect(unreleasedNotes("## 未發布\n\n### 新功能\n\n### 修正\n\n## 2026-12-01\n- 舊\n")).toEqual({ features: [], fixes: [] });
  });

  it("打包進 Worker 的 CHANGELOG.md 有「未發布」段落", () => {
    expect(CHANGELOG).toContain("## 未發布");
  });
});

/** 只有「未發布」一段的 CHANGELOG（舊測試用）。 */
function unreleasedOnly(notes: ReleaseNotes): string {
  return changelogText([{ version: null, notes }]);
}

function changelogText(sections: ReleaseSection[]): string {
  const lines = ["# 變更紀錄", ""];
  for (const { version, notes } of sections) {
    lines.push(version ? `## ${version}（2026-12-20）` : "## 未發布", "", "### 新功能", "");
    lines.push(...notes.features.map((item) => `- ${item}`), "", "### 修正", "", ...notes.fixes.map((item) => `- ${item}`), "");
  }
  return lines.join("\n");
}

const MULTI = `# 變更紀錄

## 未發布

### 新功能

- 開發中 A。

### 修正

## 1.2.0（2026-12-20）

### 新功能

- 功能 C。

### 修正

- 修正 C。

## 1.1.0（2026-12-10）

### 新功能

- 功能 B。

### 修正

## 1.0.0（2026-12-05）

### 新功能

- 功能 A。

### 修正

## 0.x（2026-11～12）

### 2026-12-03（版本 16b77e4a）

#### 新功能

- 舊的項目。
`;

describe("CHANGELOG 的版本段落（1.0.0 跨版本通知）", () => {
  it("讀出「未發布」與 X.Y.Z 版本段落，由新到舊；0.x 的舊紀錄不算", () => {
    const sections = changelogSections(MULTI);
    expect(sections.map((s) => s.version)).toEqual([null, "1.2.0", "1.1.0", "1.0.0"]);
    expect(sections[1].notes).toEqual({ features: ["功能 C。"], fixes: ["修正 C。"] });
  });

  it("最新的正式版本；沒有正式版本時回傳 null", () => {
    expect(latestRelease(MULTI)).toBe("1.2.0");
    expect(latestRelease(CHANGELOG_SAMPLE)).toBeNull();
  });

  it("版本號依數字比較，不依字串", () => {
    expect(compareVersions("1.10.0", "1.9.0")).toBeGreaterThan(0);
    expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
    expect(compareVersions("1.0.0", "2.0.0")).toBeLessThan(0);
  });

  it("打包進 Worker 的 CHANGELOG.md 有 1.0.0", () => {
    expect(changelogSections(CHANGELOG).some((s) => s.version === "1.0.0")).toBe(true);
  });
});

describe("要通知的段落", () => {
  const none = { features: [], fixes: [] };
  const sections = changelogSections(MULTI);

  it("上次通知的是 1.0.0：列出之後的每一版與開發中的項目，由新到舊", () => {
    expect(pendingSections(sections, "1.0.0", none).map((s) => s.version)).toEqual([null, "1.2.0", "1.1.0"]);
  });

  it("沒有通知過正式版本（新安裝或從 1.0.0 以前升級）：只列最新的正式版本", () => {
    expect(pendingSections(sections, null, none).map((s) => s.version)).toEqual([null, "1.2.0"]);
  });

  it("開發中已經通知過的項目，發版後不再重複列；整段都通知過就不列這段", () => {
    const announced = { features: ["功能 C。", "開發中 A。"], fixes: ["修正 C。"] };
    expect(pendingSections(sections, "1.1.0", announced)).toEqual([]);
    const partly = pendingSections(sections, "1.1.0", { features: ["功能 C。"], fixes: [] });
    expect(partly).toEqual([{ version: null, notes: { features: ["開發中 A。"], fixes: [] } },
      { version: "1.2.0", partial: true, notes: { features: [], fixes: ["修正 C。"] } }]);
  });
});

describe("判斷版本變化", () => {
  const v = (id: string, at: number): SeenVersion => ({ id, at });

  it("第一次看到版本、或比看過的都新：新版本", () => {
    expect(versionChange([], v("a", 100))).toBe("new");
    expect(versionChange([v("a", 100)], v("b", 200))).toBe("new");
  });

  it("和上次相同：不通知", () => {
    expect(versionChange([v("a", 100), v("b", 200)], v("b", 200))).toBe("same");
  });

  it("換回看過、但比最新的舊的版本：回退", () => {
    expect(versionChange([v("a", 100), v("b", 200)], v("a", 100))).toBe("rollback");
  });

  it("回退時若拿到沒看過的 ID，但建立時間比看過的舊：仍算回退", () => {
    expect(versionChange([v("a", 100), v("b", 200)], v("x", 150))).toBe("rollback");
  });

  it("回退後再換回最新的版本：換回", () => {
    expect(versionChange([v("a", 100), v("b", 200), v("a", 100)], v("b", 200))).toBe("restore");
  });

  it("記下的版本把同一個 ID 移到最後，最多留 30 個", () => {
    expect(rememberVersion([v("a", 100), v("b", 200)], v("a", 100))).toEqual([v("b", 200), v("a", 100)]);
    const many = Array.from({ length: 30 }, (_, i) => v(`v${i}`, i));
    const kept = rememberVersion(many, v("new", 99));
    expect(kept).toHaveLength(30);
    expect(kept[0].id).toBe("v1");
    expect(kept.at(-1)?.id).toBe("new");
  });

  it("版本建立時間讀不懂時回傳 null", () => {
    expect(versionAt("2026-12-03T07:20:00.000Z")).toBe(Date.parse("2026-12-03T07:20:00.000Z") / 1000);
    expect(versionAt("")).toBeNull();
    expect(versionAt("not a date")).toBeNull();
  });
});

describe("部署通知的文字", () => {
  const at = Date.parse("2026-12-03T07:20:00.000Z") / 1000;
  const current = { id: "16b77e4a-c3dc-4f02-8cd5-bb35f558bc49", at };

  it("新版本：版本、建立時間、新功能與修正", () => {
    const text = deployNoticeText("new", current, [{ version: null, notes: { features: ["A"], fixes: ["B", "C"] } }], TZ);
    expect(text).toBe(["Gleaner 已更新到新版本（版本 16b77e4a，12/03 15:20 建立）", "新功能：", "・A", "修正：", "・B", "・C"].join("\n"));
  });

  it("新版本沒有寫變更：說明沒有變更說明", () => {
    expect(deployNoticeText("new", current, [{ version: null, notes: { features: [], fixes: [] } }], TZ))
      .toBe("Gleaner 已更新到新版本（版本 16b77e4a，12/03 15:20 建立）\n這一版沒有寫變更說明。");
  });

  it("有正式版本：標題寫版本號；多個版本時每段前面標版本，開發中的標「開發中」，較早的版本註明之前沒通知過（#239）", () => {
    const one = deployNoticeText("new", current, [{ version: "1.1.0", notes: { features: ["B"], fixes: [] } }], TZ, "1.1.0");
    expect(one).toBe(["Gleaner 已更新到 1.1.0（版本 16b77e4a，12/03 15:20 建立）", "新功能：", "・B"].join("\n"));
    const many = deployNoticeText("new", current, [
      { version: null, notes: { features: ["D"], fixes: [] } },
      { version: "1.2.0", notes: { features: [], fixes: ["C"] } },
      { version: "1.1.0", notes: { features: ["B"], fixes: [] } },
    ], TZ, "1.2.0");
    expect(many).toBe([
      "Gleaner 已更新到 1.2.0 之後的開發版（版本 16b77e4a，12/03 15:20 建立）",
      "〔開發中〕", "新功能：", "・D",
      "〔1.2.0〕（之前沒通知過）", "修正：", "・C",
      "〔1.1.0〕（之前沒通知過）", "新功能：", "・B",
    ].join("\n"));
  });

  it("比這次版本舊、之前沒通知過的段落註明（#239：1.4.0 的通知補上 1.3.0 漏掉的項目，看起來像出錯）", () => {
    const text = deployNoticeText("new", current, [
      { version: "1.4.0", notes: { features: ["D"], fixes: [] } },
      { version: "1.3.0", notes: { features: ["C"], fixes: [] } },
    ], TZ, "1.4.0");
    expect(text).toBe([
      "Gleaner 已更新到 1.4.0（版本 16b77e4a，12/03 15:20 建立）",
      "〔1.4.0〕", "新功能：", "・D",
      "〔1.3.0〕（之前沒通知過）", "新功能：", "・C",
    ].join("\n"));
  });

  it("這次版本的項目都通知過、只剩較舊的段落時，也標版本並註明，不讓舊項目看起來像這一版的", () => {
    const text = deployNoticeText("new", current, [{ version: "1.3.0", notes: { features: ["C"], fixes: [] } }], TZ, "1.4.0");
    expect(text).toBe([
      "Gleaner 已更新到 1.4.0（版本 16b77e4a，12/03 15:20 建立）",
      "〔1.3.0〕（之前沒通知過）", "新功能：", "・C",
    ].join("\n"));
  });

  it("只有修正時不列空的新功能", () => {
    expect(deployNoticeText("new", current, [{ version: null, notes: { features: [], fixes: ["B"] } }], TZ)).not.toContain("新功能");
  });

  it("回退與換回：只寫版本，不列變更", () => {
    expect(deployNoticeText("rollback", current, [{ version: null, notes: { features: ["A"], fixes: [] } }], TZ))
      .toBe("Gleaner 已回退到 12/03 15:20 建立的版本（版本 16b77e4a）。之後版本的新功能與修正暫時不在。");
    expect(deployNoticeText("restore", current, [{ version: null, notes: { features: ["A"], fixes: [] } }], TZ))
      .toBe("Gleaner 已換回 12/03 15:20 建立的版本（版本 16b77e4a），回退期間拿掉的新功能與修正恢復了。");
  });
});

class FakeTelegram {
  token = "fake-telegram-token";
  alerts: { chat: number; text: string; silent: boolean }[] = [];
  failure: ApiError | null = null;
  async send() { return 900; }
  async edit(_chat: number, _text: string, messageId: number) { return messageId; }
  async notify(chat: number, text: string, options: { silent?: boolean } = {}) {
    if (this.failure) throw this.failure;
    this.alerts.push({ chat, text, silent: options.silent === true });
    return 800 + this.alerts.length;
  }
}

async function setup(telegram = new FakeTelegram()) {
  const stub = env.INBOX.get(env.INBOX.newUniqueId());
  const clock = { now: START };
  await runInDurableObject(stub, (instance) => {
    instance.telegram = telegram satisfies TelegramClient;
    instance.owner = OWNER;
    instance.clock = () => clock.now;
    instance.timeZone = TZ;
  });
  const notes = { features: ["新功能 A"], fixes: [] };
  return {
    stub, telegram, clock,
    /** fromDeploy：部署腳本呼叫 /deployed（可以判斷回退）；預設 true。排程傳 false。 */
    announce: (id: string, timestamp: string, fromDeploy = true, withNotes: ReleaseNotes | string = notes) =>
      runInDurableObject(stub, (instance) => instance.releases.announce({ id, timestamp },
        typeof withNotes === "string" ? withNotes : unreleasedOnly(withNotes), { fromDeploy })),
    seen: () => runInDurableObject(stub, (instance) => instance.store.metaText(DEPLOY_VERSIONS_KEY)),
  };
}

describe("InboxDO 還是舊程式時不通知（1.3.0 部署時發生）", () => {
  it("傳進來的版本不是 InboxDO 自己的程式版本：回 stale，不通知也不記下；換成新程式後照常通知", async () => {
    const t = await setup();
    const call = (id: string) => runInDurableObject(t.stub, (instance) => {
      instance.codeVersion = () => "v-new";
      return instance.announceVersion({ id, timestamp: "2026-12-03T00:00:00.000Z" }, true);
    });
    expect(await call("v-newer")).toBe("stale");
    expect(t.telegram.alerts).toHaveLength(0);
    expect(await t.seen()).toBe("");
    expect(await call("v-new")).toBe("sent");
    expect(t.telegram.alerts).toHaveLength(1);
  });
});

describe("排程發現新版本時通知擁有者", () => {
  it("新版本靜音通知一次，同一版不再通知", async () => {
    const t = await setup();
    await t.announce("aaaaaaaa-1", "2026-12-03T07:20:00.000Z");
    await t.announce("aaaaaaaa-1", "2026-12-03T07:20:00.000Z");
    expect(t.telegram.alerts).toHaveLength(1);
    expect(t.telegram.alerts[0]).toMatchObject({ chat: OWNER, silent: true });
    expect(t.telegram.alerts[0].text).toContain("・新功能 A");
  });

  it("回退到看過的舊版本：通知已回退", async () => {
    const t = await setup();
    await t.announce("old-1", "2026-12-01T00:00:00.000Z");
    await t.announce("new-2", "2026-12-03T00:00:00.000Z");
    await t.announce("old-1", "2026-12-01T00:00:00.000Z");
    // 第二版的變更說明和第一版相同，所以寫「重新部署」（#137）。
    expect(t.telegram.alerts.map((a) => a.text.slice(0, 12))).toEqual(["Gleaner 已更新到", "Gleaner 已重新部", "Gleaner 已回退到"]);
  });

  it("Telegram 明確拒絕：還原紀錄，等一小時後重送", async () => {
    const telegram = new FakeTelegram();
    telegram.failure = new ApiError("remote_error", 400);
    const t = await setup(telegram);
    await t.announce("v-1", "2026-12-03T00:00:00.000Z");
    expect(await t.seen()).toBe("");
    telegram.failure = null;
    await t.announce("v-1", "2026-12-03T00:00:00.000Z");
    expect(telegram.alerts).toHaveLength(0);
    t.clock.now += ALERT_INTERVAL_SECONDS;
    await t.announce("v-1", "2026-12-03T00:00:00.000Z");
    expect(telegram.alerts).toHaveLength(1);
  });

  it("結果不明（5xx）：不重送，避免重複通知", async () => {
    const telegram = new FakeTelegram();
    telegram.failure = new ApiError("remote_error", 502);
    const t = await setup(telegram);
    await t.announce("v-1", "2026-12-03T00:00:00.000Z");
    telegram.failure = null;
    await t.announce("v-1", "2026-12-03T00:00:00.000Z");
    expect(telegram.alerts).toHaveLength(0);
  });

  it("沒有設定 Telegram 或擁有者：不通知也不記下", async () => {
    const t = await setup();
    await runInDurableObject(t.stub, (instance) => { instance.owner = null; });
    expect(await t.announce("v-1", "2026-12-03T00:00:00.000Z")).toBe("unconfigured");
    expect(t.telegram.alerts).toHaveLength(0);
    expect(await t.seen()).toBe("");
  });

  it("回傳做了什麼：送出、版本沒變（#137：/deployed 不再一律說成功）", async () => {
    const t = await setup();
    expect(await t.announce("v-1", "2026-12-03T00:00:00.000Z")).toBe("sent");
    expect(await t.announce("v-1", "2026-12-03T00:00:00.000Z")).toBe("same");
  });

  it("排程看到比較舊的版本不判斷回退（可能是還沒換掉的舊執行個體）；部署腳本回退時才通知（#137）", async () => {
    const t = await setup();
    await t.announce("old-1", "2026-12-01T00:00:00.000Z");
    await t.announce("new-2", "2026-12-03T00:00:00.000Z");
    expect(await t.announce("old-1", "2026-12-01T00:00:00.000Z", false)).toBe("ignored");
    expect(await t.announce("new-2", "2026-12-03T00:00:00.000Z", false)).toBe("same");
    expect(t.telegram.alerts).toHaveLength(2);
    expect(await t.announce("old-1", "2026-12-01T00:00:00.000Z", true)).toBe("sent");
    expect(t.telegram.alerts.at(-1)?.text).toContain("已回退到");
  });

  it("Telegram 限流中：回 paused、不記下，限流結束後照常送（#137 測試缺口）", async () => {
    const t = await setup();
    await runInDurableObject(t.stub, (instance) => instance.store.setMeta("telegram_pause", START + 60));
    expect(await t.announce("v-1", "2026-12-03T00:00:00.000Z")).toBe("paused");
    expect(await t.seen()).toBe("");
    t.clock.now += 61;
    expect(await t.announce("v-1", "2026-12-03T00:00:00.000Z")).toBe("sent");
  });

  it("排程看到新版本照常通知（部署腳本沒打成功時的備援）", async () => {
    const t = await setup();
    expect(await t.announce("v-1", "2026-12-03T00:00:00.000Z", false)).toBe("sent");
  });

  it("變更說明和上一版一樣（只改設定的重新部署）：寫「只更新設定」，不重複列變更（#137）", async () => {
    const t = await setup();
    await t.announce("v-1", "2026-12-03T00:00:00.000Z");
    await t.announce("v-2", "2026-12-03T01:00:00.000Z");
    expect(t.telegram.alerts.at(-1)?.text).toBe("Gleaner 已重新部署（版本 v-2，12/03 09:00 建立）：這次只更新設定，沒有新的功能或修正。");
    await t.announce("v-3", "2026-12-03T02:00:00.000Z", true, { features: ["新功能 B"], fixes: [] });
    expect(t.telegram.alerts.at(-1)?.text).toContain("・新功能 B");
  });
});

describe("跨版本部署通知（1.0.0）", () => {
  const section = (version: string | null, ...features: string[]): ReleaseSection => ({ version, notes: { features, fixes: [] } });

  it("從 1.0.0 直接升到 1.2.0：一則通知列出 1.2.0 與 1.1.0，不重複 1.0.0", async () => {
    const t = await setup();
    await t.announce("v-1", "2026-12-05T00:00:00.000Z", true, changelogText([section("1.0.0", "功能 A")]));
    expect(t.telegram.alerts.at(-1)?.text).toContain("已更新到 1.0.0");
    await t.announce("v-2", "2026-12-20T00:00:00.000Z", true,
      changelogText([section("1.2.0", "功能 C"), section("1.1.0", "功能 B"), section("1.0.0", "功能 A")]));
    const text = t.telegram.alerts.at(-1)?.text ?? "";
    expect(text).toContain("〔1.2.0〕\n新功能：\n・功能 C");
    expect(text).toContain("〔1.1.0〕（之前沒通知過）\n新功能：\n・功能 B");
    expect(text).not.toContain("功能 A");
  });

  it("開發中已通知過的項目，發版時不重複；沒有新項目就寫「只更新設定」", async () => {
    const t = await setup();
    await t.announce("v-1", "2026-12-05T00:00:00.000Z", true, changelogText([section("1.0.0", "功能 A")]));
    await t.announce("v-2", "2026-12-06T00:00:00.000Z", true, changelogText([section(null, "功能 B"), section("1.0.0", "功能 A")]));
    expect(t.telegram.alerts.at(-1)?.text).toContain("1.0.0 之後的開發版");
    await t.announce("v-3", "2026-12-07T00:00:00.000Z", true,
      changelogText([section(null, "功能 B", "功能 C"), section("1.0.0", "功能 A")]));
    expect(t.telegram.alerts.at(-1)?.text).toContain("・功能 C");
    expect(t.telegram.alerts.at(-1)?.text).not.toContain("功能 B");
    await t.announce("v-4", "2026-12-10T00:00:00.000Z", true,
      changelogText([section(null), section("1.1.0", "功能 B", "功能 C"), section("1.0.0", "功能 A")]));
    expect(t.telegram.alerts.at(-1)?.text).toContain("只更新設定");
    await t.announce("v-5", "2026-12-11T00:00:00.000Z", true,
      changelogText([section(null, "功能 D"), section("1.1.0", "功能 B", "功能 C"), section("1.0.0", "功能 A")]));
    expect(t.telegram.alerts.at(-1)?.text).toContain("1.1.0 之後的開發版");
    expect(t.telegram.alerts.at(-1)?.text).toContain("・功能 D");
  });
});

describe("部署通知的長度（#137）", () => {
  it("超過 Telegram 上限時截斷，最後一行說明還有幾項、完整內容見 GitHub Release", () => {
    const at = Date.parse("2026-12-03T07:20:00.000Z") / 1000;
    const many = Array.from({ length: 200 }, (_, i) => `第 ${i} 項：${"很長的說明".repeat(10)}`);
    const text = deployNoticeText("new", { id: "v-1", at }, [{ version: null, notes: { features: many, fixes: ["修正 X"] } }], TZ);
    expect(text.length).toBeLessThanOrEqual(4096);
    expect(text.split("\n").at(-1)).toMatch(/^…還有 \d+ 項，完整內容見 https:\/\/\S+$/u);
    expect(text.endsWith(RELEASES_URL)).toBe(true);
  });
});

describe("Telegram 靜音送出", () => {
  it("silent 時帶 disable_notification", async () => {
    const bodies: unknown[] = [];
    const tg = new Telegram("1:t", {
      fetcher: async (_url: RequestInfo | URL, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ ok: true, result: { message_id: 5, chat: { id: 7 } } }),
          { headers: { "content-type": "application/json" } });
      },
      wait: async () => {},
    });
    await tg.notify(7, "x", { silent: true });
    await tg.notify(7, "y");
    expect(bodies[0]).toMatchObject({ disable_notification: true });
    expect(bodies[1]).not.toHaveProperty("disable_notification");
  });
});

describe("Worker 排程", () => {
  it("把目前的版本交給 InboxDO（排程，不判斷回退）；沒有版本 ID 時不呼叫；每次都跟上 Notion 的改名", async () => {
    const calls: unknown[] = [];
    const checks: boolean[] = [];
    let syncs = 0;
    const waits: Promise<unknown>[] = [];
    const inbox = { idFromName: (name: string) => name, get: () => ({
      announceVersion: async (v: unknown, fromDeploy?: boolean) => {
        calls.push({ ...(v as object), fromDeploy });
        return "same";
      },
      checkUpdate: async (enabled: boolean) => { checks.push(enabled); return "waiting"; },
      syncTaxonomy: async () => { syncs++; return {}; },
    }) };
    const ctx = { waitUntil: (p: Promise<unknown>) => { waits.push(p); } };
    const run = (version: unknown, updateCheck?: string) => worker.scheduled({} as ScheduledController,
      { INBOX: inbox, CF_VERSION_METADATA: version, GLEANER_UPDATE_CHECK: updateCheck } as unknown as Env,
      ctx as unknown as ExecutionContext);
    await run({ id: "v-1", tag: "", timestamp: "2026-12-03T00:00:00.000Z" }, "1");
    await run({ id: "", tag: "", timestamp: "" }, "0");
    await Promise.all(waits);
    expect(calls).toEqual([{ id: "v-1", timestamp: "2026-12-03T00:00:00.000Z", fromDeploy: false }]);
    // 新版本提醒（#54）：每次排程都交給 InboxDO（它自己一天只查一次）；GLEANER_UPDATE_CHECK=0 時傳 false。
    expect(checks).toEqual([true, false]);
    // 跟上使用者在 Notion 畫面裡改的分類、標籤名稱（#133 第 2d 步，Q24）。
    expect(syncs).toBe(2);
  });
});

describe("部署腳本通知 Worker（POST /deployed）", () => {
  const SECRET = "deploy-test-secret";
  const setupWorker = (version: unknown = { id: "v-9", tag: "", timestamp: "2026-12-03T00:00:00.000Z" },
    { secret = SECRET as string | undefined, fails = false, result = "sent" } = {}) => {
    const calls: unknown[] = [];
    const inbox = { idFromName: (name: string) => name, get: () => ({ announceVersion: async (v: unknown, fromDeploy?: boolean) => {
      if (fails) throw new Error("boom");
      calls.push({ ...(v as object), fromDeploy });
      return result;
    }, countWorkerRequests: async (n: number) => { counted.push(n); } }) };
    const counted: number[] = [];
    const testEnv = { INBOX: inbox, CF_VERSION_METADATA: version, TELEGRAM_WEBHOOK_SECRET: secret } as unknown as Env;
    const post = (key: string | null, method = "POST", expected: string | null = null) =>
      worker.fetch(new Request("https://gleaner.example/deployed", { method, headers: {
        ...(key === null ? {} : { "X-Gleaner-Deploy-Secret": key }), ...(expected ? { "X-Gleaner-Expected-Version": expected } : {}) } }), testEnv,
        { waitUntil: () => {} } as unknown as ExecutionContext);
    return { calls, post, counted };
  };

  it("secret 正確：立刻比對版本（可以判斷回退），回傳版本 ID 與結果", async () => {
    const t = setupWorker();
    const response = await t.post(SECRET);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, version: "v-9", result: "sent" });
    expect(t.calls).toEqual([{ id: "v-9", timestamp: "2026-12-03T00:00:00.000Z", fromDeploy: true }]);
    // 這次 Worker 請求有記進用量（可能連同之前累計、還沒交的）。
    expect(t.counted).toHaveLength(1);
  });

  it("回應的是別的版本（舊版本還沒換掉）：409 帶自己的版本，不比對（#137）", async () => {
    const t = setupWorker();
    const response = await t.post(SECRET, "POST", "v-10");
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ ok: false, error: "version_mismatch", version: "v-9" });
    expect(t.calls).toHaveLength(0);
    expect((await t.post(SECRET, "POST", "v-9")).status).toBe(200);
  });

  it("Worker 沒有設定 secret：401（#137 測試缺口）", async () => {
    const t = setupWorker(undefined, { secret: "" });
    expect((await t.post("")).status).toBe(401);
    expect(t.calls).toHaveLength(0);
  });

  it("InboxDO 還是舊程式（stale）：409，讓部署腳本再試", async () => {
    const t = setupWorker(undefined, { result: "stale" });
    const response = await t.post(SECRET);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ ok: false, error: "inbox_stale", version: "v-9" });
  });

  it("InboxDO 出錯：502，不讓例外變成未處理的 500（#137）", async () => {
    const t = setupWorker(undefined, { fails: true });
    const response = await t.post(SECRET);
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ ok: false, error: "announce_failed", version: "v-9" });
  });

  it("secret 錯誤或沒帶：401，不比對", async () => {
    const t = setupWorker();
    expect((await t.post("wrong")).status).toBe(401);
    expect((await t.post(null)).status).toBe(401);
    expect(t.calls).toHaveLength(0);
  });

  it("不是 POST：404", async () => {
    const t = setupWorker();
    expect((await t.post(SECRET, "GET")).status).toBe(404);
  });

  it("沒有版本資訊：503，不比對", async () => {
    const t = setupWorker({ id: "", tag: "", timestamp: "" });
    expect((await t.post(SECRET)).status).toBe(503);
    expect(t.calls).toHaveLength(0);
  });
});

// 新版本提醒（#54 升級方式）：Worker 每天查一次 GitHub 上最新的正式版本，比打包的版本新就靜音提醒一次。
const RELEASE_CHANGELOG = `# 變更紀錄

## 未發布

### 新功能

## 1.1.0（2026-12-10）

### 新功能

- 舊的項目。
`;

function releaseResponse(tag: string, url = `${RELEASES_URL}/tag/${tag}`, status = 200) {
  return new Response(JSON.stringify({ tag_name: tag, html_url: url, draft: false, prerelease: false }), { status });
}

async function updateSetup(telegram = new FakeTelegram()) {
  const t = await setup(telegram);
  const requests: { url: string; headers: Headers }[] = [];
  let reply: () => Response | Promise<Response> = () => releaseResponse("v1.2.0");
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(input), headers: new Headers(init?.headers) });
    return reply();
  }) as typeof fetch;
  return {
    ...t, requests,
    reply: (r: () => Response | Promise<Response>) => { reply = r; },
    check: (enabled = true, changelog = RELEASE_CHANGELOG) =>
      runInDurableObject(t.stub, (instance) => instance.releases.checkUpdate(changelog, { enabled, fetcher })),
  };
}

describe("最新正式版本的回應", () => {
  it("讀出版本號與 Release 連結；不是 Gleaner 的 Release 連結時改用 Releases 頁", () => {
    expect(parseLatestRelease({ tag_name: "v1.2.0", html_url: `${RELEASES_URL}/tag/v1.2.0` }))
      .toEqual({ version: "1.2.0", url: `${RELEASES_URL}/tag/v1.2.0` });
    expect(parseLatestRelease({ tag_name: "1.2.0", html_url: "https://evil.example/x" })).toEqual({ version: "1.2.0", url: RELEASES_URL });
  });

  it("版本號讀不懂、草稿或預覽版：null", () => {
    expect(parseLatestRelease({ tag_name: "nightly" })).toBeNull();
    expect(parseLatestRelease({ tag_name: "v1.2.0", draft: true })).toBeNull();
    expect(parseLatestRelease({ tag_name: "v1.2.0", prerelease: true })).toBeNull();
    expect(parseLatestRelease(null)).toBeNull();
  });
});

describe("每天檢查有沒有新的正式版本", () => {
  it("有新版本：靜音提醒一次，寫出新舊版本、更新內容與升級方式；同一版不再提醒", async () => {
    const t = await updateSetup();
    expect(await t.check()).toBe("sent");
    t.clock.now += 86400;
    expect(await t.check()).toBe("notified");
    expect(t.telegram.alerts).toHaveLength(1);
    expect(t.telegram.alerts[0]).toMatchObject({ chat: OWNER, silent: true });
    const text = t.telegram.alerts[0].text;
    expect(text).toContain("1.2.0");
    expect(text).toContain("1.1.0");
    expect(text).toContain(`${RELEASES_URL}/tag/v1.2.0`);
    expect(text).toContain(UPGRADE_GUIDE_URL);
  });

  it("一天只查一次；只送固定的網址與 Gleaner 的 User-Agent，不帶使用者的資料", async () => {
    const t = await updateSetup();
    t.reply(() => releaseResponse("v1.1.0"));
    expect(await t.check()).toBe("current");
    t.clock.now += 3600;
    expect(await t.check()).toBe("waiting");
    t.clock.now += 86400;
    await t.check();
    expect(t.requests.map((r) => r.url)).toEqual([LATEST_RELEASE_API, LATEST_RELEASE_API]);
    expect(t.requests[0].headers.get("user-agent")).toMatch(/^Gleaner/u);
  });

  it("版本相同或較舊：不提醒", async () => {
    const t = await updateSetup();
    t.reply(() => releaseResponse("v1.0.9"));
    expect(await t.check()).toBe("current");
    expect(t.telegram.alerts).toHaveLength(0);
  });

  it("GitHub 失敗（限流或網路）：不提醒，一小時後再試", async () => {
    const t = await updateSetup();
    t.reply(() => new Response("{}", { status: 403 }));
    expect(await t.check()).toBe("failed");
    t.reply(() => { throw new TypeError("fetch failed"); });
    t.clock.now += 3600;
    expect(await t.check()).toBe("failed");
    t.reply(() => releaseResponse("v1.2.0"));
    t.clock.now += 1800;
    expect(await t.check()).toBe("waiting");
    t.clock.now += 1800;
    expect(await t.check()).toBe("sent");
  });

  it("Telegram 明確拒絕：還原紀錄，等一小時後重送", async () => {
    const telegram = new FakeTelegram();
    telegram.failure = new ApiError("remote_error", 400);
    const t = await updateSetup(telegram);
    expect(await t.check()).toBe("rejected");
    telegram.failure = null;
    expect(await t.check()).toBe("paused");
    t.clock.now += ALERT_INTERVAL_SECONDS;
    expect(await t.check()).toBe("sent");
    expect(telegram.alerts).toHaveLength(1);
  });

  it("關掉（GLEANER_UPDATE_CHECK=0）、沒有設定 Telegram，或打包的版本沒有正式版本號：不查", async () => {
    const t = await updateSetup();
    expect(await t.check(false)).toBe("disabled");
    expect(await t.check(true, "# 變更紀錄\n\n## 未發布\n")).toBe("current");
    await runInDurableObject(t.stub, (instance) => { instance.owner = null; });
    expect(await t.check()).toBe("unconfigured");
    expect(t.requests).toHaveLength(0);
  });
});

describe("部署通知只列重點（#80）", () => {
  const at = Date.parse("2026-12-03T07:20:00.000Z") / 1000;
  const current = { id: "16b77e4a-c3dc-4f02-8cd5-bb35f558bc49", at };
  const WITH_HIGHLIGHTS = `# 變更紀錄

## 未發布

### 重點

- 開發中的重點。

### 新功能

- 開發中 A。

### 修正

## 1.1.0（2026-12-07）

### 重點

- 最重要的變更。
- 第二重要的變更。

### 新功能

- 功能 B。
- 功能 C。

### 修正

- 修正 B。

## 1.0.0（2026-12-03）

### 新功能

- 功能 A。
`;

  it("讀出「### 重點」；沒有重點的段落不帶 highlights", () => {
    const [unreleased, v110, v100] = changelogSections(WITH_HIGHLIGHTS);
    expect(unreleased.notes.highlights).toEqual(["開發中的重點。"]);
    expect(v110.notes).toEqual({ highlights: ["最重要的變更。", "第二重要的變更。"], features: ["功能 B。", "功能 C。"], fixes: ["修正 B。"] });
    expect(v100.notes).toEqual({ features: ["功能 A。"], fixes: [] });
  });

  it("有重點的版本只列重點，其他寫數量並附這一版的 GitHub Release", () => {
    const sections = pendingSections(changelogSections(WITH_HIGHLIGHTS), "1.0.0", { features: [], fixes: [] })
      .filter((s) => s.version !== null);
    expect(deployNoticeText("new", current, sections, TZ, "1.1.0")).toBe([
      "Gleaner 已更新到 1.1.0（版本 16b77e4a，12/03 15:20 建立）",
      "重點：", "・最重要的變更。", "・第二重要的變更。",
      `完整的 2 項新功能、1 項修正：${RELEASES_URL}/tag/v1.1.0`,
    ].join("\n"));
  });

  it("開發中的重點附 develop 的 CHANGELOG；沒有重點的版本照舊列出全部", () => {
    const text = deployNoticeText("new", current,
      pendingSections(changelogSections(WITH_HIGHLIGHTS), "1.0.0", { features: [], fixes: [] }), TZ, "1.1.0");
    expect(text).toContain("〔開發中〕\n重點：\n・開發中的重點。\n完整的 1 項新功能：https://github.com/Command1264/Gleaner/blob/develop/CHANGELOG.md");
    const old = deployNoticeText("new", current, [{ version: "1.0.0", notes: { features: ["功能 A。"], fixes: [] } }], TZ, "1.0.0");
    expect(old).toContain("新功能：\n・功能 A。");
  });

  it("開發中已通知過的項目發版時不再算；項目都通知過時只寫完整內容的連結", () => {
    const announced = { highlights: ["最重要的變更。"], features: ["功能 B。", "功能 C。"], fixes: ["修正 B。"] };
    const sections = pendingSections(changelogSections(WITH_HIGHLIGHTS), "1.0.0", announced).filter((s) => s.version !== null);
    expect(sections).toEqual([{ version: "1.1.0", partial: true, notes: { highlights: ["第二重要的變更。"], features: [], fixes: [] } }]);
    expect(deployNoticeText("new", current, sections, TZ, "1.1.0"))
      .toContain(`重點：\n・第二重要的變更。\n完整內容：${RELEASES_URL}/tag/v1.1.0`);
  });

  it("部分項目通知過時不寫數量，不讓剩下的數量看起來像這一版的全部（1.7.0 的通知寫「完整的 1 項新功能」）", () => {
    const announced = { features: ["功能 B。"], fixes: [] };
    const sections = pendingSections(changelogSections(WITH_HIGHLIGHTS), "1.0.0", announced).filter((s) => s.version !== null);
    expect(sections).toEqual([{ version: "1.1.0", partial: true,
      notes: { highlights: ["最重要的變更。", "第二重要的變更。"], features: ["功能 C。"], fixes: ["修正 B。"] } }]);
    expect(deployNoticeText("new", current, sections, TZ, "1.1.0").split("\n").at(-1))
      .toBe(`完整內容：${RELEASES_URL}/tag/v1.1.0`);
  });

  it("打包進 Worker 的 CHANGELOG：最新正式版本有重點，通知短到一眼看得完", () => {
    const sections = changelogSections(CHANGELOG);
    const latest = sections.find((s) => s.version !== null);
    expect(latest?.notes.highlights?.length).toBeGreaterThan(0);
    const text = deployNoticeText("new", current, latest ? [latest] : [], TZ, latest?.version ?? null);
    expect(text.split("\n").length).toBeLessThanOrEqual(10);
  });
});
