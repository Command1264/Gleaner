# Telegram polling cursor recovery

Telegram can choose a random update ID after at least a week without new updates.
An all-time maximum offset is therefore not a safe cursor.
Reference: https://core.telegram.org/bots/api#update

## Contract

- Every process starts polling with offset 0, regardless of legacy `meta.offset`.
- A validated, strictly ascending response batch is accepted in one SQLite transaction.
  Messages, source/event records, reply intents and the batch's last ID + 1 commit together.
  Unauthorized/unknown updates advance the batch cursor without retaining their content.
- Only after that commit may the next request acknowledge that batch with a nonzero offset.
  Offset is not compared against a historical maximum, and may decrease across generations.
- An empty successful response saves offset 0 and returns the next poll to queue-head discovery.
  API failure also resets the in-memory cursor to 0 before retrying.
- A nonzero cursor expires one hour after the prior request START, measured with both
  wall and monotonic clocks. Either clock moving backwards, an excessive duration,
  or a non-finite clock reading forces offset 0. This covers suspension both before
  acknowledgement and while a request is pending, without relying on message timestamps.
- Single-use in-memory request tokens reject stale/reused responses. The production
  runtime still requires the existing single-process lock and sequential polling.
- No negative offsets, `drop_pending_updates`, or destructive Telegram API calls are used.

## Persistence and migration

SQLite remains schema v2. No new tables, keys or required timestamp columns are added.
`meta.offset` now describes the last committed batch's next ID, or 0 after an empty batch;
it is diagnostic/checkpoint data, not an authoritative all-time high-water mark.
Startup never uses it to acknowledge Telegram updates. Back up the entire SQLite database
as before. A migration to webhooks/D1 must NOT use this offset to reject lower update IDs.
The old singleton `Inbox.ingest` helper retains monotonic compatibility semantics for
offline fixtures; the live runtime exclusively uses atomic `ingestBatch` via `PollCursor`.

## Crash and replay behavior

Failure before a batch commit rolls back the entire batch. Crash after commit but before
the next request may replay the batch at startup. Existing chat/message-ID deduplication
prevents extra events/reply intents. Existing Notion uncertain-write reconciliation and
single-reply delivery rules are unchanged. A current request may legitimately return
lower IDs when Telegram falls back to queue head for an out-of-range offset. Its complete,
strictly ascending batch becomes the new cursor. Stale request tokens and internally
out-of-order batches are rejected; a delayed singleton is not a reset signal.

Tests use temporary SQLite files and mock Telegram queues only, including a 253-update
backlog, lower/higher random sequences, missing legacy timestamps, stale responses,
transaction failures, restart, unauthorized updates, both clocks and suspended requests.
Run `npm test` for the full offline suite.

## Limits

This does not recover updates Telegram has already expired (normally after 24 hours),
or updates acknowledged by another consumer or the old software before this fix.
The one-hour expiry is deliberately far below Telegram's one-week reset interval and
assumes normal Telegram retention/order semantics. It cannot defend against arbitrary
simultaneous clock corruption or an external consumer. Restart replay may repeat reads,
but does not intentionally duplicate writes. This change alone is not live deployment.


## 本機套用驗證

2026-11-09 16:47 UTC：修正已套用至既有 Windows 測試 Bot。先正常停止（退出碼 0）、一致備份並逐表核對，再恢復既有排程。新程序 PID 41488、排程 Running，真實輪詢完成後 checkpoint 為 0；messages/events/sources/replies 等內容與備份一致，4 個 Notion 事件仍全為 done，未補送舊回覆，SQLite quick_check 為 ok。完整 npm test 108/108 通過。沒有等待真實一週來測試，長期閒置、休眠及編號重置均用模擬時鐘與佇列驗證。尚未部署 Cloudflare 或傳送資料／憑證至新服務。
