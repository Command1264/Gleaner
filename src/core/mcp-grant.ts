// 遠端 MCP 的授權（grant）保險（2026-12-13 使用者同意）。不用 Node 專屬 API。
// 2026-12-11 有一次登入後，授權在約 1 小時內從 KV 消失，期間沒有任何撤銷或換 token 的請求（Workers Logs）。
// 最可能的原因：OAuth 套件登入時先寫一筆 10 分鐘的暫時授權，1～2 秒後換 token 再寫 30 天的版本，
// KV 卻留下前一筆。所以換 token 後約 2 分鐘檢查一次：只有期限錯就改回來；資料是暫時版本或已經不見時救不回來
// （換 token 的結果只在那次回應裡），請使用者重新登入。

/** grant 的 userId：Gleaner 只有一位使用者。 */
export const OWNER = "owner";
/** 換 token 後幾秒檢查（KV 讀取快取最多 60 秒，要等它過去）。 */
export const GRANT_CHECK_DELAY = 120;
/** 一次最多記幾個待檢查的授權（登入次數本來就有上限）。 */
export const MAX_GRANT_CHECKS = 20;

/** OAuth 套件的授權碼、access token、refresh token 都是「userId:grantId:隨機字串」：取出 grantId。 */
export function grantIdOf(token: unknown): string | null {
  if (typeof token !== "string") return null;
  const parts = token.split(":");
  return parts.length === 3 && parts[0] === OWNER && /^[A-Za-z0-9_-]{1,64}$/u.test(parts[1]!) ? parts[1]! : null;
}

/** 記進 log 的授權代號：只取前 4 個字元，足以對照同一筆，不暴露完整 ID。 */
export const grantTag = (grantId: string | null): string => (grantId ? grantId.slice(0, 4) : "");

export const grantKey = (grantId: string): string => `grant:${OWNER}:${grantId}`;

export type GrantVerdict =
  | { state: "ok" }
  /** 資料是換過 token 的正式版本，但 KV 的期限比應有的短：用 expiration 重寫（null 是不設期限）。 */
  | { state: "fix"; expiration: number | null }
  /** 授權已經不見，或還是登入時的暫時版本：救不回來，請使用者重新登入。client 是程式名稱（讀得到時）。 */
  | { state: "lost"; client: string };

/**
 * 判斷一筆授權的狀態。raw 是 KV 裡的 JSON（不見時 null），expiration 是 KV 列出的到期時間（秒，沒有期限時 undefined）。
 * 正式版本的期限照 OAuth 套件的寫法：有 expiresAt 時是 max(expiresAt, now + 65)，沒有時不設期限。
 */
export function checkGrant(raw: string | null, expiration: number | undefined, now: number): GrantVerdict {
  if (raw === null) return { state: "lost", client: "" };
  let grant: { authCodeWrappedKey?: unknown; expiresAt?: unknown; metadata?: { client?: unknown } };
  try {
    grant = JSON.parse(raw) as typeof grant;
  } catch {
    return { state: "lost", client: "" };
  }
  const client = typeof grant.metadata?.client === "string" ? grant.metadata.client.slice(0, 60) : "";
  // 還留著授權碼的金鑰：換 token 的結果沒有存下來（暫時版本），refresh token 對不上。
  // 換 token 時 OAuth 套件只刪 authCodeWrappedKey，authCodeId 會留著，不能用它判斷（2026-12-13 實測誤報）。
  if (grant.authCodeWrappedKey) return { state: "lost", client };
  const want = typeof grant.expiresAt === "number" ? Math.max(grant.expiresAt, now + 65) : null;
  // 比應有的期限短 1 小時以上才改（應有的期限是 30 天，暫時版本只有 10 分鐘）。
  if (expiration !== undefined && (want === null || expiration < want - 3600)) return { state: "fix", expiration: want };
  return { state: "ok" };
}
