// 一次性實測：Exa 的 /contents 能不能讀 X、YouTube、Threads、Facebook、Instagram 的公開網址（2026-12-07）。
// 由使用者在自己的終端機執行；腳本只從環境變數讀 EXA_API_KEY，不印出、不寫入 key。
// 一次呼叫送出全部網址；每頁 US$0.001（官方價目 https://exa.ai/pricing），預設約 8 頁、約 US$0.008。
//
// 用法（在 repo 根目錄）：
//   node tools/probe/exa-social.mjs --dry-run                     只印出要送的請求，不呼叫 Exa
//   node --env-file=<憑證檔> tools/probe/exa-social.mjs            用 Exa 快取（沒快取才即時抓）
//   node --env-file=<憑證檔> tools/probe/exa-social.mjs --live     要求即時抓（maxAgeHours 0）
// 完整結果寫到 data/exa-social-result.json（--real 時是 exa-social-real.json；data/ 已在 .gitignore）。
// --real：改用使用者最近轉傳的 12 個 YouTube 與 Threads 網址（約 US$0.012）。
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ENDPOINT = "https://api.exa.ai/contents";
const MAX_CHARACTERS = 8000;

// 樣本都取自平台查證文件已用過的公開網址；note 寫目前 Gleaner 拿得到什麼，方便對照。
const SAMPLES = [
  { label: "X 一般貼文", url: "https://x.com/jack/status/20", note: "syndication 已拿得到全文" },
  { label: "X 長文", url: "https://x.com/poteto/status/2116576229319233596", note: "目前只拿到前約 275 字（G9a）" },
  { label: "X 文章", url: "https://x.com/Remake___/status/2114696368883429580", note: "目前只有標題與約 38 字（G9a）" },
  { label: "YouTube 影片", url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", note: "Data API 已有標題、說明、留言；看有沒有逐字稿" },
  { label: "YouTube Shorts", url: "https://www.youtube.com/shorts/dQw4w9WgXcQ", note: "同上" },
  { label: "Threads 貼文", url: "https://www.threads.com/@zuck/post/DOMD1yDj9M4", note: "目前只有作者與開頭文字" },
  { label: "Facebook 影片", url: "https://www.facebook.com/facebook/videos/10153231379946729", note: "目前在 Cloudflare 上讀不到（G11）" },
  { label: "Instagram 貼文", url: "https://www.instagram.com/p/CoLINANJtMV/", note: "已拿得到說明文字，當對照組" },
];

// --real：妳最近轉傳過的 YouTube 與 Threads（取自 Notion 卡片的來源網址，2026-12-02～12-07），
// 看中文影片、Shorts、沒有字幕的影片與 Threads 分享短網址時 Exa 回什麼。
const REAL = [
  ...["https://youtu.be/p5bC9gIP3hQ", "https://youtu.be/agL7gb_aFEQ", "https://youtu.be/PEWS2ataTwU", "https://youtu.be/FWBBXb9Wvmc",
    "https://youtu.be/MXdz4DhHL0s", "https://www.youtube.com/watch?v=H87J5PtAJI4"]
    .map((url) => ({ label: "YouTube 影片", url, note: "看是不是字幕、語言、長度" })),
  ...["https://youtube.com/shorts/5uhz7Mn1aHw", "https://youtube.com/shorts/N_dBGrsiYyU"]
    .map((url) => ({ label: "YouTube Shorts", url, note: "Shorts 常沒有字幕" })),
  { label: "Threads 貼文", url: "https://www.threads.com/@akiraxtwo/post/DgmCdxHkuhp", note: "一般貼文" },
  { label: "Threads 貼文", url: "https://www.threads.com/@aiposthub/post/Dgmbqr-kX5u", note: "長文" },
  { label: "Threads 分享短網址", url: "https://www.threads.com/share/BAU0CxBBkt", note: "分享短網址" },
  { label: "Threads 貼文", url: "https://www.threads.com/@drian_med/post/DgjnsyTI1ws", note: "一般貼文" },
];

const args = new Set(process.argv.slice(2));
const live = args.has("--live");
const dryRun = args.has("--dry-run");
if (args.has("--real")) SAMPLES.splice(0, SAMPLES.length, ...REAL);
const body = { urls: SAMPLES.map((s) => s.url), text: { maxCharacters: MAX_CHARACTERS }, ...(live ? { maxAgeHours: 0, livecrawlTimeout: 30000 } : {}) };

if (dryRun) {
  console.log(`要送到 ${ENDPOINT} 的請求（${SAMPLES.length} 頁，約 US$${(SAMPLES.length * 0.001).toFixed(3)}）：`);
  console.log(JSON.stringify(body, null, 2));
  process.exit(0);
}

const key = process.env.EXA_API_KEY?.trim();
if (!key) {
  console.error("沒有 EXA_API_KEY。請用 node --env-file=<憑證檔> 執行，或先在這個終端機設定 $env:EXA_API_KEY。");
  process.exit(2);
}

let response;
try {
  response = await fetch(ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": key },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  });
} catch (error) {
  console.error(`連不到 Exa：${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
if (!response.ok) {
  const hint = { 401: "key 無效", 402: "額度用完", 403: "key 沒有權限", 429: "請求太頻繁，稍後再試" }[response.status] ?? "";
  console.error(`Exa 回 HTTP ${response.status}${hint ? `（${hint}）` : ""}：${(await response.text()).slice(0, 500)}`);
  process.exit(1);
}

const data = await response.json();
const results = data.results ?? [];
const statuses = data.statuses ?? [];
const rows = SAMPLES.map((sample) => {
  const result = results.find((r) => r.url === sample.url || r.id === sample.url);
  const status = statuses.find((s) => s.id === sample.url);
  const text = String(result?.text ?? "");
  return {
    ...sample,
    status: status?.status ?? (result ? "success" : "missing"),
    error: status?.error ?? null,
    title: result?.title ?? null,
    author: result?.author ?? null,
    finalUrl: result?.url ?? null,
    textLength: text.length,
    text,
  };
});

const outPath = join(resolve(dirname(fileURLToPath(import.meta.url)), "..", ".."), "data", args.has("--real") ? "exa-social-real.json" : "exa-social-result.json");
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, JSON.stringify({ checkedAt: new Date().toISOString(), live, costDollars: data.costDollars ?? null, rows }, null, 2));

console.log(`模式：${live ? "即時抓（maxAgeHours 0）" : "快取優先"}`);
for (const row of rows) {
  const err = row.error ? ` 錯誤 ${row.error.tag ?? ""} HTTP ${row.error.httpStatusCode ?? "?"}` : "";
  console.log(`\n■ ${row.label}：${row.status}${err}，內文 ${row.textLength} 字（${row.note}）`);
  if (row.title) console.log(`  標題：${String(row.title).slice(0, 120)}`);
  if (row.text) console.log(`  開頭：${row.text.replace(/\s+/g, " ").slice(0, 200)}`);
}
console.log(`\n費用：${data.costDollars?.total !== undefined ? `US$${data.costDollars.total}` : "回應沒有附費用"}`);
console.log(`完整結果：${outPath}`);
