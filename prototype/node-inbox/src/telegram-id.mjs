import { mkdirSync, readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { Telegram, ApiError } from './api.mjs';
import { withLock } from './runtime.mjs';

const MAX_AGE_SECONDS = 15 * 60;
const CLOCK_SKEW_SECONDS = 30;

// This is identification assistance, never enrollment. No update offset, user
// content, ID, or token is persisted. The caller must verify the returned ID.
export function findOwnerId(updates, challenge, issuedAt, currentTime) {
  if (!Array.isArray(updates)) throw new Error('invalid_response');
  if (currentTime - issuedAt > MAX_AGE_SECONDS || currentTime < issuedAt - CLOCK_SKEW_SECONDS) {
    throw new Error('challenge_expired');
  }
  const ids = new Set();
  for (const update of updates) {
    const message = update?.message;
    if (!message || message.text !== challenge || message.chat?.type !== 'private') continue;
    // Accept only a new, directly typed message from a human in their own DM.
    if (message.forward_origin || message.forward_date || message.forward_from ||
        message.forward_from_chat || message.forward_sender_name || message.sender_chat || message.via_bot) continue;
    const id = message.from?.id;
    if (!Number.isSafeInteger(id) || id <= 0 || message.from.is_bot !== false || message.chat.id !== id) continue;
    if (!Number.isSafeInteger(message.date) || message.date < issuedAt - CLOCK_SKEW_SECONDS ||
        message.date > currentTime + CLOCK_SKEW_SECONDS) continue;
    ids.add(id);
  }
  if (ids.size > 1) throw new Error('ambiguous_sender');
  if (!ids.size) throw new Error(updates.length >= 100 ? 'backlog_limit' : 'id_not_found');
  return [...ids][0];
}

// Tests inject fake prompts, .env paths, and a mock fetcher. Merely importing
// this module never reads .env and never connects to Telegram or Notion.
export async function discoverId({ ask, output = console.log, envFile = resolve('.env'),
  env = process.env, fetcher = fetch, now = () => Date.now(), random = randomBytes,
  signal = new AbortController().signal }) {
  signal.throwIfAborted();
  const answer = await ask('請先停止所有使用同一 Bot 的程式（包含其他電腦或服務）。\n這項查詢可能與其他收訊程式衝突；本工具不能確認其他電腦的狀態。\n確認都已停止後輸入 STOPPED，其他輸入取消：');
  signal.throwIfAborted();
  if (answer.trim() !== 'STOPPED') return null;

  let saved;
  try { saved = parseEnv(readFileSync(envFile, 'utf8')); }
  catch { throw new Error('env_unreadable'); }
  // Match Node --env-file behavior: existing environment variables take priority.
  const token = env.TELEGRAM_BOT_TOKEN ?? saved.TELEGRAM_BOT_TOKEN;
  if (!token?.trim()) throw new Error('missing_telegram_token');
  const dbPath = resolve(dirname(envFile), env.DB_PATH ?? saved.DB_PATH ?? './data/inbox.sqlite');
  mkdirSync(dirname(dbPath), { recursive: true });
  return withLock(dbPath + '.lock', async () => {
    const challenge = 'ID-' + random(16).toString('hex');
    const issuedAt = Math.floor(now() / 1000);
    const sent = await ask(`請用自己的 Telegram 帳號，在自己的 Bot 私聊直接傳送以下整行文字：\n\n${challenge}\n\n請勿轉傳或把這段文字交給別人。Bot 沒回覆是正常的。\n傳好後按 Enter 繼續，其他輸入取消（15 分鐘內有效）：`);
    signal.throwIfAborted();
    if (sent.trim()) return null;
    if (Math.floor(now() / 1000) - issuedAt > MAX_AGE_SECONDS) throw new Error('challenge_expired');

    const telegram = new Telegram(token, fetcher);
    const hook = await telegram.call('getWebhookInfo');
    signal.throwIfAborted();
    if (typeof hook?.url !== 'string') throw new Error('invalid_response');
    if (hook.url) throw new Error('webhook_exists');
    // Exactly one queue read. Never set offset (including negative offsets),
    // allowed_updates, or drop_pending_updates; never delete a webhook. Omitting
    // offset does not confirm queued updates, but still can conflict with another
    // consumer. Local locking is not a guarantee about remote consumers.
    const updates = await telegram.call('getUpdates', { timeout: 0, limit: 100 });
    signal.throwIfAborted();
    const id = findOwnerId(updates, challenge, issuedAt, Math.floor(now() / 1000));
    output(String(id));
    return id;
  });
}

const ERRORS = {
  env_unreadable: '無法讀取專案的 .env。請確認檔名不是 .env.txt，並在專案資料夾執行。',
  missing_telegram_token: '.env 尚未填入 TELEGRAM_BOT_TOKEN。請只在本機設定檔填入，不要貼進聊天。',
  already_running_or_stale_lock: '本機 Bot 可能正在執行，或留有鎖定檔。請先停止程式；不要直接刪除鎖定檔。',
  webhook_exists: '這個 Bot 已設定 webhook。本工具不會刪除或變更它，請先確認原有服務。',
  id_not_found: '找不到剛才的辨識訊息。請確認傳給 .env 對應的 Bot、使用私聊且文字完全相同，再重新執行。',
  backlog_limit: '前 100 筆待處理更新中沒有辨識訊息。本工具不會跳過或刪除舊訊息，請先檢查原有收訊服務。',
  ambiguous_sender: '有不同帳號傳送同一辨識文字，無法確認身分。請重新執行，勿分享辨識文字。',
  challenge_expired: '辨識文字已過期或電腦時間異常。請檢查時間並重新執行。',
  invalid_response: 'Telegram 回應格式不符，已停止；沒有顯示回應內容。',
  network: 'Telegram 連線失敗，已停止。請檢查網路後再試。',
  interactive_terminal_required: '請在專案資料夾的互動式 PowerShell 視窗執行 npm run telegram-id。',
};

export function safeError(error) {
  if (error?.name === 'AbortError') return '已取消。';
  if (error instanceof ApiError && error.status === 409) return 'Telegram 回報收訊衝突，已停止。請確認沒有其他程式使用同一 Bot。';
  if (error instanceof ApiError && [401, 403].includes(error.status)) return 'Telegram 驗證失敗。請在本機檢查 Bot token，不要貼出 token 或原始錯誤。';
  if (error instanceof ApiError && error.status === 429) return 'Telegram 暫時限制請求，已停止，沒有自動重試。請稍後再試。';
  return ERRORS[error instanceof ApiError ? error.code : error?.message] ?? '查詢失敗，已停止；不會顯示 token、訊息內容或原始錯誤。';
}

async function main() {
  let reader;
  const stop = new AbortController();
  const onStop = () => stop.abort();
  try {
    if (!process.stdin.isTTY || !process.stderr.isTTY) throw new Error('interactive_terminal_required');
    reader = createInterface({ input: process.stdin, output: process.stderr });
    reader.on('SIGINT', onStop);
    process.once('SIGTERM', onStop);
    await discoverId({ ask: text => reader.question(text, { signal: stop.signal }), signal: stop.signal });
  } catch (error) {
    console.error(safeError(error));
    process.exitCode = stop.signal.aborted ? 130 : 1;
  } finally {
    reader?.close();
    process.off('SIGTERM', onStop);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
