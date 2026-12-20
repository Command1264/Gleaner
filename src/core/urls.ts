// 移植自 prototype/node-inbox/src/urls.mjs；2026-12-03 起 Instagram、Threads、X 的貼文另外統一成代碼（*Identity），
// 並擴充追蹤參數清單。原則：只去掉確定不影響開啟的參數；不認得的參數一律保留。
/** 所有網站都去掉的追蹤參數（另加 utm_ 開頭的全部）。 */
const TRACKING = new Set([
  'fbclid', 'gclid', 'dclid', 'msclkid', 'gbraid', 'wbraid', 'yclid', 'twclid', 'ttclid', 'srsltid',
  'igsh', 'igshid', 'mc_cid', 'mc_eid', '_hsenc', '_hsmi', 'mkt_tok',
  'shem', // Google Discover 分享時加在任何網站的網址後面
]);
/** 只在特定網站去掉的追蹤參數：同名參數在其他網站可能有意義（例如 si）。 */
const HOST_TRACKING: Array<[RegExp, Set<string>]> = [
  [/^(?:(?:www|m|music)\.)?youtube\.com$|^youtu\.be$/iu,
    new Set(['si', 'pp', 'feature', 'ab_channel', 'embeds_referring_euri', 'embeds_referring_origin', 'source_ve_path', 'drli'])],
  [/^(?:(?:www|m|web|mbasic)\.)?facebook\.com$|^fb\.watch$/iu,
    new Set(['rdid', 'share_url', 'mibextid', 'sfnsn', '__cft__[0]', '__tn__', 'ref'])],
  // 2026-12-21 使用者實測：去掉後打開的頁面相同（GitHub 的 ref 是從哪個網站點過來；只限 github.com，API 的 ref 是分支）。
  [/^github\.com$/iu, new Set(['ref'])],
  [/^(?:[\w-]+\.)*ettoday\.net$/iu, new Set(['ref', 'from'])],
];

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

/**
 * Threads 貼文只看帳號與代碼（2026-12-03）：分享時會加 xmt、slof，從 Google Discover 來的還有 shem 與網址後面的標題文字。
 * 回傳 https://www.threads.com/@帳號/post/<代碼>；不是貼文時回傳 null。
 */
function threadsIdentity(parsed: URL): string | null {
  if (!/^(?:www\.)?threads\.(?:net|com)$/iu.test(parsed.hostname)) return null;
  const match = /^\/@([\w.]+)\/post\/([A-Za-z0-9_-]+)(?:\/[^/]*)?\/?$/u.exec(parsed.pathname);
  return match ? `https://www.threads.com/@${match[1]}/post/${match[2]}` : null;
}

/**
 * X 的貼文只看帳號與 ID（2026-12-03）：分享時會加 a、s、t；twitter.com 會轉到 x.com，統一成 x.com。
 * 回傳 https://x.com/帳號/status/<ID>；不是貼文時回傳 null。
 */
function xIdentity(parsed: URL): string | null {
  if (!/^(?:(?:www|mobile)\.)?(?:x|twitter)\.com$/iu.test(parsed.hostname)) return null;
  const match = /^\/((?:i\/web)|\w+)\/status\/(\d+)(?:\/(?:photo|video)\/\d+)?\/?$/u.exec(parsed.pathname);
  return match ? `https://x.com/${match[1]}/status/${match[2]}` : null;
}

/**
 * YouTube 頻道貼文（Posts，舊稱社群貼文）的 ID（#226）：`/post/<ID>`，以及頻道分頁的 `/@帳號/community?lb=<ID>`、
 * `/@帳號/posts?lb=<ID>`、`/channel/<頻道>/community?lb=<ID>`。不是貼文時回傳 null。
 */
export function youtubePostId(url: string | URL): string | null {
  let parsed: URL;
  try {
    parsed = typeof url === 'string' ? new URL(url) : url;
  } catch { return null; }
  if (!/^(?:(?:www|m)\.)?youtube\.com$/iu.test(parsed.hostname)) return null;
  const id = /^\/post\/([^/]+)\/?$/u.exec(parsed.pathname)?.[1]
    ?? (/^\/(?:@[^/]+|channel\/[^/]+|c\/[^/]+|user\/[^/]+)\/(?:community|posts)\/?$/u.test(parsed.pathname)
      ? parsed.searchParams.get('lb') : null);
  return id && /^[A-Za-z0-9_-]{10,}$/u.test(id) ? id : null;
}

/** YouTube 貼文統一成 https://www.youtube.com/post/<ID>（#226）：同一則貼文的幾種寫法與 si 等參數不分開記。 */
function youtubePostIdentity(parsed: URL): string | null {
  const id = youtubePostId(parsed);
  return id ? `https://www.youtube.com/post/${id}` : null;
}

/** Identity intentionally preserves query order/encoding, fragments, path and scheme (except Instagram, Threads, X and YouTube posts). */
export function canonicalize(raw: unknown): string | null {
  try {
    if (typeof raw !== 'string' || raw.length > 16000 || /[\s\u0000-\u001f]/u.test(raw)) return null;
    const parsed = new URL(raw);
    if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname || parsed.username || parsed.password) return null;
    const identity = instagramIdentity(parsed) ?? threadsIdentity(parsed) ?? xIdentity(parsed) ?? youtubePostIdentity(parsed);
    if (identity) return identity;
    const hostTracking = HOST_TRACKING.find(([host]) => host.test(parsed.hostname))?.[1];
    // Only remove well-known ad parameters. Signed URLs must remain byte-for-byte intact.
    const signed = [...parsed.searchParams.keys()].some(k => /signature|^sig$|^token$|^x-amz-|^x-goog-|^expires$/i.test(k));
    if (!signed && parsed.search) {
      const kept = parsed.search.slice(1).split('&').filter(pair => {
        let key;
        try { key = decodeURIComponent(pair.split('=')[0].replaceAll('+', ' ')).toLowerCase(); }
        catch { return true; }
        return !key.startsWith('utm_') && !TRACKING.has(key) && !hostTracking?.has(key);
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
