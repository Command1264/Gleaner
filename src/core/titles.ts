// 移植自 prototype/node-inbox/src/titles.mjs 的本機命名部分（行為不變）。
// YouTube oEmbed 查詢屬於階段 (c) 的內容理解，尚未移植。
// Presentation only: this module never changes canonical URLs, source keys, or events.
import { DEFAULT_TIME_ZONE, formatLocal } from './time.ts';
const MAX_TITLE_UNITS = 180;
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/u;
const YOUTUBE = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com']);
const YOUTUBE_SHORT = new Set(['youtu.be', 'www.youtu.be']);
const YOUTUBE_EMBED = new Set(['youtube-nocookie.com', 'www.youtube-nocookie.com']);
const INSTAGRAM = new Set(['instagram.com', 'www.instagram.com', 'm.instagram.com']);
const X = new Set(['x.com', 'www.x.com', 'mobile.x.com', 'm.x.com',
  'twitter.com', 'www.twitter.com', 'mobile.twitter.com', 'm.twitter.com']);
const graphemes = new Intl.Segmenter('und', { granularity: 'grapheme' });

/** 命名用到的事件欄位（與 SQLite 的事件資料列同名）；只有部分欄位時也能用。 */
export interface TitleEvent {
  raw_text?: unknown;
  canonical?: unknown;
  original_url?: unknown;
  media?: unknown;
  album?: unknown;
  attachment_kind?: string | null;
  attachment_name?: string | null;
  shared_at?: string | null;
}

interface ParsedUrl { url: URL; exactAuthority: boolean }
interface Provider { youtubeId?: string; title: string }

function shorten(text: string, limit: number): string {
  if (text.length <= limit) return text;
  let result = '';
  for (const { segment } of graphemes.segment(text)) {
    if (result.length + segment.length > limit - 1) break;
    result += segment;
  }
  return result.trimEnd() + '…';
}

/** Plain text only; <=180 UTF-16 units, with no broken emoji/graphemes or HTML parser. */
export function sanitizeTitle(value: unknown): string {
  if (typeof value !== 'string') return '';
  return shorten(value.toWellFormed().normalize('NFC')
    .replace(/<[^<>]*>/gu, ' ').replace(/[<>]/gu, '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff]/gu, ' ')
    .replace(/\s+/gu, ' ').trim(), MAX_TITLE_UNITS);
}

function explicitTitle(event: TitleEvent | null | undefined): string {
  if (typeof event?.raw_text !== 'string') return '';
  let fence: string | null = null;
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

function eventUrl(event: TitleEvent | null | undefined): ParsedUrl | null {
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

function provider(parsed: ParsedUrl | null): Provider | null {
  if (!parsed?.exactAuthority) return null; // No userinfo, explicit ports, trailing dots, or encoded/Unicode hosts.
  const { url } = parsed;
  const host = url.hostname;
  let id: string | null | undefined;
  let kind: string | undefined;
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

const MEDIA_TITLES: Record<string, string> = { photo: '截圖', video: '影片', animation: 'GIF' };

/** 媒體分享（沒有網址）的標題：「截圖／影片／GIF／相簿 · 本地時間」（GLEANER_TIMEZONE，預設台灣時間），檔案用檔名。 */
function mediaTitle(event: TitleEvent, timeZone: string): string {
  if (event.attachment_kind === 'document' && !event.album) {
    const name = sanitizeTitle(event.attachment_name ?? '');
    if (name) return `檔案 · ${name}`;
  }
  const label = event.album ? '相簿' : (event.attachment_kind ? MEDIA_TITLES[event.attachment_kind] : undefined) ?? '檔案';
  const at = Date.parse(event.shared_at ?? '');
  return Number.isFinite(at) ? `${label} · ${formatLocal(at / 1000, timeZone)}` : label;
}

/** Pure, deterministic local naming. Notes are data, never commands. No network. */
export function localTitle(event: TitleEvent | null | undefined, timeZone: string = DEFAULT_TIME_ZONE): string {
  const explicit = explicitTitle(event);
  if (explicit) return explicit;
  if (event?.media) return mediaTitle(event, timeZone);
  const parsed = eventUrl(event);
  if (!parsed) return '連結';
  return provider(parsed)?.title ?? sanitizeTitle(`${parsed.url.hostname} · ${shorten(parsed.url.pathname, 100)}`);
}
