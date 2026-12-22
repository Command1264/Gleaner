// InboxDO 拆出的模組（issue #53）各自用假的 host 測試：不經過 alarm，只給模組用到的欄位。
// 需要 SQL 的模組用一個新的 Durable Object 的 SQLite（建構時已套用 schema），其他欄位都是假的。
import { Services } from "../src/inbox/services.ts";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { failureKind } from "../src/core/failure.ts";
import { ApiError } from "../src/http.ts";
import { ALERT_INTERVAL_SECONDS, Alerts } from "../src/inbox/alerts.ts";
import { R2_PAUSE, r2PauseNotice, r2PausedLine } from "../src/core/usage.ts";
import { Backfill } from "../src/inbox/backfill.ts";
import { CLASSIFY_MAX_ATTEMPTS, Classify } from "../src/inbox/classify.ts";
import type { InboxHost, SqlExec } from "../src/inbox/host.ts";
import { Governor } from "../src/inbox/governor.ts";
import { BATCH_MAX_SECONDS, Intake } from "../src/inbox/ingest.ts";
import { READ_ATTEMPTS, Reading } from "../src/inbox/reading.ts";
import { Replies } from "../src/inbox/replies.ts";
import { Schedule } from "../src/inbox/schedule.ts";
import { MetaStore } from "../src/inbox/store.ts";
import { Writer } from "../src/inbox/writer.ts";
import { Lanes } from "../src/inbox/lanes.ts";
import { Organize } from "../src/inbox/organize.ts";

const NOW = 1_800_000_000;
const MODULES = { store: MetaStore, intake: Intake, writer: Writer, reading: Reading, classify: Classify, backfill: Backfill,
  replies: Replies, governor: Governor, alerts: Alerts, schedule: Schedule, services: Services };

type HostOverrides = Partial<Record<keyof InboxHost, unknown>>;
interface HostContext {
  sql: SqlStorage;
  added: [string, number][];
  metaRows: () => Record<string, SqlStorageValue>[];
}

/** 在新的 Durable Object 裡建一個假的 host（真的 SQLite，其他欄位都是假的），交給 fn。 */
function withHost<T>(fn: (host: InboxHost, ctx: HostContext) => T | Promise<T>, overrides: HostOverrides = {}): Promise<T> {
  const stub = env.INBOX.get(env.INBOX.newUniqueId());
  return runInDurableObject(stub, async (_instance, state) => {
    const sql = state.storage.sql;
    const added: [string, number][] = [];
    const host: Record<string, unknown> = {
      storage: state.storage, sql, clock: () => NOW,
      meter: { sql, add: (metric: string, n: number) => added.push([metric, n]), request() {}, flush() {}, totals: () => ({}), history: () => [] },
      notion: { token: "", source: "" }, telegram: { token: "" }, owner: 42, classifier: null, budgetUsd: 100, budgetResetDay: 1, reader: null,
      fetchMeta: async () => null, downloadVideo: async () => new Uint8Array(), files: {}, vault: null, ...overrides,
    };
    // 測試替身只有模組用到的欄位，不是完整的 InboxHost；這裡統一轉型一次。
    const full = host as unknown as InboxHost;
    for (const [name, Module] of Object.entries(MODULES)) host[name] = new Module(full);
    const metaRows = () => sql.exec("SELECT key, value FROM meta WHERE key != 'schema_version' ORDER BY key").toArray();
    return fn(full, { sql, added, metaRows });
  });
}

/** 一則訊息、它的來源與事件。 */
function addEvent(sql: SqlExec, { id = "e1", message = "m1", key = "k1", state = "pending", nextAt = 0, kind = "links" }: { id?: string; message?: string; key?: string; state?: string; nextAt?: number; kind?: string } = {}) {
  sql.exec(`INSERT OR IGNORE INTO messages (id, chat_id, raw_text, kind, shared_at, received_at, batch_id)
    VALUES (?, 42, '', ?, '', '2027-01-15T00:00:00.000Z', ?)`, message, kind, message);
  sql.exec("INSERT OR IGNORE INTO sources (key, canonical) VALUES (?, ?)", key, `https://example.com/${key}`);
  sql.exec("INSERT INTO events (id, message_id, source_key, original_url, state, next_at) VALUES (?, ?, ?, '', ?, ?)",
    id, message, key, state, nextAt);
}

describe("core/failure：failureKind", () => {
  it("API 錯誤用錯誤代碼，模型輸出不合格、程式錯誤與其他未知錯誤各有代碼", () => {
    expect(failureKind(new ApiError("remote_error", 500))).toBe("remote_error");
    expect(failureKind(new Error("model_output_not_json"))).toBe("model_output_invalid");
    expect(failureKind(new TypeError("x is undefined"))).toBe("internal");
    expect(failureKind(new RangeError("bad"))).toBe("internal");
    expect(failureKind(new Error("binding hiccup"))).toBe("transient");
    expect(failureKind(null)).toBe("transient");
    expect(failureKind("model_output")).toBe("transient");
  });
});

describe("store", () => {
  it("meta 沒有時是 0 與空字串，寫入後讀得回來", async () => {
    await withHost(({ store }) => {
      expect(store.meta("x")).toBe(0);
      expect(store.metaText("x")).toBe("");
      store.setMeta("x", 12);
      store.setMeta("y", "cursor");
      expect(store.meta("x")).toBe(12);
      expect(store.pausedUntil("x")).toBe(12);
      expect(store.metaText("y")).toBe("cursor");
    });
  });
});

describe("governor：本月花費只讀不寫，換月由 rolloverMonth 歸零", () => {
  const fakeHost = (classifier: { name: string } | null = { name: "m" }) => {
    const meta = new Map<string, string>();
    // 花費的週期標記是「週期@換月日」（#151 後續）；舊格式（只有年月）也當成換期，從每天的紀錄重算（這裡沒有紀錄，所以是 0）。
    const host = { clock: () => Date.UTC(2026, 11, 1) / 1000, classifier, budgetResetDay: 1, meter: { add: () => {}, history: () => [] },
      store: { meta: (k: string) => Number(meta.get(k) ?? 0), metaText: (k: string) => meta.get(k) ?? "",
        setMeta: (k: string, v: unknown) => meta.set(k, String(v)) } };
    meta.set("spend_month", "202611");
    meta.set("spend_usd", "42");
    meta.set("alert_budget", "80");
    // 只有 Governor 用到的欄位，不是完整的 InboxHost。
    return { governor: new Governor(host as unknown as InboxHost), meta };
  };

  it("換月後讀到 0，但不寫入；rolloverMonth 才歸零，之後的花費從 0 累加", () => {
    const { governor, meta } = fakeHost();
    expect(governor.monthSpend()).toBe(0);
    expect(governor.alertBudget()).toBe(0);
    expect(Object.fromEntries(meta)).toEqual({ spend_month: "202611", spend_usd: "42", alert_budget: "80" });
    governor.rolloverMonth();
    expect(Object.fromEntries(meta)).toEqual({ spend_month: "202612@1", spend_usd: "0", organize_spend_usd: "0", audit_spend_usd: "0",
      alert_budget: "0", cache_calls: "0", cache_hits: "0", cache_read_tokens: "0" });
    governor.addSpend(1.5);
    expect(governor.monthSpend()).toBe(1.5);
  });

  // 階段 (e) 第 3 步：分類呼叫開 5 分鐘 prompt caching，/usage 列出本月命中幾次（ADR 0005）。
  it("記下 Claude 呼叫的快取命中；換月歸零", () => {
    const { governor, meta } = fakeHost();
    meta.set("spend_month", "202612@1");
    governor.addCache({ read: 0, write: 1200 });
    governor.addCache({ read: 1200, write: 0 });
    governor.addCache(undefined); // Workers AI 沒有快取，不算
    expect(governor.cacheStats()).toEqual({ calls: 2, hits: 1, readTokens: 1200 });
    meta.set("spend_month", "202611");
    expect(governor.cacheStats()).toEqual({ calls: 0, hits: 0, readTokens: 0 });
  });

  it("同一個月照實讀；加花費前自動換月", () => {
    const { governor, meta } = fakeHost();
    meta.set("spend_month", "202612@1");
    expect(governor.monthSpend()).toBe(42);
    meta.set("spend_month", "202611");
    governor.addSpend(2);
    expect(meta.get("spend_usd")).toBe("2");
  });

  it("分類沒開時不換月（和拆分前一樣不寫這些 meta），記下的費用提醒照實讀", () => {
    const { governor, meta } = fakeHost(null);
    governor.rolloverMonth();
    expect(meta.get("spend_month")).toBe("202611");
    expect(governor.alertBudget()).toBe(80);
  });
});

describe("alerts：alertLines 只讀不寫", () => {
  it("已解決的問題用較小的值比較，結果相同；alert() 才寫入", async () => {
    await withHost(async (host, { sql, metaRows }) => {
      addEvent(sql, { state: "review" });
      host.store.setMeta("alert_events", 5);
      const before = metaRows();
      expect(host.alerts.alertLines()).toEqual([]);
      expect(metaRows()).toEqual(before);
      // 比記下的多：要通知，一樣不寫入。
      host.store.setMeta("alert_events", 0);
      const zero = metaRows();
      expect(host.alerts.alertLines()).toEqual(["Gleaner 需要人工檢查：1 個網址沒有寫進 Notion。傳 /status 查看。"]);
      expect(metaRows()).toEqual(zero);
    });
  });

  it("alert() 送出前記下狀態，忘掉已解決的問題", async () => {
    const sent: { chat: number; text: string }[] = [];
    await withHost(async (host, { sql }) => {
      addEvent(sql, { state: "review" });
      host.store.setMeta("alert_notion", 404);
      await host.alerts.alert();
      expect(sent).toHaveLength(1);
      expect(host.store.meta("alert_events")).toBe(1);
      expect(host.store.meta("alert_notion")).toBe(0);
      expect(host.store.meta("alert_at")).toBe(NOW);
    }, { telegram: { token: "t", notify: async (chat: number, text: string) => { sent.push({ chat, text }); return 1; } } });
  });
});

describe("通知的重送規則與暫停文字（#51）", () => {
  it("失敗通知被明確拒絕（400）：還原狀態，等滿間隔再送；alarm 排在間隔之後，不會立刻重來", async () => {
    let calls = 0;
    await withHost(async (host, { sql }) => {
      addEvent(sql, { state: "review" });
      await host.alerts.alert();
      expect(calls).toBe(1);
      expect(host.store.meta("alert_events")).toBe(0);
      expect(host.store.meta("alert_retry_at")).toBe(NOW + ALERT_INTERVAL_SECONDS);
      await host.alerts.alert();
      expect(calls).toBe(1);
      expect(Math.min(...host.alerts.wakeAt(NOW))).toBeGreaterThanOrEqual(NOW + ALERT_INTERVAL_SECONDS);
    }, { telegram: { token: "t", notify: async () => { calls++; throw new ApiError("remote_error", 400); } } });
  });

  it("R2 暫停的通知與 /status 說明用同一份原因與恢復方式；不認得的原因當成儲存量", () => {
    for (const reason of ["puts", "storage"]) {
      expect(r2PauseNotice(reason)).toContain(R2_PAUSE[reason].reason);
      expect(r2PausedLine(reason)).toBe(`已暫停匯出：${R2_PAUSE[reason].reason}，${R2_PAUSE[reason].resume}。`);
    }
    expect(r2PausedLine("other")).toBe(r2PausedLine("storage"));
  });
});

describe("模組的建構順序（#53）", () => {
  it("每個模組的建構子只記下 host、不讀任何欄位：InboxDO 用欄位初始化建立模組時，其他欄位還沒設好", () => {
    const touched: string[] = [];
    // 讀任何欄位都記下來：建構子一讀就代表會拿到 undefined。
    const host = new Proxy({}, { get: (_t, key) => { touched.push(String(key)); return undefined; } }) as unknown as InboxHost;
    for (const Module of [MetaStore, Intake, Writer, Reading, Classify, Organize, Backfill, Replies, Governor, Alerts, Schedule, Lanes]) {
      new Module(host);
    }
    expect(touched).toEqual([]);
  });
});

describe("熔斷狀態只經過 governor（#53）", () => {
  it("沒有熔斷時 paused 都是 false；InboxDO 不再有可以直接改的 breaks 欄位", async () => {
    const stub = env.INBOX.get(env.INBOX.newUniqueId());
    await runInDurableObject(stub, (instance) => {
      expect(instance.governor.paused("core")).toBe(false);
      expect(instance.governor.paused("media")).toBe(false);
      expect(instance.governor.aiPaused()).toBe(false);
      expect("breaks" in instance).toBe(false);
    });
  });
});

describe("schedule：合併各模組的醒來時間", () => {
  const fakeHost = ({ writer = [], replies = [], classify = [], aiPaused = false, getAlarm = null }:
    { writer?: number[]; replies?: number[]; classify?: number[]; aiPaused?: boolean; getAlarm?: number | null } = {}) => {
    const calls: unknown[][] = [];
    const host = {
      clock: () => 100,
      storage: { getAlarm: async () => getAlarm, setAlarm: async (ms: number) => calls.push(["setAlarm", ms]),
        deleteAlarm: async () => calls.push(["deleteAlarm"]) },
      meter: { add: (metric: string, n: number) => calls.push([metric, n]) },
      writer: { wakeAt: () => writer }, replies: { wakeAt: () => replies }, alerts: { wakeAt: () => [] },
      governor: { wakeAt: () => [], aiPaused: () => aiPaused },
      classify: { classifyReady: () => true, wakeAt: () => classify }, video: { wakeAt: () => [] }, backfill: { wakeAt: () => [] },
      organize: { ready: () => false, wakeAt: () => [], noticeWakeAt: () => [] },
      cardSync: { wakeAt: () => [], flush: async () => {} },
      cardWrites: { wakeAt: () => [] },
      lanes: { enabled: () => false, wakeAt: () => [] },
      audit: { wakeAt: () => [] }, taxonomyJobs: { wakeAt: () => [] }, taxonomySuggest: { wakeAt: () => [] }, agentAccess: { wakeAt: () => [] },
    };
    // 只有 Schedule 用到的欄位，不是完整的 InboxHost。
    return { schedule: new Schedule(host as unknown as InboxHost), calls };
  };

  it("取最早的候選時間（不早於現在），setAlarm 算 1 列寫入", async () => {
    const a = fakeHost({ writer: [300], replies: [200.2], classify: [150] });
    await a.schedule.scheduleNext();
    expect(a.calls).toEqual([["setAlarm", 150_000], ["do_rows_written", 1]]);
    const b = fakeHost({ writer: [50] });
    await b.schedule.scheduleNext();
    expect(b.calls).toEqual([["setAlarm", 100_000], ["do_rows_written", 1]]);
  });

  it("分類暫停時不看分類的候選；沒有任何候選就刪掉 alarm", async () => {
    const a = fakeHost({ replies: [200.2], classify: [150], aiPaused: true });
    await a.schedule.scheduleNext();
    expect(a.calls[0]).toEqual(["setAlarm", 200_200]);
    const b = fakeHost();
    await b.schedule.scheduleNext();
    expect(b.calls).toEqual([["deleteAlarm"]]);
  });

  it("scheduleAt 只會提早", async () => {
    const a = fakeHost({ getAlarm: 50_000 });
    await a.schedule.scheduleAt(120);
    expect(a.calls).toEqual([]);
    const b = fakeHost({ getAlarm: 500_000 });
    await b.schedule.scheduleAt(120);
    expect(b.calls).toEqual([["setAlarm", 120_000], ["do_rows_written", 1]]);
  });
});

describe("ingest：joinBatch", () => {
  it("窗口內的下一則併入同一批，共用一則回覆；超過整批時間上限就開新的一批", async () => {
    let now = NOW;
    await withHost(({ intake }, { sql }) => {
      const message = (id: string) => {
        sql.exec(`INSERT INTO messages (id, chat_id, raw_text, kind, shared_at, received_at) VALUES (?, 42, '', 'links', '', '')`, id);
        intake.joinBatch({ id, chatId: 42 });
      };
      message("a");
      now += 5;
      message("b");
      now += BATCH_MAX_SECONDS;
      message("c");
      expect(sql.exec("SELECT id, batch_id FROM messages ORDER BY id").toArray())
        .toEqual([{ id: "a", batch_id: "a" }, { id: "b", batch_id: "a" }, { id: "c", batch_id: "c" }]);
      expect(sql.exec("SELECT message_id FROM replies ORDER BY message_id").toArray().map((r) => r.message_id)).toEqual(["a", "c"]);
    }, { clock: () => now });
  });
});

describe("writer：下一次醒來時間", () => {
  it("Notion 設定缺漏時隔一小時再檢查；設定完整時看事件時間與 Notion 暫停", async () => {
    await withHost((host, { sql }) => {
      expect(host.writer.wakeAt(NOW)).toEqual([]);
      addEvent(sql, { nextAt: NOW + 10 });
      expect(host.writer.wakeAt(NOW)).toEqual([NOW + 3600]);
      Object.assign(host, { notion: { token: "t", source: "s" } });
      expect(host.writer.wakeAt(NOW)).toEqual([NOW + 10]);
      host.store.setMeta("notion_pause", NOW + 60);
      expect(host.writer.wakeAt(NOW)).toEqual([NOW + 60]);
    });
  });
});

describe("reading：抽畫面熔斷（#58）", () => {
  it("熔斷時讀不到的內容丟出 media_paused，不計入讀取失敗次數", async () => {
    await withHost(async ({ reading }, { sql }) => {
      addEvent(sql, { state: "done" });
      const paused = async () => { throw new ApiError("media_paused", 503); };
      const item = { id: "e1", visual_images: 0 };
      await expect(reading.readAndStore(item, READ_ATTEMPTS + 5, paused)).rejects.toMatchObject({ code: "media_paused" });
      expect(sql.exec("SELECT understand_state FROM events WHERE id = 'e1'").one().understand_state).toBeNull();
    });
  });

  it("GIF 與沒有旁白的影片：熔斷時要看畫面就丟出 media_paused，不記成「讀完但沒有內容」", async () => {
    await withHost(async (host) => {
      const { reading } = host;
      host.reader = { transcribeName: "whisper", visionName: "gemma", canExtractFrames: false, mediaPaused: true,
        transcribe: async () => ({ text: "", seconds: 5 }), frames: async () => [], describe: async () => "" };
      await expect(reading.readBytes({ id: "e1", read_kind: "gif", visual_images: 0 } as never, new Uint8Array([1])))
        .rejects.toMatchObject({ code: "media_paused" });
      await expect(reading.readBytes({ id: "e2", read_kind: "video", visual_images: 0 } as never, new Uint8Array([1])))
        .rejects.toMatchObject({ code: "media_paused" });
      // 有旁白的影片照常讀完。
      host.reader!.transcribe = async () => ({ text: "今天介紹一個把分享存進 Notion 的收件匣機器人，用 Cloudflare Workers 做。", seconds: 30 });
      expect(await reading.readBytes({ id: "e3", read_kind: "video", visual_images: 0 } as never, new Uint8Array([1])))
        .toMatchObject({ understand_state: "done" });
    });
  });
});

describe("reading：readAndStore", () => {
  it("讀取失敗先丟出交給重試；第 READ_ATTEMPTS 次記為 failed，存回事件", async () => {
    await withHost(async ({ reading }, { sql }) => {
      addEvent(sql, { state: "done" });
      const fail = async () => { throw new ApiError("vision_error", 503); };
      await expect(reading.readAndStore({ id: "e1", visual_images: 0 }, READ_ATTEMPTS - 1, fail)).rejects.toThrow("vision_error");
      const item = { id: "e1", visual_images: 0 };
      await reading.readAndStore(item, READ_ATTEMPTS, fail);
      expect(item).toMatchObject({ understand_state: "failed", transcript: null, visual_images: 0 });
      expect(sql.exec("SELECT understand_state FROM events WHERE id = 'e1'").one().understand_state).toBe("failed");
    });
  });
});

describe("classify：classifyFailure", () => {
  it("記下已計費的花費、金鑰狀態與 Notion 限流；用完次數轉 blocked", async () => {
    await withHost(({ classify, store }) => {
      const error = Object.assign(new ApiError("remote_error", 429, 30), { costUsd: 0.25 });
      const retry = classify.classifyFailure(error, { attempt: 1, step: "model", now: NOW, event: "classify" });
      expect(retry.state).toBe("pending");
      expect(retry.reason).toBe("model:remote_error");
      expect(retry.nextAt).toBeGreaterThanOrEqual(NOW + 60);
      expect(store.meta("notion_pause")).toBe(NOW + 30);
      expect(store.meta("spend_usd")).toBe(0.25);
      expect(store.meta("claude_auth")).toBe(401);
      expect(classify.classifyFailure(new TypeError("x"), { attempt: CLASSIFY_MAX_ATTEMPTS, step: "read", now: NOW,
        event: "backfill" })).toEqual({ state: "blocked", reason: "read:internal", nextAt: 0 });
    }, { classifier: { name: "m", authStatus: 401 } });
  });
});

describe("backfill：listBackfillPage", () => {
  it("上一次補讀過的頁面換成較大的 rowid（沿用讀過的內容），新頁直接加入", async () => {
    await withHost(({ backfill, store }, { sql }) => {
      sql.exec("INSERT INTO backfill (page_id, transcript, reading_written) VALUES ('p1', '逐字稿', 1)");
      store.setMeta("backfill_rowid", 1);
      backfill.listBackfillPage("p1");
      backfill.listBackfillPage("p2");
      backfill.listBackfillPage("p1"); // 這次已經排進來：不動
      expect(sql.exec("SELECT rowid, page_id, transcript, reading_written FROM backfill ORDER BY rowid").toArray()).toEqual([
        { rowid: 2, page_id: "p1", transcript: "逐字稿", reading_written: 1 },
        { rowid: 3, page_id: "p2", transcript: null, reading_written: 0 },
      ]);
      expect(backfill.backfillProgress()).toMatchObject({ listing: false, total: 2, remaining: 2 });
    });
  });
});

describe("replies", () => {
  it("沒有 Telegram token 時不送；指令的回覆送出後就收尾", async () => {
    await withHost(({ replies }, { sql }) => {
      sql.exec(`INSERT INTO messages (id, chat_id, raw_text, kind, shared_at, received_at) VALUES ('42:1', 42, '/help', 'help', '', '')`);
      sql.exec("INSERT INTO replies (message_id, chat_id, text) VALUES ('42:1', 42, '說明')");
      return replies.flushReplies().then((n) => {
        expect(n).toBe(0);
        expect(replies.replyFinal("42:1")).toBe(true);
      });
    });
  });
});
