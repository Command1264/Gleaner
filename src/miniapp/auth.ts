// 管理畫面（Telegram Mini App，#52）的身分驗證：檢查 Telegram.WebApp.initData 的簽章，只接受擁有者。
// 做法依 Telegram 官方文件「Validating data received via the Mini App」（core.telegram.org/bots/webapps，2026-12-08 查證）：
//   secret_key = HMAC_SHA256(key = "WebAppData", data = Bot token)
//   data_check_string = 除了 hash 以外的欄位依名稱排序，寫成 key=value，以換行連接
//   hash = hex(HMAC_SHA256(key = secret_key, data = data_check_string))
// 文件沒寫清楚 signature 欄位（第三方驗證用）要不要放進 data_check_string，所以兩種都試；兩種都只有知道 Bot token 才算得出來。

/** initData 有效多久（秒）：每次打開 Mini App 都會拿到新的；畫面開著超過這段時間，重新整理會要求重開。 */
export const INIT_DATA_MAX_AGE_SECONDS = 86_400;
/** 允許的時鐘誤差（秒）：auth_date 比現在晚超過這個值就拒絕。 */
const CLOCK_SKEW_SECONDS = 300;
/** initData 長度上限（字元）：正常只有幾百字元，太長的直接拒絕，不做 HMAC。 */
const INIT_DATA_MAX_LENGTH = 8_192;

export type InitDataResult =
  | { ok: true; userId: number; authDate: number }
  | { ok: false; reason: "missing" | "malformed" | "bad_signature" | "expired" | "not_owner" };

const encoder = new TextEncoder();

async function hmac(key: Uint8Array | string, data: string): Promise<Uint8Array> {
  const raw = typeof key === "string" ? encoder.encode(key) : key;
  const cryptoKey = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(data)));
}

const hex = (bytes: Uint8Array): string => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

/** 長度相同時逐字比較全部字元，不因第一個不同的字元提早結束。 */
function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const checkString = (fields: Array<[string, string]>, skip: Set<string>): string =>
  fields.filter(([k]) => !skip.has(k)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${k}=${v}`).join("\n");

/**
 * 驗證 initData。botToken 與 owner 是 Worker 的設定；now 是現在時間（秒）。
 * 簽章正確、沒過期、而且 user.id 是擁有者才回 ok。錯誤原因只給呼叫端記 log，不回給畫面細節。
 */
export async function verifyInitData(initData: string | null, botToken: string, owner: number | null, now: number):
  Promise<InitDataResult> {
  if (!initData || !botToken || owner === null) return { ok: false, reason: "missing" };
  if (initData.length > INIT_DATA_MAX_LENGTH) return { ok: false, reason: "malformed" };
  let fields: Array<[string, string]>;
  try {
    fields = [...new URLSearchParams(initData).entries()];
  } catch {
    return { ok: false, reason: "malformed" };
  }
  const names = new Set(fields.map(([k]) => k));
  // 同一個欄位出現兩次就不是 Telegram 產生的。
  if (names.size !== fields.length) return { ok: false, reason: "malformed" };
  const hash = fields.find(([k]) => k === "hash")?.[1] ?? "";
  if (!/^[0-9a-f]{64}$/u.test(hash)) return { ok: false, reason: "malformed" };
  const secret = await hmac("WebAppData", botToken);
  const candidates = [checkString(fields, new Set(["hash"]))];
  if (names.has("signature")) candidates.push(checkString(fields, new Set(["hash", "signature"])));
  let valid = false;
  for (const text of candidates) if (sameText(hex(await hmac(secret, text)), hash)) valid = true;
  if (!valid) return { ok: false, reason: "bad_signature" };
  const authDate = Number(fields.find(([k]) => k === "auth_date")?.[1]);
  if (!Number.isSafeInteger(authDate) || authDate <= 0) return { ok: false, reason: "malformed" };
  if (authDate > now + CLOCK_SKEW_SECONDS || now - authDate > INIT_DATA_MAX_AGE_SECONDS) return { ok: false, reason: "expired" };
  let userId: unknown;
  try {
    userId = (JSON.parse(fields.find(([k]) => k === "user")?.[1] ?? "null") as { id?: unknown } | null)?.id;
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (userId !== owner) return { ok: false, reason: "not_owner" };
  return { ok: true, userId: owner, authDate };
}
