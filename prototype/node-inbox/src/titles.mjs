// Presentation only: this module never changes canonical URLs, source keys, or events.
const MAX_TITLE_UNITS = 180;
const RESOLVER_TIMEOUT_MS = 2000;
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/u;
const YOUTUBE = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com']);
const YOUTUBE_SHORT = new Set(['youtu.be', 'www.youtu.be']);
const YOUTUBE_EMBED = new Set(['youtube-nocookie.com', 'www.youtube-nocookie.com']);
const INSTAGRAM = new Set(['instagram.com', 'www.instagram.com', 'm.instagram.com']);
const X = new Set(['x.com', 'www.x.com', 'mobile.x.com', 'm.x.com',
  'twitter.com', 'www.twitter.com', 'mobile.twitter.com', 'm.twitter.com']);
const graphemes = new Intl.Segmenter('und', { granularity: 'grapheme' });

function shorten(text, limit) {
  if (text.length <= limit) return text;
  let result = '';
  for (const { segment } of graphemes.segment(text)) {
    if (result.length + segment.length > limit - 1) break;
    result += segment;
  }
  return result.trimEnd() + '…';
}

/** Plain text only; <=180 UTF-16 units, with no broken emoji/graphemes or HTML parser. */
export function sanitizeTitle(value) {
  if (typeof value !== 'string') return '';
  return shorten(value.toWellFormed().normalize('NFC')
    .replace(/<[^<>]*>/gu, ' ').replace(/[<>]/gu, '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff]/gu, ' ')
    .replace(/\s+/gu, ' ').trim(), MAX_TITLE_UNITS);
}

function explicitTitle(event) {
  if (typeof event?.raw_text !== 'string') return '';
  let fence = null;
  for (const line of event.raw_text.split(/\r\n|[\r\n]/u)) {
    const marker = line.match(/^\s*(`{3,}|~{3,})/u);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = null;
      continue;
    }
    if (fence) continue;
    const match = line.match(/^[\t ]*(?:title|標題)[\t ]*[:：][\t ]*(.*)$/iu);
    const title = match ? sanitizeTitle(match[1]) : '';
    if (title) return title;
  }
  return '';
}

function eventUrl(event) {
  // A supplied canonical URL is authoritative, even if malformed. Do not substitute
  // an unrelated original URL and accidentally look it up instead.
  const raw = typeof event?.canonical === 'string' ? event.canonical : event?.original_url;
  try {
    if (typeof raw !== 'string' || raw.length > 16000 || /[\s\u0000-\u001f\u007f\\]/u.test(raw)) return null;
    const url = new URL(raw);
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password) return null;
    const authority = raw.match(/^https?:\/\/([^/?#]+)/iu)?.[1];
    return { url, exactAuthority: authority?.toLowerCase() === url.hostname };
  } catch { return null; }
}

function provider(parsed) {
  if (!parsed?.exactAuthority) return null; // No userinfo, explicit ports, trailing dots, or encoded/Unicode hosts.
  const { url } = parsed;
  const host = url.hostname;
  let id;
  let kind;
  if (YOUTUBE.has(host)) {
    const path = url.pathname.match(/^\/(shorts|live|embed)\/([A-Za-z0-9_-]{11})\/?$/u);
    if (path) { [, kind, id] = path; }
    else if (url.pathname === '/watch' && url.searchParams.getAll('v').length === 1) id = url.searchParams.get('v');
  } else if (YOUTUBE_SHORT.has(host)) id = url.pathname.match(/^\/([A-Za-z0-9_-]{11})\/?$/u)?.[1];
  else if (YOUTUBE_EMBED.has(host)) id = url.pathname.match(/^\/embed\/([A-Za-z0-9_-]{11})\/?$/u)?.[1];
  if (id && VIDEO_ID.test(id)) return { youtubeId: id,
    title: `${kind === 'shorts' ? 'YouTube Shorts' : kind === 'live' ? 'YouTube 直播' : 'YouTube 影片'} · ${id}` };
  if (INSTAGRAM.has(host)) {
    const match = url.pathname.match(/^\/(p|reel|reels|tv)\/([A-Za-z0-9_-]{1,64})\/?$/u);
    if (match) return { title: `Instagram ${match[1] === 'p' ? '貼文' : match[1] === 'tv' ? '影片' : 'Reels'} · ${match[2]}` };
  }
  if (X.has(host)) {
    const match = url.pathname.match(/^\/(?:[A-Za-z0-9_]{1,15}|i\/web)\/status\/([0-9]{1,20})(?:\/(?:photo|video)\/[1-9][0-9]*)?\/?$/u);
    if (match) return { title: `X 貼文 · ${match[1]}` };
  }
  return null;
}

/** Pure, deterministic local naming. Notes are data, never commands. No network. */
export function localTitle(event) {
  const explicit = explicitTitle(event);
  if (explicit) return explicit;
  const parsed = eventUrl(event);
  if (!parsed) return '連結';
  return provider(parsed)?.title ?? sanitizeTitle(`${parsed.url.hostname} · ${shorten(parsed.url.pathname, 100)}`);
}

// A real deadline is needed even for an injected fetcher/adapter that ignores abort.
// The losing promise is observed, so a later rejection never becomes unhandled.
async function bounded(signal, timeoutMs, operation) {
  if (signal?.aborted) return null;
  const controller = new AbortController();
  let timer;
  let stop;
  const stopped = new Promise(resolve => {
    stop = () => { controller.abort(); resolve(null); };
    signal?.addEventListener('abort', stop, { once: true });
    timer = setTimeout(stop, timeoutMs);
  });
  try {
    return await Promise.race([stopped, Promise.resolve().then(() =>
      controller.signal.aborted || signal?.aborted ? null : operation(controller.signal)).catch(() => null)]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
    controller.abort();
  }
}

function discardBody(response) {
  try { response?.body?.cancel().catch(() => {}); } catch { /* Invalid fake/response body: nothing to retain. */ }
}

async function readTitle(response, maxBytes, signal) {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const cancel = () => { try { reader.cancel().catch(() => {}); } catch { /* Already closed. */ } };
  signal.addEventListener('abort', cancel, { once: true });
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let text = '';
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!(value instanceof Uint8Array) || (bytes += value.byteLength) > maxBytes) return null;
      text += decoder.decode(value, { stream: true });
    }
    if (signal.aborted) return null;
    const data = JSON.parse(text + decoder.decode());
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    return sanitizeTitle(data.title) || null;
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

/**
 * Future, policy-cleared use only. DISABLED unless enabled === true is passed.
 * Input is a validated video ID, never an arbitrary URL. Returns string or null.
 * No env configuration, cookies, authentication, discovery, HTML execution, or retries.
 */
export function createYouTubeOEmbedAdapter({ enabled = false, fetcher = globalThis.fetch,
  timeoutMs = 1000, maxBytes = 32768 } = {}) {
  const deadline = Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, 2000) : 1000;
  const byteLimit = Number.isSafeInteger(maxBytes) && maxBytes > 0 ? Math.min(maxBytes, 65536) : 32768;
  return async (videoId, signal) => {
    if (enabled !== true || typeof fetcher !== 'function' || typeof videoId !== 'string' ||
      !VIDEO_ID.test(videoId) || signal?.aborted) return null;
    return bounded(signal, deadline, async activeSignal => {
      const endpoint = new URL('https://www.youtube.com/oembed');
      endpoint.searchParams.set('url', `https://www.youtube.com/watch?v=${videoId}`);
      endpoint.searchParams.set('format', 'json');
      const response = await fetcher(endpoint.href, { method: 'GET', redirect: 'error',
        credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store',
        headers: { Accept: 'application/json' }, signal: activeSignal });
      const contentType = response?.headers?.get('content-type')?.split(';')[0].trim().toLowerCase();
      const length = response?.headers?.get('content-length');
      if (response?.status !== 200 || response.redirected || ['opaque', 'opaqueredirect'].includes(response.type) ||
        (response.url && response.url !== endpoint.href) || contentType !== 'application/json' ||
        (length !== null && length !== undefined && (!/^\d+$/u.test(length) || Number(length) > byteLimit))) {
        discardBody(response);
        return null;
      }
      return readTitle(response, byteLimit, activeSignal);
    });
  };
}

/**
 * Default: local-only. Optional adapter is deliberately supplied by code, not env.
 * resolveTitle(event, signal) always returns a safe string and does not mutate event.
 */
export function createTitleResolver({ youtubeOEmbed = null } = {}) {
  return async (event, signal) => {
    const fallback = localTitle(event);
    if (explicitTitle(event) || typeof youtubeOEmbed !== 'function' || signal?.aborted) return fallback;
    const parsed = eventUrl(event);
    const id = parsed?.url.protocol === 'https:' ? provider(parsed)?.youtubeId : null;
    if (!id) return fallback;
    if (typeof event?.original_url === 'string') {
      const original = eventUrl({ canonical: event.original_url });
      if (original?.url.protocol !== 'https:' || provider(original)?.youtubeId !== id) return fallback;
    }
    const title = await bounded(signal, RESOLVER_TIMEOUT_MS,
      activeSignal => youtubeOEmbed(id, activeSignal));
    return sanitizeTitle(title) || fallback;
  };
}
