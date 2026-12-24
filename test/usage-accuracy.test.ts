// 用量計量的準確度與讀取量（2026-12-23）：計量結果要和資料庫實際讀寫的列數一致，讀取量不能隨累積的資料增加。
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { INBOX_ENTRIES, InboxDO } from "../src/inbox-do.ts";
import { UsageMeter } from "../src/usage-meter.ts";
import { VAULT_ENTRIES, VaultDO } from "../src/vault-do.ts";
import { deriveVaultKey, vaultCipher } from "../src/vault-crypt.ts";

const sources = import.meta.glob<string>("../src/**/*.ts", { query: "?raw", import: "default", eager: true });

/** 換掉這個 storage 的 exec，另外獨立加總每個 cursor 的讀寫列數（不經過計量器的結算與寫入）。之後建立的實例都會算到。 */
function counted(state: DurableObjectState): () => { read: number; written: number } {
  const cursors: Array<{ rowsRead: number; rowsWritten: number }> = [];
  const { sql } = state.storage;
  const exec = sql.exec.bind(sql);
  Object.defineProperty(sql, "exec", { configurable: true, value: (query: string, ...args: unknown[]) => {
    const cursor = exec(query, ...args);
    cursors.push(cursor);
    return cursor;
  } });
  if (state.storage.sql !== sql) throw new Error("storage.sql is not cached");
  return () => cursors.reduce((s, c) => ({ read: s.read + c.rowsRead, written: s.written + c.rowsWritten }), { read: 0, written: 0 });
}
const saved = (state: DurableObjectState, metric: string): number => state.storage.sql.exec<{ n: number }>(
  "SELECT coalesce(sum(amount), 0) AS n FROM usage WHERE metric = ?", metric).one().n;
/** 相差不超過千分之一。 */
const near = (actual: number, expected: number): void => {
  expect(expected).toBeGreaterThan(0);
  expect(Math.abs(actual - expected) / expected).toBeLessThanOrEqual(0.001);
};

const CARD = (i: number) => JSON.stringify({ title: `卡片 ${i}`, category: "生活與其他", tags: [], keys: [], urls: [], created: "2026-12-01", updated: "2026-12-01" });
function fillCards(state: DurableObjectState, total: number): void {
  state.storage.transactionSync(() => {
    for (let i = 0; i < total; i++) {
      state.storage.sql.exec(`INSERT INTO vault_cards (page_id, path, r2_key, state, bytes, card, body, text_hash, exported_at)
        VALUES (?, ?, 'k', 'done', 10, ?, '摘要。', ?, 1)`, `p${i}`, `卡片 ${i}.md`, CARD(i), `h${i}`);
    }
  });
}

describe("計量涵蓋所有對外進入點", () => {
  // 在 Durable Object 外面的檔案裡，呼叫到類別的方法就是 RPC。receiver 是 this 或模組物件的不算。
  const rpcCalls = (type: { prototype: object }, outside: (path: string) => boolean): string[] => {
    const methods = new Set(Object.getOwnPropertyNames(type.prototype));
    const found = new Set<string>();
    for (const [path, text] of Object.entries(sources).filter(([p]) => outside(p.replace("../src/", "")))) {
      for (const m of text.matchAll(/(?:\b(?:inbox|vault|stub)(?:\([^()]*\))?|this\.inbox\??|inboxOf\([^()]*\)|\.get\(env\.\w+\.idFromName\("\w+"\)\))[?!]?\s*\.(\w+)[?!]*\(/giu)) {
        if (methods.has(m[1])) found.add(m[1]);
      }
      expect(path).toBeTruthy();
    }
    return [...found].sort();
  };

  it("InboxDO：Worker、VaultDO 與通道呼叫的 RPC 都在 INBOX_ENTRIES", () => {
    const calls = rpcCalls(InboxDO, (p) => !p.startsWith("inbox/") && p !== "inbox-do.ts" && p !== "vault-client.ts");
    expect(calls.length).toBeGreaterThan(30);
    expect(calls.filter((name) => !(INBOX_ENTRIES as readonly string[]).includes(name))).toEqual([]);
  });

  it("VaultDO：Worker 與 InboxDO 呼叫的 RPC 都在 VAULT_ENTRIES", () => {
    const calls = rpcCalls(VaultDO, (p) => !["vault-do.ts", "card-store.ts", "card-check.ts"].includes(p));
    expect(calls.length).toBeGreaterThan(15);
    expect(calls.filter((name) => !(VAULT_ENTRIES as readonly string[]).includes(name))).toEqual([]);
  });
});

describe("進入點不從 Durable Object 裡面呼叫（會多算一次請求）", () => {
  const inner = (names: readonly string[], inside: (path: string) => boolean): string[] => Object.entries(sources)
    .filter(([p]) => inside(p.replace("../src/", ""))).flatMap(([p, text]) =>
      [...text.matchAll(/\b(?:host|this\.host)\.(\w+)\(/gu), ...(/(?:inbox|vault)-do\.ts$/u.test(p) ? text.matchAll(/\bthis\.(\w+)\(/gu) : [])]
        .map((m) => m[1]).filter((name) => names.includes(name)).map((name) => `${p}: ${name}`));

  it("InboxDO 與 VaultDO", () => {
    expect(inner(INBOX_ENTRIES, (p) => p === "inbox-do.ts" || p.startsWith("inbox/"))).toEqual([]);
    expect(inner(VAULT_ENTRIES, (p) => ["vault-do.ts", "card-store.ts", "card-check.ts"].includes(p))).toEqual([]);
  });
});

describe("計量和實際的讀寫列數相差不到千分之一", () => {
  it("VaultDO：只有查詢的 RPC（沒有排程）之後實例被回收，用量也都已經寫下", async () => {
    await runInDurableObject(env.VAULT.get(env.VAULT.idFromName("accuracy")), async (_, state) => {
      fillCards(state, 600);
      const before = { read: saved(state, "do_rows_read"), written: saved(state, "do_rows_written") };
      const truth = counted(state);
      // 每一輪都是新的實例：上一個實例記憶體裡沒寫下的用量就不見了。
      for (let i = 0; i < 6; i++) {
        const vault = new VaultDO(state, env);
        await vault.cardList();
        vault.stats();
        await vault.similarCards("卡片", 5, { keywords: true });
        vault.labelCounts();
        vault.exchangeUsage(null);
      }
      const actual = truth();
      near(saved(state, "do_rows_read") - before.read, actual.read);
      near(saved(state, "do_rows_written") - before.written, actual.written);
      expect(saved(state, "do_requests")).toBeGreaterThanOrEqual(30);
    });
  });

  it("InboxDO：沒有 alarm 的 RPC 也算", async () => {
    await runInDurableObject(env.INBOX.get(env.INBOX.idFromName("accuracy")), async (_, state) => {
      const before = saved(state, "do_rows_read");
      const truth = counted(state);
      for (let i = 0; i < 20; i++) {
        const inbox = new InboxDO(state, env as unknown as ConstructorParameters<typeof InboxDO>[1]);
        inbox.taxonomyView();
        inbox.taxonomyJobList();
        inbox.agentProposal(1);
        await inbox.ping();
      }
      const actual = truth();
      near(saved(state, "do_rows_read") - before, actual.read);
    });
  });

  // 官方的寫入列數不含 setAlarm（2026-12-23 整日核對）：另外記次數。
  it("VaultDO：排 alarm 不算寫入，另外記次數", async () => {
    await runInDurableObject(env.VAULT.get(env.VAULT.idFromName("alarms")), async (_, state) => {
      const vault = new VaultDO(state, env);
      const before = saved(state, "do_rows_written");
      const truth = counted(state);
      const later = Date.now() + 3_600_000;
      for (let i = 0; i < 20; i++) await vault.meter.entry(() => vault.setAlarmAt(later + i));
      expect(saved(state, "do_alarms_set")).toBe(20);
      expect(Math.abs(saved(state, "do_rows_written") - before - truth().written)).toBeLessThanOrEqual(2);
      await state.storage.deleteAlarm();
    });
  });

  it("InboxDO：通道的一個工作代記讀 2 列、寫 2 列與 1 次 setAlarm", async () => {
    await runInDurableObject(env.INBOX.get(env.INBOX.idFromName("lane-rows")), async (_, state) => {
      const inbox = new InboxDO(state, env as unknown as ConstructorParameters<typeof InboxDO>[1]);
      const added: Array<[string, number]> = [];
      const add = inbox.meter.add.bind(inbox.meter);
      inbox.meter.add = (metric, n) => { added.push([metric, n]); add(metric, n); };
      await inbox.runJob("沒有這個來源", 0);
      expect(added).toContainEqual(["do_rows_read", 2]);
      expect(added).toContainEqual(["do_rows_written", 2]);
      expect(added.filter(([metric]) => metric === "do_alarms_set").length).toBeGreaterThanOrEqual(1);
    });
  });

  it("執行到一半被中止：大部分的讀取量已經先寫下", async () => {
    await runInDurableObject(env.VAULT.get(env.VAULT.idFromName("aborted")), async (_, state) => {
      fillCards(state, 1000);
      const vault = new VaultDO(state, env);
      const before = saved(state, "do_rows_read");
      // 不經過進入點、也沒有結束：模擬排程途中被平台中止。
      for (let i = 0; i < 10; i++) {
        vault.sql.exec("SELECT page_id, card FROM vault_cards").toArray();
        await Promise.resolve();
      }
      expect(saved(state, "do_rows_read") - before).toBeGreaterThanOrEqual(8_000);
    });
  });

  it("寫不進去時不蓋過結果，用量留到下一次、不重複累加", () => {
    const rows = new Map<string, number>();
    let broken = false;
    const sql = { exec: (query: string, _period?: string, metric?: string, n?: number) => {
      if (query.startsWith("INSERT INTO usage")) {
        if (broken && metric === "do_rows_read") throw new Error("quota");
        rows.set(metric!, (rows.get(metric!) ?? 0) + n!);
      }
      return { rowsRead: query === "SELECT 1" ? 100 : 0, rowsWritten: 0, toArray: () => [] };
    } } as unknown as SqlStorage;
    const meter = new UsageMeter(sql);
    broken = true;
    expect(meter.entry(() => { meter.sql.exec("SELECT 1"); return "ok"; })).toBe("ok");
    expect(rows.get("do_requests")).toBe(1);
    broken = false;
    meter.entry(() => null);
    expect(rows.get("do_requests")).toBe(2);
    expect(rows.get("do_rows_read")).toBe(102); // 100 列加上寫這兩項自己的 2 列
  });

  it("同時進行的呼叫不重複算執行時間，用官方的 0.128 GB", async () => {
    const rows = new Map<string, number>();
    const sql = { exec: (query: string, _p?: string, metric?: string, n?: number) => {
      if (query.startsWith("INSERT INTO usage")) rows.set(metric!, (rows.get(metric!) ?? 0) + n!);
      return { rowsRead: 0, rowsWritten: 0, toArray: () => [] };
    } } as unknown as SqlStorage;
    const meter = new UsageMeter(sql);
    const started = Date.now();
    const wait = () => new Promise<void>((resolve) => { setTimeout(resolve, 200); });
    await Promise.all([meter.entry(wait), meter.entry(wait), meter.entry(wait)]);
    const wall = (Date.now() - started) / 1000;
    expect(rows.get("do_requests")).toBe(3);
    expect(rows.get("do_duration")!).toBeGreaterThan(0.15 * 0.128);
    expect(rows.get("do_duration")!).toBeLessThanOrEqual((wall + 0.01) * 0.128);
  });
});

describe("讀取量不隨累積的資料增加", () => {
  it("更新一則回覆只讀那一批的事件，不讀全部已寫入的分享", async () => {
    await runInDurableObject(env.INBOX.get(env.INBOX.idFromName("reply-reads")), async (inbox: InboxDO, state) => {
      const { sql } = state.storage;
      state.storage.transactionSync(() => {
        for (let i = 0; i < 800; i++) {
          sql.exec(`INSERT INTO messages (id, chat_id, raw_text, kind, shared_at, received_at, batch_id)
            VALUES (?, 1, '', 'links', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', ?)`, `m${i}`, `m${i}`);
          sql.exec("INSERT INTO sources (key, canonical, organize_state, classify_state) VALUES (?, ?, 'done', 'done')", `s${i}`, `https://example.com/${i}`);
          sql.exec("INSERT INTO events (id, message_id, source_key, original_url, state) VALUES (?, ?, ?, ?, 'done')", `e${i}`, `m${i}`, `s${i}`, `https://example.com/${i}`);
        }
      });
      const truth = counted(state);
      const fresh = new InboxDO(state, env as unknown as ConstructorParameters<typeof InboxDO>[1]);
      for (const cardWriter of [null, { provider: "anthropic", paid: true }]) {
        Object.assign(fresh, { classifier: {}, cardWriter });
        const before = truth().read;
        expect(fresh.replies.batchReply("m5").final).toBe(true);
        expect(truth().read - before).toBeLessThan(60);
      }
      expect(inbox).toBeTruthy();
    });
  });

  it("沒有卡片變動時，匯出的一步不讀全部卡片；有變動時照樣重算", async () => {
    const key = await deriveVaultKey("usage-accuracy-not-real");
    await runInDurableObject(env.VAULT.get(env.VAULT.idFromName("idle-reads")), async (_, state) => {
      const truth = counted(state);
      const vault = new VaultDO(state, env);
      let now = Date.UTC(2026, 11, 23, 1) / 1000;
      Object.assign(vault, { missing: [], cipher: vaultCipher(key), base: "test", ai: null, inbox: null, clock: () => now });
      vault.setMeta("notes_done", 1);
      fillCards(state, 600);
      vault.storedBytes();
      for (let i = 0; i < 200 && await vault.step(); i++);
      const cost = async (): Promise<number> => { const before = truth().read; await vault.step(); return truth().read - before; };
      expect(await cost()).toBeLessThan(60);
      // 卡片文字改了（重新匯出會清標記）。
      state.storage.sql.exec("UPDATE vault_cards SET text_hash = 'new' WHERE page_id = 'p3'");
      (vault as unknown as { formsChanged: () => void }).formsChanged();
      for (let i = 0; i < 5 && await vault.step(); i++);
      expect(state.storage.sql.exec("SELECT form FROM vault_find WHERE page_id = 'p3'").one().form).toMatch(/:new$/u);
      // 沒清到標記的改動（例如回退到舊版本期間）：隔天的完整檢查會補上。
      state.storage.sql.exec("UPDATE vault_cards SET text_hash = 'late' WHERE page_id = 'p4'");
      await vault.step();
      now += 86_400;
      for (let i = 0; i < 5 && await vault.step(); i++);
      expect(state.storage.sql.exec("SELECT form FROM vault_find WHERE page_id = 'p4'").one().form).toMatch(/:late$/u);
    });
  });
});
