// 網址分享的影片（X 貼文、IG Reels）：只從平台自己的影片主機下載（#53 從 metadata.ts 拆出）。
import { ApiError, USER_AGENT, readCapped, withDeadline } from "../http.ts";
import type { Fetcher } from "./text.ts";

/** 要下載的影片（X 的貼文影片、IG 的 Reels）。 */
export interface VideoRef { url: string; seconds: number | null; gif: boolean }

// 下載 X 影片（最多 20 MB）的逾時。
export const VIDEO_TIMEOUT_MS = 60_000;

// 只下載平台自己的影片主機；影片網址來自 X syndication 或 IG 嵌入頁，不接受其他主機。
export const X_VIDEO_HOST = "video.twimg.com";
export const META_VIDEO_HOST = /(^|\.)(fbcdn\.net|cdninstagram\.com)$/u;

/** 可以下載影片的主機：X 的 video.twimg.com、Meta 的 fbcdn.net／cdninstagram.com。 */
export function isVideoHost(hostname: unknown): boolean {
  const host = String(hostname).toLowerCase();
  return host === X_VIDEO_HOST || META_VIDEO_HOST.test(host);
}

/**
 * 下載網址分享的影片（X 貼文、IG Reels；只接受 isVideoHost 的 https 網址），超過 maxBytes 就停。
 * 失敗時丟出 ApiError：狀態碼沿用 HTTP 回應；太大是 413；連線失敗或逾時是 503。
 */
export function downloadLinkVideo(url: string, maxBytes: number,
  { fetcher = (...args: Parameters<typeof fetch>) => fetch(...args) }: { fetcher?: Fetcher } = {}): Promise<Uint8Array> {
  return withDeadline(VIDEO_TIMEOUT_MS, (signal) => readVideo(url, maxBytes, fetcher, signal));
}

async function readVideo(url: string, maxBytes: number, fetcher: Fetcher, signal: AbortSignal): Promise<Uint8Array> {
  const parsed = URL.canParse(url) ? new URL(url) : null;
  if (!parsed || parsed.protocol !== "https:" || !isVideoHost(parsed.hostname)) throw new ApiError("video_url_rejected", 400);
  let response: Response;
  try {
    response = await fetcher(parsed.href, { headers: { "User-Agent": USER_AGENT }, redirect: "follow",
      signal });
  } catch {
    throw new ApiError("video_download_error", 503);
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new ApiError("video_download_error", response.status);
  }
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel();
    throw new ApiError("video_too_large", 413);
  }
  // 沒有內容的回應當下載失敗（重試），不把 0 位元組交給轉逐字稿。
  if (!response.body) throw new ApiError("video_download_error", 503);
  try {
    return await readCapped(response, maxBytes, { onTooLarge: () => new ApiError("video_too_large", 413) });
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError("video_download_error", 503);
  }
}
