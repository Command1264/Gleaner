// Bluesky：公開 API（免 token）（#53 從 metadata.ts 拆出）。
import { MAX_HTML_BYTES, MAX_TITLE, MAX_X_TEXT, type FetchOptions, type Fetcher, type PostText, clean, readText } from "./text.ts";

/** Bluesky 公開 API 的回應（只列會讀的欄位）。 */
export interface BlueskyEmbed { external?: { title?: string; description?: string } }
export interface BlueskyJson {
  did?: string;
  posts?: Array<{
    record?: { text?: unknown; embed?: BlueskyEmbed };
    embed?: BlueskyEmbed;
    author?: { displayName?: string; handle?: string };
  }>;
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
 * 帳號名稱先換成 DID，再讀貼文；失敗時回 null。
 */
export async function fetchBluesky({ actor, rkey }: { actor: string; rkey: string }, fetcher: Fetcher, options: FetchOptions): Promise<PostText | null> {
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
  const post = (await get(`app.bsky.feed.getPosts?uris=${encodeURIComponent(`at://${did}/app.bsky.feed.post/${rkey}`)}`))
    ?.posts?.[0];
  if (!post?.record) return null;
  let text = String(post.record.text ?? "");
  const card = post.embed?.external ?? post.record.embed?.external;
  if (card?.title) text += `\n連結卡片：${card.title}${card.description ? `—${card.description}` : ""}`;
  text = clean(text, MAX_X_TEXT);
  if (!text) return null;
  const author = [post.author?.displayName, post.author?.handle ? `@${post.author.handle}` : ""].filter(Boolean).join(" ");
  return { author: clean(author, MAX_TITLE), text };
}
