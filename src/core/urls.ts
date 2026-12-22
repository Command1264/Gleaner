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

export const YOUTUBE_HOST = /(^|\.)(youtube\.com|youtu\.be)$/u;

/** YouTube 影片 ID（watch?v=、youtu.be/、/shorts/、/live/、/embed/）；不是影片網址時回 null。 */
export function youtubeVideoId(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (!YOUTUBE_HOST.test(host)) return null;
  const id = /(^|\.)youtu\.be$/u.test(host) ? parsed.pathname.split('/')[1]
    : parsed.pathname === '/watch' ? parsed.searchParams.get('v')
      : parsed.pathname.match(/^\/(?:shorts|live|embed|v)\/([^/]+)/u)?.[1];
  return id && /^[A-Za-z0-9_-]{11}$/u.test(id) ? id : null;
}

/** YouTube 貼文統一成 https://www.youtube.com/post/<ID>（#226）：同一則貼文的幾種寫法與 si 等參數不分開記。 */
function youtubePostIdentity(parsed: URL): string | null {
  const id = youtubePostId(parsed);
  return id ? `https://www.youtube.com/post/${id}` : null;
}

/** 平台貼文統一後的網址；不是這些平台的貼文時回傳 null。 */
function postIdentity(parsed: URL): string | null {
  return instagramIdentity(parsed) ?? threadsIdentity(parsed) ?? xIdentity(parsed) ?? youtubePostIdentity(parsed);
}

/** Identity intentionally preserves query order/encoding, fragments, path and scheme (except Instagram, Threads, X and YouTube posts). */
export function canonicalize(raw: unknown): string | null {
  try {
    if (typeof raw !== 'string' || raw.length > 16000 || /[\s\u0000-\u001f]/u.test(raw)) return null;
    const parsed = new URL(raw);
    if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname || parsed.username || parsed.password) return null;
    const identity = postIdentity(parsed);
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

// ── 同一個來源的不同網址（2026-12-22 使用者同意）：短網址展開後、YouTube 的幾種寫法。只用來在整理時找既有卡片；
// 來源 Key 仍照分享的網址算（收件時還不知道短網址指向哪裡，改 Key 也會對不上以前的頁面與卡片）。

/** 兩個網址是不是同一個來源：YouTube 影片只看 ID，其他看正規化後的網址。 */
export function sameSource(a: string, b: string): boolean {
  const video = youtubeVideoId(a);
  if (video) return video === youtubeVideoId(b);
  const url = canonicalize(a);
  return url !== null && url === canonicalize(b);
}

/** Notion 篩選字串的上限是 2000 字元，留一點餘裕；更長的網址不查。 */
const MAX_NEEDLE = 1800;

/**
 * 在卡片「來源網址」欄位裡找這個來源用的字串：影片 ID、貼文代碼，或去掉追蹤參數的網址。#225 之前的卡片還帶著追蹤參數，
 * 所以只查會出現在兩種寫法裡的部分，查到之後再用 sameSource 逐行確認。不是網址或太長時回傳 null。
 */
export function sourceNeedle(url: string): string | null {
  const video = youtubeVideoId(url);
  if (video) return video;
  const canonical = canonicalize(url);
  if (!canonical || canonical.length > MAX_NEEDLE) return null;
  return postIdentity(new URL(canonical)) ? canonical.split('/').filter(Boolean).at(-1)! : canonical;
}

/** 首頁（含 /en、/zh-tw 這種語言首頁）、登入頁與找不到的頁面：不同的連結都可能停在這裡，不能代表來源。 */
const GENERIC_PATH = /^\/(?:[a-z]{2}(?:[-_][a-z]{2,4})?\/?)?$|\/(?:log-?in|sign-?in|404|not-?found|error)(?:\.\w+)?(?:\/|$)/iu;

/**
 * 讀取時停在的網址能不能代表分享的來源：沒有跳轉時可以；跳轉到首頁、登入頁或找不到的頁面時不行。
 * 沒讀成功（unread）時，只有看得出是哪一支影片或哪一篇貼文的網址可以。不行時回傳 null。
 */
export function landedUrl(shared: string, landed: string, unread: boolean): string | null {
  if (sameSource(shared, landed)) return landed;
  const canonical = canonicalize(landed);
  if (!canonical) return null;
  const parsed = new URL(canonical);
  if (youtubeVideoId(canonical) || postIdentity(parsed)) return landed;
  return unread || GENERIC_PATH.test(parsed.pathname) ? null : landed;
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

// ── 給人看的網址（2026-12-21 使用者要求）：中文網域與百分比編碼的中文還原成原本的字。只用在顯示，
// 連結、Key 與比對一律用原本的網址。
const PUNY = { base: 36, tMin: 1, tMax: 26, skew: 38, damp: 700, initialBias: 72, initialN: 128 };

/** RFC 3492 punycode 解碼（Worker 沒開 Node.js 相容模式，沒有 node:punycode）；看不懂時回傳 null。 */
function punycodeDecode(input: string): string | null {
  const { base, tMin, tMax, skew, damp } = PUNY;
  const output: number[] = [];
  const dash = input.lastIndexOf('-');
  for (const ch of input.slice(0, Math.max(dash, 0))) {
    if (ch.charCodeAt(0) >= 0x80) return null;
    output.push(ch.charCodeAt(0));
  }
  let n = PUNY.initialN, bias = PUNY.initialBias, i = 0, first = true;
  for (let at = dash > 0 ? dash + 1 : 0; at < input.length;) {
    const oldI = i;
    for (let w = 1, k = base; ; k += base) {
      if (at >= input.length) return null;
      const c = input.charCodeAt(at++);
      const digit = c >= 48 && c <= 57 ? c - 22 : c >= 65 && c <= 90 ? c - 65 : c >= 97 && c <= 122 ? c - 97 : base;
      if (digit >= base) return null;
      i += digit * w;
      const t = k <= bias ? tMin : k >= bias + tMax ? tMax : k - bias;
      if (digit < t) break;
      w *= base - t;
      if (i > 0x10ffff * 64) return null;
    }
    const length = output.length + 1;
    let delta = first ? Math.floor((i - oldI) / damp) : Math.floor((i - oldI) / 2);
    first = false;
    delta += Math.floor(delta / length);
    let k = 0;
    for (; delta > ((base - tMin) * tMax) >> 1; k += base) delta = Math.floor(delta / (base - tMin));
    bias = k + Math.floor(((base - tMin + 1) * delta) / (delta + skew));
    n += Math.floor(i / length);
    i %= length;
    if (n > 0x10ffff) return null;
    output.splice(i++, 0, n);
  }
  return String.fromCodePoint(...output);
}

/** 看不見或會讓網址看起來像別的網址的字（空白、控制字元、零寬與改變文字方向的字元）：維持編碼。 */
const HIDDEN = /[\p{C}\p{Z}]/u;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** 百分比編碼裡的非 ASCII 字還原；ASCII（含 %2F、%3F、%20 等會改變意思或看不見的）與不完整的 UTF-8 維持原樣。 */
function decodeText(part: string): string {
  return part.replace(/(?:%[0-9A-Fa-f]{2})+/gu, (run) => {
    const bytes = run.match(/%[0-9A-Fa-f]{2}/gu)!.map((h) => parseInt(h.slice(1), 16));
    let out = '';
    for (let at = 0; at < bytes.length;) {
      const lead = bytes[at];
      const size = lead >= 0xf0 && lead <= 0xf4 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc2 && lead < 0xe0 ? 2 : 1;
      const hex = (from: number, to: number) => run.slice(from * 3, to * 3);
      let char: string | null = null;
      if (size > 1 && at + size <= bytes.length) {
        try { char = utf8.decode(Uint8Array.from(bytes.slice(at, at + size))); } catch { char = null; }
      }
      if (char && !HIDDEN.test(char)) { out += char; at += size; } else { out += hex(at, at + 1); at += 1; }
    }
    return out;
  });
}

/** 網址給人看的寫法：中文網域（xn--）與百分比編碼的中文還原；不是網址時原樣回傳。 */
export function displayUrl(url: string): string {
  const match = /^(https?:\/\/)([^/?#]+)(.*)$/isu.exec(url);
  if (!match) return url;
  try { new URL(url); } catch { return url; }
  const host = match[2].includes('@') ? match[2] : match[2].split('.').map((label) => {
    if (!/^xn--/iu.test(label)) return label;
    const decoded = punycodeDecode(label.slice(4).toLowerCase());
    return decoded && !HIDDEN.test(decoded) ? decoded : label;
  }).join('.');
  return `${match[1]}${host}${decodeText(match[3])}`;
}

/** Telegram 的 text_link 標記：offset 與 length 用 UTF-16 計算（和 JavaScript 字串相同）。 */
export interface LinkEntity { type: 'text_link'; offset: number; length: number; url: string }

/**
 * Bot 訊息裡的網址改成給人看的寫法（displayUrl），改過的網址加上 text_link 標記，點下去仍是原本的網址。
 * 沒有要改的網址時 entities 是空陣列（照舊交給 Telegram 自動判斷連結）。
 */
export function readableLinks(text: string): { text: string; entities: LinkEntity[] } {
  const entities: LinkEntity[] = [];
  let out = '';
  let last = 0;
  for (const match of text.matchAll(/https?:\/\/[^\s<>"]+/giu)) {
    const raw = trimProse(match[0]);
    const shown = displayUrl(raw);
    if (shown === raw) continue;
    out += text.slice(last, match.index);
    entities.push({ type: 'text_link', offset: out.length, length: shown.length, url: raw });
    out += shown;
    last = match.index + raw.length;
  }
  return { text: out + text.slice(last), entities };
}
