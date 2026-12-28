// Bluesky：公開 API（免 token）（#53 從 metadata.ts 拆出）。
import type { PostThread } from "../core/classify.ts";
import { log } from "../log.ts";
import { MAX_ARTICLE_TEXT } from "./html.ts";
import { MAX_THREAD_POSTS, pickThread, threadDeadline } from "./thread.ts";
import { MAX_HTML_BYTES, MAX_TITLE, MAX_X_TEXT, type FetchOptions, type Fetcher, type PostText, clean, readText } from "./text.ts";

/** Bluesky 公開 API 的回應（只列會讀的欄位）。 */
export interface BlueskyEmbed { external?: { title?: string; description?: string } }
export interface BlueskyJson {
  did?: string;
  posts?: BlueskyPost[];
}
interface BlueskyPost {
  uri?: string;
  record?: { text?: unknown; embed?: BlueskyEmbed; createdAt?: unknown };
  embed?: BlueskyEmbed;
  author?: { did?: string; displayName?: string; handle?: string };
}
/** getPostThread 的一則；已刪除或封鎖的貼文沒有 post。 */
interface BlueskyNode { post?: BlueskyPost; parent?: BlueskyNode; replies?: Array<BlueskyNode | null> }

/** 貼文文字，附連結卡片的標題與說明。 */
function postText(post: BlueskyPost, max: number): string {
  let text = String(post.record?.text ?? "");
  const card = post.embed?.external ?? post.record?.embed?.external;
  if (card?.title) text += `\n連結卡片：${card.title}${card.description ? `—${card.description}` : ""}`;
  return clean(text, max);
}

/** Bluesky 貼文網址（bsky.app/profile/<帳號或 DID>/post/<rkey>）；不是貼文時回 null。 */
export function blueskyPost(url: string): { actor: string; rkey: string } | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (!/^(www\.)?bsky\.app$/u.test(parsed.hostname.toLowerCase())) return null;
  const m = parsed.pathname.match(/^\/profile\/([^/]+)\/post\/([a-z0-9]{1,20})\/?$/iu);
  return m ? { actor: decodeURIComponent(m[1]), rkey: m[2] } : null;
}

/**
 * 讀 Bluesky 公開 API（public.api.bsky.app，免 token，官方文件稱 unauthenticated read access）。
 * 帳號名稱先換成 DID，再讀貼文；失敗時回 null。uri 給 fetchBlueskyThread 用。
 */
export async function fetchBluesky({ actor, rkey }: { actor: string; rkey: string }, fetcher: Fetcher, options: FetchOptions): Promise<PostText & { uri: string } | null> {
  const base = "https://public.api.bsky.app/xrpc";
  const get = async (path: string): Promise<BlueskyJson | null> => {
    const response = await fetcher(`${base}/${path}`, { ...options, redirect: "follow" });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    return JSON.parse(await readText(response, MAX_HTML_BYTES));
  };
  let did: string | undefined = actor;
  if (!did.startsWith("did:")) {
    did = (await get(`com.atproto.identity.resolveHandle?handle=${encodeURIComponent(actor)}`))?.did;
    if (!did) return null;
  }
  const uri = `at://${did}/app.bsky.feed.post/${rkey}`;
  const post = (await get(`app.bsky.feed.getPosts?uris=${encodeURIComponent(uri)}`))
    ?.posts?.[0];
  if (!post?.record) return null;
  const text = postText(post, MAX_X_TEXT);
  if (!text) return null;
  const author = [post.author?.displayName, post.author?.handle ? `@${post.author.handle}` : ""].filter(Boolean).join(" ");
  return { author: clean(author, MAX_TITLE), text, uri };
}

/** 熱門貼文的回覆很多（2026-12-29 實測 198 則直接回覆的整串約 2.1 MB）；超過這個大小就不接。 */
const MAX_THREAD_BYTES = 4 * 1024 * 1024;

/**
 * 解析 getPostThread：往前取同一位作者的上層貼文，往後每一層取同一位作者最早的回覆；遇到別人的貼文或已刪除的就停。
 * 沒有其他則或格式不對時回 null。
 */
export function parseBlueskyThread(raw: unknown): PostThread | null {
  const root = (raw as { thread?: BlueskyNode } | null)?.thread;
  const did = root?.post?.author?.did;
  if (!root || !did) return null;
  const own = (node: BlueskyNode | null | undefined): node is BlueskyNode & { post: BlueskyPost } => node?.post?.author?.did === did;
  const texts = (step: (node: BlueskyNode) => BlueskyNode | null | undefined): string[] => {
    const out: string[] = [];
    for (let node = step(root); own(node); node = step(node)) {
      const text = postText(node.post, MAX_ARTICLE_TEXT);
      if (text) out.push(text);
    }
    return out;
  };
  const at = (node: BlueskyNode): string => String(node.post?.record?.createdAt ?? "");
  const next = (node: BlueskyNode): BlueskyNode | undefined => (Array.isArray(node.replies) ? node.replies : []).filter(own)
    .reduce<BlueskyNode | undefined>((first, reply) => (first && at(first) <= at(reply) ? first : reply), undefined);
  return pickThread(texts(next), texts((node) => node.parent));
}

/**
 * 讀同一位作者接在前後的貼文（#336）：同一組官方公開 API 的 getPostThread，每則問一次，失敗不重試。
 * 讀不到（連不上、逾時、太大、非 200）時回 null，照原本只用單則。
 */
export async function fetchBlueskyThread(uri: string, fetcher: Fetcher, options: FetchOptions): Promise<PostThread | null> {
  let status = 0;
  try {
    return await threadDeadline(options.signal, async (signal) => {
      const response = await fetcher(`https://public.api.bsky.app/xrpc/app.bsky.feed.getPostThread?uri=${encodeURIComponent(uri)
        }&depth=${MAX_THREAD_POSTS}&parentHeight=${MAX_THREAD_POSTS}`, { ...options, redirect: "follow", signal });
      status = response.status;
      if (response.ok) return parseBlueskyThread(JSON.parse(await readText(response, MAX_THREAD_BYTES)));
      await response.body?.cancel();
      throw new Error("bluesky_thread_failed");
    });
  } catch {
    // 下面統一記錄。
  }
  log("WARN", "bluesky_thread_failed", { status });
  return null;
}
