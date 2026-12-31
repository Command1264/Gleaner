// YouTube：Data API（標題、說明、章節、作者留言、熱門留言）（#53 從 metadata.ts 拆出）。
import { MAX_HTML_BYTES, MAX_TITLE, type FetchOptions, type Fetcher, clean, readText } from "./text.ts";
import { ApiError } from "../http.ts";

// YouTube 說明、留言給分類模型的上限。說明是 YouTube 自己的上限（官方文件，2026-12-31 查證），不會截掉後段（#336）。
export const MAX_YOUTUBE_DESCRIPTION = 5000;
export const MAX_YOUTUBE_COMMENTS = 5;
export const MAX_COMMENT = 200;
/** 作者自己的留言常放連結或步驟（#336）：另外列出，留得比觀眾留言長。 */
const MAX_AUTHOR_COMMENTS = 3;
const MAX_AUTHOR_COMMENT = 1500;
/** 一次問的留言數（API 的上限）：作者的留言不一定排在前幾則。 */
const COMMENT_PAGE = 100;
const MAX_COMMENT_BYTES = 3 * 1024 * 1024;
export const MAX_CHAPTERS = 30;

/** YouTube Data API 的影片項目（只列會讀的欄位）。 */
export interface YouTubeItem {
  snippet?: { title?: string; channelTitle?: string; channelId?: string; description?: string };
  contentDetails?: { duration?: string };
}

/** 留言（只列會讀的欄位）。 */
interface YouTubeComment { textDisplay?: string; authorChannelId?: { value?: string } }

/** fetchYouTube 的結果。 */
export interface YouTubeData {
  title: string;
  author: string;
  description: string;
  chapters: string[];
  comments: string[];
  /** 頻道主自己的留言；沒有時沒有這個欄位。 */
  authorComments?: string[];
  seconds: number | null;
}

export { YOUTUBE_HOST, youtubePostId, youtubeVideoId } from "../core/urls.ts";

/**
 * YouTube 貼文讀不到時的說明（#226）。官方的 posts.list 還在試辦、只開放給合作夥伴（預計 2027 年開放），
 * oEmbed 只支援影片（貼文回 404），條款禁止爬網頁，所以目前不讀，請使用者在人工補充貼上文字。
 */
export const YOUTUBE_POST_UNREAD = "YouTube 貼文目前讀不到內容，可以在人工補充貼上文字";

/** ISO 8601 時長（PT1H2M3S）轉秒數；無法解析時回 null。 */
export function isoDurationSeconds(value: unknown): number | null {
  const m = String(value ?? "").match(/^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/u);
  if (!m || value === "P" || value === "PT") return null;
  const [, d = 0, h = 0, min = 0, s = 0] = m.map((v) => Number(v ?? 0));
  return d * 86400 + h * 3600 + min * 60 + s;
}

/** 說明裡的章節：以時間戳開頭的行（0:00 開場）。少於 2 行不算章節。 */
export function youtubeChapters(description: unknown): string[] {
  const chapters: string[] = [];
  for (const line of String(description ?? "").split(/\r?\n/u)) {
    const m = line.trim().match(/^[([]?((?:\d{1,2}:)?\d{1,2}:\d{2})[)\]]?\s*[-–—:|]?\s*(.+)$/u);
    if (m && chapters.length < MAX_CHAPTERS) chapters.push(`${m[1]} ${clean(m[2], 80)}`);
  }
  return chapters.length >= 2 ? chapters : [];
}

/**
 * 讀 YouTube Data API（videos.list 各 1 單位、commentThreads.list 1 單位，查證文件 G1）。
 * 影片不存在或 API 失敗時回 null（呼叫端改用 oEmbed）；留言關閉或讀不到時照樣回影片資料。
 * API key 放在查詢字串（Data API 的規定），不寫進 log 或回傳值。
 */
export async function fetchYouTube(id: string, key: string, fetcher: Fetcher, options: FetchOptions): Promise<YouTubeData | null> {
  const base = "https://www.googleapis.com/youtube/v3";
  const video = await fetcher(`${base}/videos?part=snippet,contentDetails&id=${id}&key=${encodeURIComponent(key)}`,
    { ...options, redirect: "follow" });
  if (!video.ok) {
    await video.body?.cancel();
    // 失敗的狀態碼帶給呼叫端（key 失效 400、沒有權限或今日額度用完 403；#140 失效通知用），呼叫端照樣改用 oEmbed。
    throw new ApiError("youtube_api_error", video.status);
  }
  const item = (JSON.parse(await readText(video, MAX_HTML_BYTES)) as { items?: YouTubeItem[] } | null)?.items?.[0];
  if (!item?.snippet) return null;
  const { title, channelTitle, channelId, description } = item.snippet;
  let comments: string[] = [];
  let authorComments: string[] = [];
  try {
    const response = await fetcher(`${base}/commentThreads?part=snippet&videoId=${id}&order=relevance&textFormat=plainText`
      + `&maxResults=${COMMENT_PAGE}&key=${encodeURIComponent(key)}`, { ...options, redirect: "follow" });
    if (response.ok) {
      const data = JSON.parse(await readText(response, MAX_COMMENT_BYTES)) as
        { items?: Array<{ snippet?: { topLevelComment?: { snippet?: YouTubeComment } } } | null> } | null;
      const all = (data?.items ?? []).map((t) => t?.snippet?.topLevelComment?.snippet);
      const own = (c: YouTubeComment | undefined): boolean => Boolean(channelId) && c?.authorChannelId?.value === channelId;
      const texts = (list: typeof all, max: number, count: number): string[] =>
        list.map((c) => clean(c?.textDisplay ?? "", max)).filter(Boolean).slice(0, count);
      authorComments = texts(all.filter(own), MAX_AUTHOR_COMMENT, MAX_AUTHOR_COMMENTS);
      comments = texts(all.filter((c) => !own(c)), MAX_COMMENT, MAX_YOUTUBE_COMMENTS);
    } else {
      await response.body?.cancel();
    }
  } catch {
    // 留言是額外補充：讀不到時照樣用影片資料。
  }
  return {
    title: clean(title ?? "", MAX_TITLE),
    author: clean(channelTitle ?? "", MAX_TITLE),
    description: clean(description ?? "", MAX_YOUTUBE_DESCRIPTION),
    chapters: youtubeChapters(description),
    comments,
    ...(authorComments.length ? { authorComments } : {}),
    seconds: isoDurationSeconds(item.contentDetails?.duration),
  };
}
