// InboxDO 的 SQLite schema。每個 migration 只會套用一次，版本記在 meta.schema_version。
// 資料模型見 docs/ARCHITECTURE.md 3.2。
import { log } from "./log.ts";
export const MIGRATIONS: readonly string[] = [
  // v1：收件。updates 只做去重，不存原文；同一則 Telegram 訊息只有一筆 messages。
  `CREATE TABLE updates (
     update_id INTEGER PRIMARY KEY,
     received_at TEXT NOT NULL);
   CREATE TABLE messages (
     id TEXT PRIMARY KEY,
     chat_id INTEGER NOT NULL,
     raw_text TEXT NOT NULL,
     kind TEXT NOT NULL,
     shared_at TEXT NOT NULL,
     received_at TEXT NOT NULL);
   CREATE TABLE sources (
     key TEXT PRIMARY KEY,
     canonical TEXT NOT NULL UNIQUE,
     notion_page_id TEXT);
   CREATE TABLE events (
     seq INTEGER PRIMARY KEY AUTOINCREMENT,
     id TEXT NOT NULL UNIQUE,
     message_id TEXT NOT NULL REFERENCES messages(id),
     source_key TEXT NOT NULL REFERENCES sources(key),
     original_url TEXT NOT NULL,
     state TEXT NOT NULL DEFAULT 'pending',
     attempts INTEGER NOT NULL DEFAULT 0,
     next_at REAL NOT NULL DEFAULT 0,
     reason TEXT);
   CREATE INDEX events_ready ON events(state, next_at);`,
  // v2：收件匣頁面整理成卡片並刪除後，記住這個來源曾有被刪除的頁面（架構 3.5 刪除規則第 3 點）。
  `ALTER TABLE sources ADD COLUMN prior_page_removed INTEGER NOT NULL DEFAULT 0;`,
  // v3：每則訊息一筆 Bot 回覆（架構第 1 節 #6）。telegram_id 只在 Telegram 確認送達後寫入。
  `CREATE TABLE replies (
     message_id TEXT PRIMARY KEY REFERENCES messages(id),
     chat_id INTEGER NOT NULL,
     text TEXT NOT NULL DEFAULT '',
     sent_text TEXT,
     telegram_id INTEGER,
     state TEXT NOT NULL DEFAULT 'pending',
     attempts INTEGER NOT NULL DEFAULT 0,
     next_at REAL NOT NULL DEFAULT 0,
     grace_at REAL NOT NULL DEFAULT 0,
     reason TEXT);
   CREATE INDEX replies_ready ON replies(state, next_at);`,
  // v4：批次回覆。網址分享與沒有網址的訊息屬於一批，batch_id 是該批第一則訊息的 ID，回覆只掛在第一則。
  // started_at／last_at 判斷新訊息能不能併入；舊資料的 last_at 為 0，不會再被併入。
  `ALTER TABLE messages ADD COLUMN batch_id TEXT;
   UPDATE messages SET batch_id = id WHERE kind IN ('links', 'no_url');
   CREATE INDEX messages_batch ON messages(batch_id);
   CREATE INDEX events_message ON events(message_id);
   CREATE INDEX events_source ON events(source_key, seq);
   ALTER TABLE replies ADD COLUMN started_at REAL NOT NULL DEFAULT 0;
   ALTER TABLE replies ADD COLUMN last_at REAL NOT NULL DEFAULT 0;`,
  // v5：自動分類（階段 (b)）。每個來源一個分類狀態：NULL 不需要、pending 等待、done 完成、
  // skipped 人工分類過不動、blocked 重試用完。既有來源一律 NULL（舊頁先不補分類）。
  `ALTER TABLE sources ADD COLUMN classify_state TEXT;
   ALTER TABLE sources ADD COLUMN classify_attempts INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE sources ADD COLUMN classify_next_at REAL NOT NULL DEFAULT 0;
   ALTER TABLE sources ADD COLUMN classify_reason TEXT;
   CREATE INDEX sources_classify ON sources(classify_state, classify_next_at);`,
  // v6：媒體保存（架構第 3 節「媒體保存」）。附件跟著事件：種類、Telegram 檔案、大小、附件狀態
  // （NULL 沒有附件；pending → uploaded；too_large／too_large_telegram／unavailable 沒存）與 Notion 上傳 ID。
  // sources.media = 1 是沒有網址的媒體分享；messages.attachment 記不存檔的附件種類（例如語音）；
  // albums 把同一組相簿對到同一個來源。
  `ALTER TABLE sources ADD COLUMN media INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE messages ADD COLUMN attachment TEXT;
   ALTER TABLE events ADD COLUMN attachment_kind TEXT;
   ALTER TABLE events ADD COLUMN file_id TEXT;
   ALTER TABLE events ADD COLUMN file_unique_id TEXT;
   ALTER TABLE events ADD COLUMN attachment_name TEXT;
   ALTER TABLE events ADD COLUMN attachment_mime TEXT;
   ALTER TABLE events ADD COLUMN attachment_size INTEGER;
   ALTER TABLE events ADD COLUMN attachment_state TEXT;
   ALTER TABLE events ADD COLUMN upload_id TEXT;
   ALTER TABLE events ADD COLUMN uploaded_at REAL NOT NULL DEFAULT 0;
   ALTER TABLE events ADD COLUMN media_elsewhere TEXT;
   CREATE TABLE albums (
     media_group_id TEXT PRIMARY KEY,
     source_key TEXT NOT NULL REFERENCES sources(key));`,
  // v7：讀取附件內容（架構第 3 節「讀取附件內容」）。attachment_seconds 是 Telegram 給的影片長度；
  // understand_state：NULL 還沒讀；done 讀完；too_long 影片太長沒讀；unavailable Telegram 拿不到檔案；failed 重試後仍失敗。
  // 讀到的逐字稿與畫面描述存在事件上，分類重試時不重讀；reading_written = 1 代表已寫進 Notion 頁面。
  `ALTER TABLE events ADD COLUMN attachment_seconds INTEGER;
   ALTER TABLE events ADD COLUMN understand_state TEXT;
   ALTER TABLE events ADD COLUMN transcript TEXT;
   ALTER TABLE events ADD COLUMN transcript_seconds REAL;
   ALTER TABLE events ADD COLUMN visual TEXT;
   ALTER TABLE events ADD COLUMN visual_images INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE events ADD COLUMN reading_written INTEGER NOT NULL DEFAULT 0;`,
  // v8：補讀（/backfill）。收件匣所有「待整理」頁面重新讀一次：DO 有來源的頁面重新排入分類（classify_force = 1：
  // 人工分類過的也重新判斷）；舊 Bot 建立、DO 裡沒有來源的頁面記在 backfill 表，每頁一列，state 為 pending 等待、
  // done 完成（reason = requeued 代表交給一般分類）、skipped 不需要（附原因）、blocked 重試用完；
  // 網址影片的讀取結果（同 events 的 understand_state 等欄位）存在這一列，重試時不重讀。
  // 列出頁面的進度記在 meta（backfill_listing、backfill_cursor、backfill_list_attempts、backfill_list_at）。
  `CREATE TABLE backfill (
     page_id TEXT PRIMARY KEY,
     state TEXT NOT NULL DEFAULT 'pending',
     attempts INTEGER NOT NULL DEFAULT 0,
     next_at REAL NOT NULL DEFAULT 0,
     reason TEXT,
     understand_state TEXT,
     transcript TEXT,
     transcript_seconds REAL,
     visual TEXT,
     visual_images INTEGER NOT NULL DEFAULT 0,
     reading_written INTEGER NOT NULL DEFAULT 0);
   CREATE INDEX backfill_ready ON backfill(state, next_at);
   ALTER TABLE sources ADD COLUMN classify_force INTEGER NOT NULL DEFAULT 0;`,
  // v9：依 Notion 頁面找來源（補讀進度、補讀每一頁）。沒有索引時每查一次就掃整張 sources，
  // 補讀進度每次 alarm 讀「頁數 × 來源數」列，2026-11-30 用完免費方案每天 500 萬列的上限。
  `CREATE INDEX sources_page ON sources(notion_page_id);`,
  // v10：用量計量（架構第 3 節「用量與熔斷」）。每個週期（UTC 日期或年月）、每個項目一列，alarm 結束時累加。
  // 已發布的 migration 文字不改；VaultDO 用的 USAGE_TABLE（usage-meter.ts）欄位與這裡相同，只多 IF NOT EXISTS。
  `CREATE TABLE usage (
     period TEXT NOT NULL,
     metric TEXT NOT NULL,
     amount REAL NOT NULL DEFAULT 0,
     PRIMARY KEY (period, metric));`,
  // v11：收件時找同一批的回覆（依 chat_id 與 last_at），以及 /status 數附件太大的事件；沒有索引時讀取列數隨歷史成長（#38）。
  // 附件只索引 too_large 的事件（部分索引）：寫入額度（每天 10 萬列）比讀取緊，不讓每個事件都多寫一列索引。
  `CREATE INDEX replies_chat ON replies(chat_id, last_at);
   CREATE INDEX events_too_large ON events(attachment_state) WHERE attachment_state = 'too_large';`,
  // v12：自動整理（階段 (e) 第 4 步，ADR 0005）。每個來源一個整理狀態，意義同 classify_state：NULL 不需要
  // （既有來源一律 NULL，舊頁不自動整理）、pending 等待、done 完成、skipped 不整理（內容太少等，附原因）、blocked 重試用完。
  // organized 每次整理一列：寫了哪張卡片、刪了哪個收件匣頁面、新卡片（new）或併入（merge）、卡片摘要 JSON
  // （標題、分類、標籤、來源 Key：剛建立還沒被匯出的卡片也找得到）、併入時加的區塊 ID（復原用）；undone_at 是復原時間。
  `ALTER TABLE sources ADD COLUMN organize_state TEXT;
   ALTER TABLE sources ADD COLUMN organize_attempts INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE sources ADD COLUMN organize_next_at REAL NOT NULL DEFAULT 0;
   ALTER TABLE sources ADD COLUMN organize_reason TEXT;
   CREATE INDEX sources_organize ON sources(organize_state, organize_next_at);
   CREATE TABLE organized (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     source_key TEXT NOT NULL REFERENCES sources(key),
     card_page_id TEXT NOT NULL,
     inbox_page_id TEXT,
     action TEXT NOT NULL,
     card TEXT NOT NULL,
     added_blocks TEXT NOT NULL DEFAULT '[]',
     at REAL NOT NULL,
     undone_at REAL);
   CREATE INDEX organized_source ON organized(source_key);`,
  // v13：自動整理第 2 段。organize_input 是分類當下的整理素材（JSON：網址讀到的內容、逐字稿、分類結果），
  // 整理不必重新抓網頁；整理完成或略過時清掉。organized.notice_state 是「標了其他」的通知：
  // NULL 不需要、pending 等待、sending 送出中、sent 已送、failed 送出失敗（不重送，避免重複）。
  `ALTER TABLE sources ADD COLUMN organize_input TEXT;
   ALTER TABLE organized ADD COLUMN notice_state TEXT;`,
  // v14（#115）：網域黑名單與讀網頁失敗的原因。domains 記每個網域連續幾次明確拒絕（refusals）、
  // 最近一次的狀態碼與列入黑名單的時間（blocked_at，NULL 表示不在黑名單）。sources.fetch_retries 是暫時性錯誤
  // 已重試幾次，fetch_problem 是最近一次讀網頁失敗的原因（JSON，回覆用來說明）。
  `CREATE TABLE domains (
     host TEXT PRIMARY KEY,
     refusals INTEGER NOT NULL DEFAULT 0,
     last_status INTEGER,
     blocked_at REAL,
     updated_at REAL NOT NULL DEFAULT 0);
   ALTER TABLE sources ADD COLUMN fetch_retries INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE sources ADD COLUMN fetch_problem TEXT;`,
  // v15（#143）：網域白名單。預設的平台寫在程式裡（src/inbox/domains.ts 的 DEFAULT_ALLOWED），
  // 這張表只記使用者的增減：removed = 0 使用者加入、1 使用者移出（預設的平台被移出後要記住，下次部署不會加回來）。
  `CREATE TABLE allowed_domains (
     host TEXT PRIMARY KEY,
     removed INTEGER NOT NULL DEFAULT 0,
     updated_at REAL NOT NULL DEFAULT 0);`,
  // v16（#30 之後，2026-12-04 使用者同意）：/audit 分批。每次 /audit 一筆 audit_runs（VaultDO 排名的 job 與統計），
  // 每 20 張候選一筆 audit_batches：state 為 waiting 等 Claude 判斷、judged 判斷好還沒給使用者看、shown 顯示中、
  // applying 套用中（todo 是還沒套用的編號，results 是已處理的結果；中斷後接著做）、applied、cancelled、skipped（換到下一批沒套用）。
  // message_id 是顯示這批的回覆（第一批是 /audit 那則，之後每批一則新訊息）；view 是上次排入的畫面，settled = 1 之後不再變。
  // audit_judged 是每張卡片 Claude 判斷的結果（文字雜湊與分類標籤沒變就沿用，不再花錢判斷）。
  `CREATE TABLE audit_runs (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     message_id TEXT NOT NULL,
     job TEXT,
     phase TEXT NOT NULL DEFAULT 'ranking',
     cards INTEGER NOT NULL DEFAULT 0,
     vectors INTEGER NOT NULL DEFAULT 0,
     judged INTEGER NOT NULL DEFAULT 0,
     total INTEGER NOT NULL DEFAULT 0,
     at REAL NOT NULL DEFAULT 0);
   CREATE TABLE audit_batches (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     run INTEGER NOT NULL,
     seq INTEGER NOT NULL,
     message_id TEXT,
     state TEXT NOT NULL DEFAULT 'waiting',
     candidates TEXT,
     changes TEXT,
     note TEXT,
     results TEXT NOT NULL DEFAULT '[]',
     todo TEXT NOT NULL DEFAULT '[]',
     apply_reply TEXT,
     advanced INTEGER NOT NULL DEFAULT 0,
     marked INTEGER NOT NULL DEFAULT 0,
     view TEXT,
     settled INTEGER NOT NULL DEFAULT 0,
     shown_at REAL NOT NULL DEFAULT 0);
   CREATE UNIQUE INDEX audit_batches_seq ON audit_batches(run, seq);
   CREATE INDEX audit_batches_open ON audit_batches(settled);
   CREATE INDEX audit_batches_state ON audit_batches(state);
   CREATE INDEX audit_batches_message ON audit_batches(message_id);
   CREATE TABLE audit_judged (page_id TEXT PRIMARY KEY, key TEXT NOT NULL, change TEXT, at REAL NOT NULL);`,
  // v17（2026-12-05 使用者回報）：套用後的分類標籤記到 VaultDO 成功了幾筆（results 裡 applied 的筆數）；
  // 記錄失敗時留著重試，不會遺失（否則匯出後卡片又出現，要使用者再審一次）。
  "ALTER TABLE audit_batches ADD COLUMN applied_marked INTEGER NOT NULL DEFAULT 0;",
  // v18（2026-12-08 使用者回報）：首次發送結果不明（review）的回覆，整批完成後自動另發一則最終結果，只補發一次；
  // recovered = 1 表示已經補發過（或 /retry 重送過），再不明就留給人工檢查。
  "ALTER TABLE replies ADD COLUMN recovered INTEGER NOT NULL DEFAULT 0;",
  // v19（ADR 0007 補充，2026-12-09 使用者同意）：自動稽核。auto = 1 的稽核不發聊天訊息，判斷好直接套用；
  // 跑完時 notice 記通知的狀態（pending、sending、sent、failed；沒有改任何卡片是 none），notice_id 是通知的訊息；
  // 按「全部復原」後 undo 是 pending，做完是 done（有失敗時回到 NULL，可以再按一次），undo_results 是每張的結果。
  `ALTER TABLE audit_runs ADD COLUMN auto INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE audit_runs ADD COLUMN notice TEXT;
   ALTER TABLE audit_runs ADD COLUMN notice_id INTEGER;
   ALTER TABLE audit_runs ADD COLUMN undo TEXT;
   ALTER TABLE audit_runs ADD COLUMN undo_results TEXT NOT NULL DEFAULT '[]';`,
  // v20（#52，2026-12-09 使用者決定）：管理畫面改的設定（不用部署）。key 是部署設定的變數名稱，value 是在畫面上改的值，
  // env 是改的時候部署設定的值：部署設定之後改了（和 env 不同）就用部署設定（最後改的生效）。
  "CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, env TEXT NOT NULL, at REAL NOT NULL);",
  // v21（#133 第 2 步，2026-12-10 使用者決定）：分類樹的版本。每改一次存一份完整的分類樹（data 是 JSON），最新的就是目前使用的；
  // 沒有任何一筆時用程式裡的預設值。source 是誰改的（admin、agent 等），at 是時間（毫秒）。
  `CREATE TABLE taxonomy_versions (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     data TEXT NOT NULL,
     source TEXT NOT NULL,
     at REAL NOT NULL);`,
  // v22（#133 第 2c 步，2026-12-10 使用者同意）：分類樹的改名、合併、刪除在背景逐頁改 Notion（src/inbox/taxonomy-jobs.ts）。
  // taxonomy_jobs 一次修改一列：edit、relabel、undo 是 JSON；added 是這次在 Notion 新增的選項（復原時移除）；phase 是階段；
  // cursor 是找頁面查到哪裡；rounds 是改了幾輪；notice 是通知的狀態，notice_id 是通知的訊息；undo_saved 是復原時分類樹改回去了沒；
  // message 是不能復原的原因。taxonomy_job_pages 是要改的頁面：before、after 是改之前與之後的分類與標籤（JSON），
  // state 是改的結果，undo_state 是復原的結果。時間（at、finished_at）是秒。
  `CREATE TABLE taxonomy_jobs (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     edit TEXT NOT NULL,
     relabel TEXT NOT NULL,
     undo TEXT NOT NULL,
     added TEXT NOT NULL DEFAULT '[]',
     phase TEXT NOT NULL,
     cursor TEXT,
     rounds INTEGER NOT NULL DEFAULT 0,
     source TEXT NOT NULL,
     at REAL NOT NULL,
     finished_at REAL,
     notice TEXT,
     notice_id INTEGER,
     undo_saved INTEGER NOT NULL DEFAULT 0,
     message TEXT);
   CREATE INDEX taxonomy_jobs_phase ON taxonomy_jobs(phase);
   CREATE TABLE taxonomy_job_pages (
     job INTEGER NOT NULL,
     db TEXT NOT NULL,
     page_id TEXT NOT NULL,
     before TEXT,
     after TEXT,
     state TEXT NOT NULL,
     undo_state TEXT,
     PRIMARY KEY (job, page_id));`,
  // v23（#133 第 2d 步，2026-12-10 使用者同意 Q24～Q30）：跟上使用者在 Notion 畫面裡改的選項名稱（src/inbox/taxonomy-sync.ts）。
  // taxonomy_options 是上次檢查時各欄位的選項（db 是 inbox 或 cards，property 是「分類」或「標籤」）：改名時選項 ID 不變，
  // 用 ID 對出新名稱。taxonomy_jobs.scope 是跟上改名的工作只改哪一個資料庫（使用者自己的修改是 NULL＝兩個都改）。
  `CREATE TABLE taxonomy_options (
     db TEXT NOT NULL,
     property TEXT NOT NULL,
     option_id TEXT NOT NULL,
     name TEXT NOT NULL,
     PRIMARY KEY (db, property, option_id));
   ALTER TABLE taxonomy_jobs ADD COLUMN scope TEXT;`,
  // v24（#133 第 5 步，2026-12-11 使用者同意 Q38～Q44）：線上分類與整理時模型建議新增的分類或標籤（src/inbox/taxonomy-suggest.ts）。
  // taxonomy_suggestions 一筆是一個建議（field 是 category 或 tag，key 是比對用的名稱）；state：open 累積中（到門檻後等通知）、
  // notified 已通知、adopting／merging 按了按鈕等背景處理、added 已新增、cancelled 已取消。同一個名稱同時只有一筆還沒結束的。
  // merge 是門檻到時挑的合併候選（JSON {name, into}，'none' 是找不到）；view 是通知目前顯示的畫面（main 或 confirm 合併確認）；
  // notice 是通知要不要送或改（pending、sending、sent、failed）。taxonomy_suggestion_items 是累積到的頁面
  // （分類是收件匣頁面與來源，標籤是卡片），from_label 是當時的分類。taxonomy_job_pages.expect 是採用建議時那一頁原本的分類
  // （還是這個分類才改，之後被改過的不動）。
  `CREATE TABLE taxonomy_suggestions (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     field TEXT NOT NULL,
     key TEXT NOT NULL,
     name TEXT NOT NULL,
     hint TEXT NOT NULL DEFAULT '',
     reason TEXT NOT NULL DEFAULT '',
     state TEXT NOT NULL DEFAULT 'open',
     merge TEXT,
     view TEXT NOT NULL DEFAULT 'main',
     notice TEXT,
     notice_id INTEGER,
     job INTEGER,
     message TEXT,
     at REAL NOT NULL,
     notified_at REAL,
     closed_at REAL);
   CREATE UNIQUE INDEX taxonomy_suggestions_live ON taxonomy_suggestions (field, key) WHERE state NOT IN ('added', 'cancelled');
   CREATE TABLE taxonomy_suggestion_items (
     suggestion INTEGER NOT NULL,
     page_id TEXT NOT NULL,
     source_key TEXT,
     title TEXT NOT NULL,
     from_label TEXT NOT NULL,
     at REAL NOT NULL,
     PRIMARY KEY (suggestion, page_id));
   ALTER TABLE taxonomy_job_pages ADD COLUMN expect TEXT;`,
  // v25（#133 第 4 步）：本機 Agent 經遠端 MCP 連線與提出修改。
  // mcp_logins：OAuth 登入頁等使用者在 Telegram 按「允許」（secret 是登入頁查狀態用的隨機字串，id 放在按鈕上）。
  //   state：pending 等按、allowed 已允許、denied 已拒絕、used 已完成登入、failed 通知送不出；過期由程式依 at 判斷。
//   notice：按下之後要把通知改成結果（pending、sending、sent、failed）。
  // agent_proposals：Agent 提出的分類樹修改（edit 是 TaxonomyEdit 的 JSON），使用者同意才套用。
  //   state：pending 等同意、approved 按了同意等背景套用、applied 已套用、rejected 已拒絕、failed 套用失敗（message 是原因）。
  //   notice 同 taxonomy_suggestions：pending 要送或改通知、sending、sent、failed。
  `CREATE TABLE mcp_logins (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     secret TEXT NOT NULL UNIQUE,
     code TEXT NOT NULL,
     client TEXT NOT NULL,
     host TEXT NOT NULL,
     loopback INTEGER NOT NULL DEFAULT 0,
     state TEXT NOT NULL DEFAULT 'pending',
     notice TEXT,
     notice_id INTEGER,
     at REAL NOT NULL,
     closed_at REAL);
   CREATE TABLE agent_proposals (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     edit TEXT NOT NULL,
     reason TEXT NOT NULL DEFAULT '',
     client TEXT NOT NULL DEFAULT '',
     state TEXT NOT NULL DEFAULT 'pending',
     message TEXT,
     notice TEXT,
     notice_id INTEGER,
     at REAL NOT NULL,
     closed_at REAL);`,
  // 看影片的獨立佇列（ADR 0009 Q53）：沒有字幕的 YouTube 影片先請 Gemini 看完，才交給分類（Claude 的通道）。
  // video_state：NULL 不用看、pending 排隊中、done 看完（video_notes 為 NULL 表示沒拿到重點，照說明與章節分類）。
  `ALTER TABLE sources ADD COLUMN video_state TEXT;
   ALTER TABLE sources ADD COLUMN video_url TEXT;
   ALTER TABLE sources ADD COLUMN video_next_at REAL NOT NULL DEFAULT 0;
   ALTER TABLE sources ADD COLUMN video_attempts INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE sources ADD COLUMN video_notes TEXT;`,
  // 「復原」先確認（#213）：undo_asked_at 是使用者按了「復原」、回覆改成「確定復原」「取消」的時間；NULL 是沒在詢問。
  `ALTER TABLE organized ADD COLUMN undo_asked_at REAL;`,
  // /find 的翻頁（#260）：一次搜尋保留的結果（cards 是 SimilarCard 陣列的 JSON），page 是目前顯示第幾頁（從 0 起算）。
  // 按「上一頁」「下一頁」只讀這裡，不再搜尋；超過保留期（DATA_RETENTION_SECONDS）刪除，按鈕改成請使用者重新搜尋。
  `CREATE TABLE find_results (
     message_id TEXT PRIMARY KEY,
     query TEXT NOT NULL,
     cards TEXT NOT NULL,
     page INTEGER NOT NULL DEFAULT 0,
     at REAL NOT NULL);`,
  // 卡片存好就立刻更新（#266，src/inbox/card-sync.ts）：整理或復原改了哪張卡片、VaultDO 更新到哪了；都好了就刪掉。
  // keyword_only：那次 /find 只用關鍵字找（Workers AI 不能用），翻頁時說明相同。
  `CREATE TABLE card_syncs (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     organized INTEGER NOT NULL,
     card_page_id TEXT NOT NULL,
     gone INTEGER NOT NULL DEFAULT 0,
     state TEXT NOT NULL DEFAULT 'queued',
     deadline REAL NOT NULL,
     missing TEXT NOT NULL DEFAULT '[]');
   CREATE INDEX card_syncs_organized ON card_syncs(organized);
   ALTER TABLE find_results ADD COLUMN keyword_only INTEGER NOT NULL DEFAULT 0;`,
  // hide_notion：那次 /find 的設定「/find 顯示 Notion 網址」關著（#267）；跟著結果存，之後改設定，翻頁的寫法才一致。
  "ALTER TABLE find_results ADD COLUMN hide_notion INTEGER NOT NULL DEFAULT 0;",
  // 直接寫入（#308）：已經寫進 Notion、還沒交給 VaultDO 的卡片修改（op 是 core/card-write.ts 的 CardOp）。
  "CREATE TABLE card_writes (seq INTEGER PRIMARY KEY, card_page_id TEXT NOT NULL, op TEXT NOT NULL);",
  // 例行檢查與更新回覆不再讀全部來源或整理紀錄（2026-12-23）：排隊看影片的來源、要送的通知（兩個都是部分索引，
  // 大多數的列不在裡面，寫入幾乎不變），以及依卡片找整理紀錄（併入的標題、復原）。
  `CREATE INDEX sources_video ON sources(video_next_at) WHERE video_state = 'pending';
   CREATE INDEX organized_notice ON organized(notice_state) WHERE notice_state IS NOT NULL;
   CREATE INDEX organized_card ON organized(card_page_id, id);`,
];

/**
 * 套用還沒套用的 migration，回傳資料庫的 schema 版本。
 * 資料庫比程式碼新（回退到舊版本，docs/runbooks/rollback.md）時只記警告、照常運作：
 * 所以每個 migration 都必須「只增不改」（新表、索引、可為 NULL 或有預設值的欄位），舊程式碼才讀寫得了。
 */
export function migrate(storage: { sql: Pick<SqlStorage, "exec">; transactionSync: (work: () => void) => void }): number {
  storage.sql.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  const row = storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'").toArray()[0];
  const current = row ? Number(row.value) : 0;
  if (!Number.isSafeInteger(current) || current < 0) throw new Error("unsupported_schema_version");
  if (current > MIGRATIONS.length) {
    log("WARN", "schema_newer_than_code", { schema: current, code: MIGRATIONS.length });
    return current;
  }
  for (let version = current; version < MIGRATIONS.length; version++) {
    storage.transactionSync(() => {
      storage.sql.exec(MIGRATIONS[version]);
      storage.sql.exec(
        "INSERT INTO meta (key, value) VALUES ('schema_version', ?) " +
          "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        String(version + 1),
      );
    });
  }
  return MIGRATIONS.length;
}
