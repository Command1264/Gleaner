// 階段 (c) 的一次性實測 Worker（平台查證 G 節）：從 Cloudflare 的出口 IP 測各平台公開端點、
// Media Transformations 與 Whisper。目標全部寫死，不接受外部輸入；測完就刪除這個 Worker。
// 不讀任何 secret，不碰正式 Bot 與 Notion。
import probeVideo from "../../../fixtures/probe.mp4";

const UA = "Mozilla/5.0 (compatible; GleanerBot/1.0)";
const TARGETS = {
  youtubeOembed: "https://www.youtube.com/oembed?format=json&url=https://www.youtube.com/watch?v=dQw4w9WgXcQ",
  youtubeShorts: "https://www.youtube.com/shorts/dQw4w9WgXcQ",
  threadsOembed: "https://graph.threads.com/v1.0/oembed?url=https://www.threads.com/@zuck/post/DOMD1yDj9M4",
  threadsPage: "https://www.threads.com/@zuck/post/DOMD1yDj9M4",
  instagramOembed: "https://graph.facebook.com/v25.0/instagram_oembed?url=https://www.instagram.com/p/CoLINANJtMV/",
  instagramPage: "https://www.instagram.com/p/CoLINANJtMV/",
  xOembed: "https://publish.x.com/oembed?url=https://x.com/jack/status/20",
  xSyndication: "https://cdn.syndication.twimg.com/tweet-result?id=1585341984679469056&token=a",
  xFx: "https://api.fxtwitter.com/i/status/1585341984679469056",
};

function og(html) {
  const out = {};
  for (const m of html.matchAll(/<meta[^>]+(?:property|name)="(og:[a-z:]+)"[^>]+content="([^"]*)"/giu)) {
    out[m[1]] = m[2].length;
  }
  return out;
}

async function probe(name, url) {
  const started = Date.now();
  try {
    const res = await fetch(url, { headers: { "user-agent": UA }, redirect: "manual" });
    const body = await res.text();
    const result = { name, status: res.status, ms: Date.now() - started, bytes: body.length,
      location: res.headers.get("location"), ogLengths: og(body) };
    if (name === "xSyndication") {
      const j = JSON.parse(body);
      result.textLength = j.text?.length ?? null;
      result.mp4 = (j.video?.variants ?? []).filter((v) => v.type === "video/mp4").length;
    }
    if (name === "xFx") {
      const j = JSON.parse(body);
      result.mp4 = (j.tweet?.media?.videos ?? []).length;
    }
    if (name === "threadsPage") result.loginWall = /login|accounts\/login/iu.test(result.location ?? "");
    if (name === "instagramPage") result.hasCaptionMeta = "og:description" in result.ogLengths;
    return result;
  } catch (error) {
    return { name, error: String(error), ms: Date.now() - started };
  }
}

function base64(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

async function whisper(env, label, model, audio) {
  const started = Date.now();
  try {
    const r = await env.AI.run(model, audio);
    return { label, model, ms: Date.now() - started, text: r.text, wordCount: r.word_count ?? null };
  } catch (error) {
    return { label, model, ms: Date.now() - started, error: String(error) };
  }
}

async function media(env) {
  const bytes = new Uint8Array(probeVideo);
  const stream = () => new Response(bytes).body;
  const out = { inputBytes: bytes.length };
  let audioBytes = null;
  try {
    const started = Date.now();
    const audio = env.MEDIA.input(stream()).output({ mode: "audio", format: "m4a" });
    audioBytes = new Uint8Array(await (await audio.response()).arrayBuffer());
    out.audio = { ok: true, bytes: audioBytes.length, contentType: await audio.contentType(), ms: Date.now() - started };
  } catch (error) {
    out.audio = { ok: false, error: String(error), code: error?.code ?? null };
  }
  try {
    const started = Date.now();
    const frame = env.MEDIA.input(stream()).transform({ width: 320 }).output({ mode: "frame", time: "3s", format: "jpg" });
    const jpg = new Uint8Array(await (await frame.response()).arrayBuffer());
    out.frame = { ok: true, bytes: jpg.length, ms: Date.now() - started };
  } catch (error) {
    out.frame = { ok: false, error: String(error), code: error?.code ?? null };
  }
  const turbo = "@cf/openai/whisper-large-v3-turbo";
  out.whisper = [
    await whisper(env, "原始 mp4（base64）", turbo, { audio: base64(bytes), language: "zh" }),
    await whisper(env, "原始 mp4（數字陣列）", "@cf/openai/whisper", { audio: [...bytes] }),
    await whisper(env, "原始 mp4＋繁體提示", turbo,
      { audio: base64(bytes), language: "zh", initial_prompt: "以下是台灣繁體中文的影片逐字稿。" }),
  ];
  if (audioBytes) {
    out.whisper.push(await whisper(env, "抽出的 m4a（base64）", turbo, { audio: base64(audioBytes), language: "zh" }));
  }
  return out;
}

const TURBO = "@cf/openai/whisper-large-v3-turbo";
const ZH_PROMPT = "以下是台灣繁體中文的影片逐字稿。";
const VISION = "@cf/google/gemma-4-26b-a4b-it";

async function timed(label, run) {
  const started = Date.now();
  try {
    return { label, ms: Date.now() - started, ...(await run()), ms: Date.now() - started };
  } catch (error) {
    return { label, ms: Date.now() - started, error: String(error) };
  }
}

async function vision(env, jpgs) {
  const content = [{ type: "text", text: "用台灣繁體中文描述這些影片畫面：畫面上有什麼、出現哪些文字。100 字以內。" },
    ...jpgs.map((b) => ({ type: "image_url", image_url: { url: `data:image/jpeg;base64,${base64(b)}` } }))];
  const r = await env.AI.run(VISION, { messages: [{ role: "user", content }], max_completion_tokens: 300,
    chat_template_kwargs: { enable_thinking: false } });
  return { text: r?.choices?.[0]?.message?.content ?? r?.response ?? null, usage: r?.usage ?? null, keys: Object.keys(r ?? {}) };
}

// 第二輪：串流輸入、較大的影片、Gemma 4 讀圖。
async function media2(env) {
  const bytes = new Uint8Array(probeVideo);
  const out = [];
  out.push(await timed("turbo：{body: 串流, contentType}", async () => {
    const r = await env.AI.run(TURBO, { audio: { body: new Response(bytes).body, contentType: "video/mp4" }, initial_prompt: ZH_PROMPT });
    return { text: r.text, language: r.transcription_info?.language ?? null, duration: r.transcription_info?.duration ?? null };
  }));
  // 較大的影片：X 測試貼文最高畫質的 mp4。
  let big = null;
  out.push(await timed("下載 X 最高畫質 mp4", async () => {
    const j = await (await fetch(TARGETS.xSyndication, { headers: { "user-agent": UA } })).json();
    const v = (j.video?.variants ?? []).filter((x) => x.type === "video/mp4");
    const url = v.at(-1)?.src;
    big = new Uint8Array(await (await fetch(url, { headers: { "user-agent": UA } })).arrayBuffer());
    return { variants: v.length, bytes: big.length };
  }));
  if (big) {
    out.push(await timed("turbo：大檔串流", async () => {
      const r = await env.AI.run(TURBO, { audio: { body: new Response(big).body, contentType: "video/mp4" } });
      return { textLength: r.text?.length ?? 0, text: r.text?.slice(0, 120), language: r.transcription_info?.language ?? null,
        duration: r.transcription_info?.duration ?? null };
    }));
    out.push(await timed("turbo：大檔 base64（測 CPU）", async () => {
      const r = await env.AI.run(TURBO, { audio: base64(big) });
      return { textLength: r.text?.length ?? 0 };
    }));
  }
  out.push(await timed("Gemma 4：3 張畫面", async () => {
    const jpgs = [];
    for (const time of ["1s", "6s", "12s"]) {
      const f = env.MEDIA.input(new Response(bytes).body).transform({ width: 480 }).output({ mode: "frame", time, format: "jpg" });
      jpgs.push(new Uint8Array(await (await f.response()).arrayBuffer()));
    }
    return { frames: jpgs.map((j) => j.length), ...(await vision(env, jpgs)) };
  }));
  return out;
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    let body;
    if (path === "/media2") {
      body = await media2(env);
    } else if (path === "/sources") {
      body = await Promise.all(Object.entries(TARGETS).map(([name, url]) => probe(name, url)));
    } else if (path === "/media") {
      body = await media(env);
    } else {
      return new Response("not found", { status: 404 });
    }
    return Response.json(body, { headers: { "cache-control": "no-store" } });
  },
};
