import { resolve, dirname } from 'node:path';
import { mkdirSync } from 'node:fs';
import { Store } from './store.mjs';
import { Telegram, Notion, ApiError } from './api.mjs';
import { loadConfig, withLock, maintain, run } from './runtime.mjs';
import { readControl, requestStop, withManagedControl } from './lifecycle.mjs';

const [command = 'help', ...args] = process.argv.slice(2);
const allowed = new Set(['missing_TELEGRAM_BOT_TOKEN', 'missing_TELEGRAM_ALLOWED_USER_ID', 'missing_NOTION_TOKEN', 'missing_NOTION_DATA_SOURCE_ID',
  'invalid_owner', 'invalid_data_source_id', 'binding_mismatch', 'already_running_or_stale_lock', 'event_not_found', 'already_done',
  'requires_--confirm-absent_after_manual_notion_check', 'usage_status_export_retry_retry-replies', 'telegram_access_or_polling_conflict',
  'invalid_control', 'process_state_unknown']);

async function main() {
  if (command === 'help') { console.log('離線：node src/cli.mjs status | export <新檔案> | retry <項目ID> [--confirm-absent] | retry-replies\n連線（需先完成授權）：node --env-file=.env src/cli.mjs check | run'); return; }
  const path = resolve(process.env.DB_PATH ?? 'data/inbox.sqlite');
  if (command === 'stop') { console.log(JSON.stringify(requestStop(path))); return; }
  if (command === 'daemon-status') { console.log(JSON.stringify(readControl(path) ?? { state: 'not_running' })); return; }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  await withLock(path + '.lock', async () => {
    const store = new Store(path);
    try {
      if (!['run', 'run-managed', 'check'].includes(command)) { console.log(JSON.stringify(maintain(store, [command, ...args]), null, 2)); return; }
      if (command === 'run-managed') {
        await withManagedControl(path, async (signal, ready) => {
          const config = loadConfig();
          const tg = new Telegram(config.telegramToken);
          const notion = new Notion(config.notionToken, config.source);
          const bot = await tg.check();
          if (signal.aborted) return;
          store.bind({ bot, owner: config.owner, source: config.source });
          ready();
          await run(store, tg, notion, config.owner, signal);
        });
        return;
      }
      const config = loadConfig();
      const tg = new Telegram(config.telegramToken);
      const notion = new Notion(config.notionToken, config.source);
      const bot = await tg.check();
      store.bind({ bot, owner: config.owner, source: config.source });
      if (command === 'check') { await notion.check(); console.log('連線與欄位預檢通過；尚未建立 Notion 頁面，也未讀取 Telegram 待收訊息。'); return; }
      const stop = new AbortController();
      const onStop = () => stop.abort();
      process.once('SIGINT', onStop); process.once('SIGTERM', onStop);
      console.log('私人收件程式已啟動。按 Ctrl+C 停止；停止前會等待進行中的請求完成。');
      try { await run(store, tg, notion, config.owner, stop.signal); }
      finally { process.off('SIGINT', onStop); process.off('SIGTERM', onStop); }
    } finally { store.close(); }
  });
}

try { await main(); }
catch (error) {
  const code = error instanceof ApiError ? `${error.code} (HTTP ${error.status})` : allowed.has(error.message) ? error.message : 'local_operation_failed';
  console.error(`未完成：${code}。請參閱 README.zh-TW.md；不會輸出 token 或原始 API 錯誤。`);
  process.exitCode = 1;
}
