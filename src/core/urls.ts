// 移植自 prototype/node-inbox/src/urls.mjs；2026-12-03 起 Instagram 的 Reel 與貼文另外統一成代碼（instagramIdentity）。
const TRACKING = new Set(['fbclid', 'gclid', 'dclid', 'msclkid']);

/**
 * Instagram 的 Reel 與貼文只看代碼（2026-12-03）：每次分享 Instagram 都會加不同的查詢參數（igsh、avpt、dmpr…），
 * 同一支 Reel 也有 /reel/、/reels/、/tv/、/帳號/reel/ 幾種寫法；不統一的話同一支影片會變成不同來源（另開一頁、不併入卡片）。
 * 回傳 https://www.instagram.com/reel/<代碼>/ 或 /p/<代碼>/；不是 Reel 或貼文時回傳 null（照一般規則）。
 */
function instagramIdentity(parsed: URL): string | null {
  if (!/^(?:www\.|m\.)?instagram\.com$/iu.test(parsed.hostname)) return null;
  const match = /^\/(?:[\w.]+\/)?(reel|reels|tv|p)\/([A-Za-z0-9_-]+)\/?$/u.exec(parsed.pathname);
  if (!match) return null;
  return `https://www.instagram.com/${match[1] === 'p' ? 'p' : 'reel'}/${match[2]}/`;
}

/** Identity intentionally preserves query order/encoding, fragments, path and scheme (except Instagram posts and Reels). */
export function canonicalize(raw: unknown): string | null {
  try {
    if (typeof raw !== 'string' || raw.length > 16000 || /[\s\u0000-\u001f]/u.test(raw)) return null;
    const parsed = new URL(raw);
    if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname || parsed.username || parsed.password) return null;
    const instagram = instagramIdentity(parsed);
    if (instagram) return instagram;
    // Only remove well-known ad parameters. Signed URLs must remain byte-for-byte intact.
    const signed = [...parsed.searchParams.keys()].some(k => /signature|^sig$|^token$|^x-amz-|^x-goog-|^expires$/i.test(k));
    if (!signed && parsed.search) {
      const kept = parsed.search.slice(1).split('&').filter(pair => {
        let key;
        try { key = decodeURIComponent(pair.split('=')[0].replaceAll('+', ' ')).toLowerCase(); }
        catch { return true; }
        return !key.startsWith('utm_') && !TRACKING.has(key);
      });
      parsed.search = kept.length ? `?${kept.join('&')}` : '';
    }
    return parsed.href;
  } catch { return null; }
}

function trimProse(value: string): string {
  let result = value.replace(/[。。，、；！？）》」』】〉,;!?'"<>]+$/gu, '');
  for (const [open, close] of [['(', ')'], ['[', ']'], ['{', '}']]) {
    while (result.endsWith(close) && result.split(close).length > result.split(open).length) result = result.slice(0, -1);
  }
  return result;
}

/** Telegram 訊息中和網址有關的欄位。 */
export interface UrlEntity { type: string; offset?: number; length?: number; url?: string }
export interface UrlMessage { text?: string; caption?: string; entities?: UrlEntity[]; caption_entities?: UrlEntity[] }

export function extractUrls(message: UrlMessage): string[] {
  const text = message.text ?? message.caption ?? '';
  const entities = message.entities ?? message.caption_entities ?? [];
  const candidates: unknown[] = [];
  const spans: Array<[number, number]> = [];
  for (const entity of entities) {
    if (entity.type === 'text_link') candidates.push(entity.url);
    if (entity.type === 'url' && entity.offset !== undefined && entity.length !== undefined
      && Number.isInteger(entity.offset) && Number.isInteger(entity.length)) {
      spans.push([entity.offset, entity.offset + entity.length]);
      // JS slices, like Telegram offsets, use UTF-16 code units.
      candidates.push(text.slice(entity.offset, entity.offset + entity.length));
    }
  }
  for (const match of text.matchAll(/https?:\/\/[^\s<>"「」『』【】]+/giu)) {
    if (!spans.some(([start, end]) => match.index >= start && match.index < end)) candidates.push(trimProse(match[0]));
  }
  return [...new Set(candidates.filter((url): url is string => typeof url === 'string' && Boolean(canonicalize(url))))];
}
