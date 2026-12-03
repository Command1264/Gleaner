# Roll back to an earlier version

**English** | [繁體中文](rollback.zh-TW.md)

If a new version has problems after a deploy (the bot does not reply, `/health` fails, the log keeps showing errors),
switch the Worker back to the last version that worked. A rollback changes only the code. The Durable Object data
(inbox, replies, usage, export state), R2 and the secrets stay the same.

Sources (checked 2026-11-30): Cloudflare
[Rollbacks](https://developers.cloudflare.com/workers/configuration/versions-and-deployments/rollbacks/),
[Wrangler Workers commands](https://developers.cloudflare.com/workers/wrangler/commands/workers/),
[PITR in the SQLite Storage API](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/).

## When you can roll back

- You can go back only to the 100 most recent uploaded versions. Versions older than 30 days may be deleted,
  and then you cannot go back to them.
- Cloudflare blocks the rollback if the Durable Object classes changed between the two versions
  (`migrations` in `wrangler.jsonc`), or if an R2 bucket bound by the target version no longer exists.
- Database schema: when the code finds a schema newer than itself, it logs the warning `schema_newer_than_code`
  and keeps working (`migrate` in `src/inbox-schema.ts`). So every migration must only add things: new tables,
  indexes, and columns that allow NULL or have a default. Never rename or drop a column or change what an existing
  column means. VaultDO always uses `IF NOT EXISTS`, so it is compatible already.
- Add-only keeps the schema compatible, but not the meaning of the data. Meta keys, status strings or tables written
  by a newer version are not read or updated by an older one; they stay at their old values during the rollback.
  When you deploy the newer version again, it must accept those stale values. Each PR description has a
  「回退注意」 (rollback notes) line.
- Notion columns: after you delete a column that an older version uses, you cannot go back to that version.
- The Chinese version also lists the specific versions of the author's deployment that must not be rolled back to,
  because of schema or Notion column changes. They do not apply to a new installation.

## Production version log

The author's production deployments, with notes on what to check before going back to each one, are listed in the
[「正式版本紀錄」 table of the Chinese version](rollback.zh-TW.md#正式版本紀錄). The table is maintained only in Chinese.
For your own deployment, use `-Versions` (step 1 below) to see your versions.

## Steps

Run these in the project root of any checkout where you ran `npm ci`. (AI agents: a rollback is a deploy,
so get the user's approval first, as AGENTS.md requires.)

1. List the recent versions and deployments, and note the version ID you want to go back to (the `Version ID` column;
   the version running now is the last entry of `deployments list`, at 100%).

   ```powershell
   pwsh -NoProfile -File scripts/deploy.ps1 -Versions
   ```

2. First add `-DryRun` to see the command it will run and check the version ID. Then remove `-DryRun` to roll back.
   Write the reason in `--message`; with `--message`, Wrangler does not ask for confirmation and the rollback
   takes effect at once.

   ```powershell
   pwsh -NoProfile -File scripts/deploy.ps1 -Rollback -Version <full version ID> --message "reason" -DryRun
   ```

   ```powershell
   pwsh -NoProfile -File scripts/deploy.ps1 -Rollback -Version <full version ID> --message "reason"
   ```

   Always give the full version ID (the `Version ID` from `-Versions`). The script does not guess "the previous version".

3. Check: `https://<Worker URL>/health` returns OK, and the bot replies to `/status` in Telegram within a few seconds.
   If the target version has deploy notices, the script tells the Worker after the rollback, and the bot silently sends
   「已回退到 … 建立的版本」 (rolled back to the version built at …) within a few seconds. Only the script sends this
   notice (the scheduled job does not detect rollbacks). If the script says the notice failed, you will not get it;
   trust the script output. Telegram retries failed webhooks for 24 hours, so messages sent during the rollback are not lost.

4. Record the version, the reason and the time in the related GitHub issue. Then fix the problem and deploy again.

## Last resort: Durable Object point-in-time recovery

Consider this only when a new version damaged the data itself. A SQLite-backed Durable Object can restore its
**whole** storage (SQL data and key-value) to any time in the last 30 days:
`ctx.storage.getBookmarkForTime(time)` gets a bookmark, `ctx.storage.onNextSessionRestoreBookmark(bookmark)`
schedules the restore, and `ctx.abort()` restarts the object. The return value is the bookmark from before the restore,
so you can restore back again.

- Gleaner has no entry point that calls these APIs yet. You would first add a protected admin entry point and deploy it.
- The restore drops every inbox and reply state after that time (Notion pages are not restored). Afterwards, use
  `/backfill` or fill in the gaps by hand.
- The official docs do not say whether the Workers Free plan supports this. The local development environment does not.
