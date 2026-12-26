// 比對一個月（ADR 0011 第 2 步之 3，#308）：完整副本每次從 Notion 存好，就和 Gleaner 直接寫入的內容比一次。
// 結果只記在 VaultDO；確定是直接寫入出錯才請 InboxDO 通知。比完以 Notion 的內容為準，之後的修改接著它寫。
import { log } from "./log.ts";
import { type CardCopy, type CopyText } from "./core/card-copy.ts";
import { cardDifferences } from "./core/card-compare.ts";
import type { NotionCards } from "./notion-cards.ts";

/** 第一次比到不一樣，隔多久再讀一次確認（秒）：可能是讀到一半時又改了，或 Notion 還沒更新完。 */
export const CONFIRM_SECONDS = 300;

/**
 * card_checks：每張直接寫入過的卡片最近一次比對。seq、edited 是比的時候兩邊的版本；same_seq 是上次以 Notion 為準時的 seq。
 * state：same 一樣；suspect 不一樣，等著再確認；different 直接寫入出錯；edited 有人在 Notion 改過；
 * unsure 不一樣，但找不到對應的修改紀錄（例如寫入 Notion 的結果不明，或修改沒套上）。
 * parts 是不一樣的部分；diffs、edits、unsures 是累計次數；report 是 1 表示還沒通知；data 是最近一次出錯時直接寫入的內容，查原因用。
 */
export const CARD_CHECK_SCHEMA = `
  CREATE TABLE IF NOT EXISTS card_checks (page_id TEXT PRIMARY KEY, seq INTEGER NOT NULL, edited TEXT NOT NULL, same_seq INTEGER, state TEXT NOT NULL,
    checked_at REAL NOT NULL, title TEXT NOT NULL DEFAULT '', parts TEXT NOT NULL DEFAULT '[]', diffs INTEGER NOT NULL DEFAULT 0,
    edits INTEGER NOT NULL DEFAULT 0, unsures INTEGER NOT NULL DEFAULT 0, report INTEGER NOT NULL DEFAULT 0, data TEXT);`;

/** 一張不一樣的卡片；parts 是不一樣的欄位名稱（或標題、內文）。 */
export interface CardDifference { id: string; title: string; parts: string[] }
/** /status 的比對結果（張數）；last 是最近一次比對的時間。 */
export interface CheckStats { cards: number; different: number; unsure: number; edited: number; last: number | null }

type State = "same" | "suspect" | "different" | "edited" | "unsure";

interface Host {
  sql: Pick<SqlStorage, "exec">;
  notion: Pick<NotionCards, "botId">;
  meta(key: string): string | null;
  setMeta(key: string, value: unknown): void;
}

export class CardCheck {
  private readonly host: Host;

  constructor(host: Host) {
    this.host = host;
  }

  /** 開關變了：直接寫入的內容從頭開始，比對也是。 */
  clear(): void {
    this.host.sql.exec("DELETE FROM card_checks");
  }

  /** 每天一次：還沒和目前版本比過的卡片排進重存，存好就會比。 */
  daily(): void {
    const { host } = this;
    // 換過 Notion 的整合時，身分要重查。
    host.setMeta("notion_bot", "");
    host.sql.exec("DELETE FROM card_checks WHERE page_id NOT IN (SELECT page_id FROM card_direct)");
    host.sql.exec(`INSERT OR IGNORE INTO card_copy_queue (page_id) SELECT d.page_id FROM card_direct d
      JOIN vault_cards v ON v.page_id = d.page_id AND v.state != 'delete' LEFT JOIN card_copies c ON c.page_id = d.page_id
      LEFT JOIN card_checks k ON k.page_id = d.page_id
      WHERE k.page_id IS NULL OR k.seq != d.seq OR k.state = 'suspect' OR k.edited IS NOT c.edited`);
  }

  /** 這張卡片的完整副本剛存好：比一次。沒有直接寫入過時不比，回 false。不丟錯。 */
  async compare(id: string, now: number): Promise<boolean> {
    try {
      const { sql } = this.host;
      const known = sql.exec<{ stale: number }>("SELECT stale FROM card_direct WHERE page_id = ?", id).toArray()[0];
      if (!known) return false;
      const prev = sql.exec<{ seq: number; same_seq: number | null; state: State; checked_at: number }>(
        "SELECT seq, same_seq, state, checked_at FROM card_checks WHERE page_id = ?", id).toArray()[0];
      // 先查身分，後面讀兩份內容到寫回結果之間才不會被別的修改插進來。
      const bot = prev?.state === "suspect" || known.stale ? await this.bot() : "";
      const row = sql.exec<{ seq: number; stale: number; gone: number; direct: string; copy: string; edited: string }>(
        `SELECT d.seq, d.stale, d.deleted_at IS NOT NULL AS gone, d.data AS direct, c.data AS copy, c.edited
        FROM card_direct d JOIN card_copies c ON c.page_id = d.page_id AND c.deleted_at IS NULL WHERE d.page_id = ?`, id).toArray()[0];
      if (!row) return false;
      const copy = JSON.parse(row.copy) as CardCopy;
      const parts = cardDifferences(JSON.parse(row.direct) as CardCopy, copy);
      const title = ((Object.values(copy.props).find((p) => p.type === "title")?.value ?? []) as CopyText[]).map((t) => t.text).join("");
      const save = (state: State, sameSeq: number | null, at = now): void => {
        sql.exec(`INSERT INTO card_checks (page_id, seq, edited, same_seq, state, checked_at, title, parts) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(page_id) DO UPDATE SET seq = excluded.seq, edited = excluded.edited, same_seq = excluded.same_seq, state = excluded.state,
          checked_at = excluded.checked_at, title = excluded.title, parts = CASE WHEN excluded.state = 'same' THEN parts ELSE excluded.parts END`,
        id, row.seq, row.edited, sameSeq, state, at, title, JSON.stringify(parts));
      };
      if (!parts.length && !row.gone) {
        // 有修改沒套上、內容卻和 Notion 一樣：可以接著用了。
        if (row.stale) this.rebase(id, row.copy);
        save("same", row.seq);
        return true;
      }
      const waited = prev?.state === "suspect" && prev.seq === row.seq ? now - prev.checked_at : null;
      // 有修改沒套上的本來就不完整，不必再確認；早點換成 Notion 的內容，之後的修改才接得上。
      if (!row.stale && (waited === null || waited < CONFIRM_SECONDS / 2)) {
        save("suspect", prev?.same_seq ?? null, waited === null ? now : prev.checked_at);
        sql.exec("INSERT OR IGNORE INTO card_copy_queue (page_id, next_at) VALUES (?, ?)", id, now + CONFIRM_SECONDS);
        return true;
      }
      const state = this.reason(row, copy.editor ?? "", bot, prev?.same_seq ?? null);
      log(state === "edited" ? "INFO" : "WARN", "card_check_different", { state, count: parts.length });
      save(state, row.seq);
      const column = { different: "diffs", edited: "edits", unsure: "unsures" }[state];
      sql.exec(`UPDATE card_checks SET ${column} = ${column} + 1 WHERE page_id = ?`, id);
      if (state !== "edited") sql.exec("UPDATE card_checks SET data = ? WHERE page_id = ?", row.direct, id);
      if (state === "different") sql.exec("UPDATE card_checks SET report = 1 WHERE page_id = ?", id);
      this.rebase(id, row.copy);
      return true;
    } catch (error) {
      // 比對出錯不影響完整副本；每天核對時會再比。
      log("WARN", "card_check_failed", { state: String((error as Error)?.message ?? "error").slice(0, 60) });
      return true;
    }
  }

  /** 為什麼不一樣：最後在 Notion 改的是別人，就是手動改的；是 Gleaner 自己，上次比過之後又有記到修改，才是直接寫入出錯。 */
  private reason(row: { seq: number; stale: number; gone: number }, editor: string, bot: string, sameSeq: number | null): "different" | "edited" | "unsure" {
    // Gleaner 確認移到垃圾桶之後又出現：有人在 Notion 還原了。
    if (row.gone) return "edited";
    if (!editor || !bot) return "unsure";
    if (editor !== bot) return "edited";
    return row.stale || row.seq === sameSeq ? "unsure" : "different";
  }

  /** 改以 Notion 的內容為準，同一個差異只算一次。 */
  private rebase(id: string, copy: string): void {
    this.host.sql.exec("UPDATE card_direct SET stale = 0, deleted_at = NULL, data = ? WHERE page_id = ?", copy, id);
  }

  /** Gleaner 在 Notion 的身分（使用者 ID）；查不到時是空字串。 */
  private async bot(): Promise<string> {
    const { host } = this;
    const known = host.meta("notion_bot");
    if (known) return known;
    try {
      const id = await host.notion.botId();
      host.setMeta("notion_bot", id);
      return id;
    } catch (error) {
      log("WARN", "notion_bot_unknown", { status: (error as { status?: number } | null)?.status ?? 0 });
      return "";
    }
  }

  /** 還沒通知的（一次最多 20 張）；送到 InboxDO 之後呼叫 reported。 */
  pending(): CardDifference[] {
    return this.host.sql.exec<{ page_id: string; title: string; parts: string }>(
      "SELECT page_id, title, parts FROM card_checks WHERE report = 1 LIMIT 20").toArray()
      .map((r) => ({ id: r.page_id, title: r.title, parts: JSON.parse(r.parts) as string[] }));
  }

  reported(cards: readonly CardDifference[]): void {
    for (const c of cards) this.host.sql.exec("UPDATE card_checks SET report = 0 WHERE page_id = ?", c.id);
  }

  stats(): CheckStats {
    return this.host.sql.exec<{ cards: number; different: number; unsure: number; edited: number; last: number | null }>(
      `SELECT count(*) AS cards, coalesce(sum(diffs > 0), 0) AS different, coalesce(sum(unsures > 0), 0) AS unsure,
      coalesce(sum(edits > 0), 0) AS edited, max(checked_at) AS last FROM card_checks`).one();
  }
}
