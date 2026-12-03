// 來源的 Key：正規化網址的 SHA-256（小寫十六進位）。
// 必須與舊原型（node:crypto createHash('sha256')）完全相同，才能用 Key 找到 Notion 上既有的頁面。
const encoder = new TextEncoder();

export async function sourceKey(canonical: unknown): Promise<string> {
  if (typeof canonical !== 'string' || canonical === '') throw new TypeError('canonical_required');
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(canonical));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}
