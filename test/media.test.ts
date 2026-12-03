// 媒體保存（階段 (c) 前置，架構第 3 節「媒體保存」）：解析附件、頁面區塊、Telegram 下載、Notion 上傳，
// 以及 DO 佇列裡的附件流程與回覆文字。全部用假的 Telegram 與 Notion，不連網。
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { MAX_NOTION_FILE_BYTES, mediaKey, messageAttachment, parseUpdate } from "../src/core/message.ts";
import type { TelegramMessage } from "../src/core/message.ts";
import { eventBlocks, eventMarker } from "../src/core/notion-blocks.ts";
import type { NotionBlock } from "../src/core/notion-text.ts";
import { batchReplyText } from "../src/core/reply-text.ts";
import { statusText } from "../src/core/status-text.ts";
import { localTitle } from "../src/core/titles.ts";
import { ApiError } from "../src/http.ts";
import type { NotionClient, ReadyEvent } from "../src/inbox/host.ts";
import type { ClassifyPrompt } from "../src/llm.ts";
import type { PageMeta } from "../src/metadata.ts";
import type { PageFields } from "../src/notion.ts";
import { Notion } from "../src/notion.ts";
import { TELEGRAM_FILE_ATTEMPTS } from "../src/inbox-do.ts";
import { Telegram } from "../src/telegram.ts";
import { FIXTURE_FILES, fixtureFiles, setFixtureVideo } from "../src/dev-fixtures.ts";

interface Rich { text: { content: string } }
interface Detail {
  toggle: { rich_text: Rich[]; children: Array<{ paragraph: { rich_text: Rich[] } }> };
  callout: { rich_text: Rich[] };
}

// eventBlocks 的區塊只約束共通欄位；測試依 type 讀各類型的內容欄位。
const detail = (block: NotionBlock | undefined) => block as unknown as Detail;

// 還沒分類的收件匣頁面：只有這三個欄位，其餘刻意不給（與原本的假資料一致）。
const UNCLASSIFIED = { category: null, adoption: null, model: "" } as PageFields;

const OWNER = 42;
const START = 1800000000;
const MiB = 1024 * 1024;
const photo = (id: string, size = 200000) => [
  { file_id: `${id}-small`, file_unique_id: `${id}-u-small`, width: 90, height: 90, file_size: 2000 },
  { file_id: id, file_unique_id: `${id}-u`, width: 1280, height: 1280, file_size: size },
];

function message(id: number, fields: Partial<TelegramMessage>) {
  return { update_id: id, message: { message_id: id, date: 1700000000, from: { id: OWNER },
    chat: { id: OWNER, type: "private" }, ...fields } };
}

describe("解析附件", () => {
  it("照片取最大的尺寸；影片、檔案、GIF 保留檔名、MIME 與大小", () => {
    expect(messageAttachment({ photo: photo("p1") })).toEqual({ kind: "photo", fileId: "p1", uniqueId: "p1-u",
      name: "photo.jpg", mime: "image/jpeg", size: 200000, seconds: null });
    expect(messageAttachment({ video: { file_id: "v", file_unique_id: "vu", file_name: "a.mp4", mime_type: "video/mp4",
      file_size: 3 * MiB, duration: 42 } })).toMatchObject({ kind: "video", name: "a.mp4", mime: "video/mp4", size: 3 * MiB,
      seconds: 42 });
    expect(messageAttachment({ document: { file_id: "d", file_unique_id: "du", file_name: "x.png", mime_type: "image/png" } }))
      .toMatchObject({ kind: "document", name: "x.png", mime: "image/png", size: null });
    // Telegram 送 GIF 時 animation 與 document 會同時出現，以 animation 為準。
    const gif = { file_id: "g", file_unique_id: "gu", mime_type: "video/mp4", file_name: "g.mp4" };
    expect(messageAttachment({ animation: gif, document: gif })).toMatchObject({ kind: "animation" });
    expect(messageAttachment({ text: "沒有附件" })).toBeNull();
  });

  it("語音、音樂、貼圖、圓形影片不存檔，只回傳種類名稱", () => {
    expect(messageAttachment({ voice: { file_id: "x", file_unique_id: "y" } })).toEqual({ unsupported: "語音" });
    expect(messageAttachment({ audio: { file_id: "x", file_unique_id: "y" } })).toEqual({ unsupported: "音樂" });
    expect(messageAttachment({ sticker: { file_id: "x", file_unique_id: "y" } })).toEqual({ unsupported: "貼圖" });
    expect(messageAttachment({ video_note: { file_id: "x", file_unique_id: "y" } })).toEqual({ unsupported: "圓形影片" });
  });

  it("沒有網址的截圖是媒體分享：Key 依檔案；相簿的 Key 依 media_group_id", async () => {
    const { share } = await parseUpdate(message(1, { photo: photo("p1") }), OWNER, START);
    if (!share) throw new Error("沒有解析出分享");
    expect(share.kind).toBe("media");
    expect(share.events).toHaveLength(1);
    const [event] = share.events;
    expect(event).toMatchObject({ id: "42:1:1", originalUrl: "", media: true, attachment: { fileId: "p1" } });
    expect(event.key).toBe(await mediaKey({ uniqueId: "p1-u" }));
    expect(event.canonical).toBe(`telegram:${event.key}`);

    const album = await parseUpdate(message(2, { photo: photo("p2"), media_group_id: "g1" }), OWNER, START);
    expect(album.share?.mediaGroupId).toBe("g1");
    expect(album.share?.events[0]?.key).toBe(await mediaKey({ uniqueId: "p2-u" }, "g1"));
    expect(await mediaKey({ uniqueId: "a" }, "g1")).toBe(await mediaKey({ uniqueId: "b" }, "g1"));
  });

  it("說明文字有網址：附件跟著第一個網址；沒存檔的種類記在分享上", async () => {
    const { share } = await parseUpdate(message(3, { photo: photo("p3"), caption: "看 https://a.com/x https://b.com/y" }),
      OWNER, START);
    expect(share?.kind).toBe("links");
    expect(share?.events.map((e) => Boolean(e.attachment))).toEqual([true, false]);
    expect(share?.events[1]?.mediaElsewhere).toBe("https://a.com/x");

    const voice = await parseUpdate(message(4, { voice: { file_id: "v", file_unique_id: "vu" } }), OWNER, START);
    expect(voice.share).toMatchObject({ kind: "no_url", attachmentNote: "語音", events: [] });
    const voiceLink = await parseUpdate(message(5, { voice: { file_id: "v", file_unique_id: "vu" }, caption: "https://a.com" }),
      OWNER, START);
    expect(voiceLink.share).toMatchObject({ kind: "links", attachmentNote: "語音" });
  });
});

describe("頁面區塊", () => {
  const base = { id: "42:1:1", original_url: "", received_at: "2026-11-25T12:00:00.000Z",
    shared_at: "2026-11-25T12:00:00.000Z", raw_text: "" };
  const content = (blocks: NotionBlock[]) =>
    detail(blocks[0]).toggle.children.map((b) => b.paragraph.rich_text[0]?.text.content).join("");

  it("照片：收合區塊下方直接放圖片；沒有網址就不寫「原始網址」", () => {
    const blocks = eventBlocks({ ...base, attachment_kind: "photo", attachment_name: "photo.jpg", attachment_mime: "image/jpeg",
      attachment_size: 200000, attachment_state: "uploaded", upload_id: "up-1" });
    expect(detail(blocks[0]).toggle.rich_text[0]?.text.content).toBe(eventMarker("42:1:1"));
    expect(content(blocks)).not.toContain("原始網址");
    expect(content(blocks)).toContain("附件：照片（195 KB）");
    expect(blocks[1]).toEqual({ object: "block", type: "image",
      image: { type: "file_upload", file_upload: { id: "up-1" } } });
  });

  it("影片與其他檔案放成檔案區塊；圖片檔案（image/*）也直接顯示", () => {
    const video = eventBlocks({ ...base, attachment_kind: "video", attachment_name: "a.mp4", attachment_mime: "video/mp4",
      attachment_size: 3 * MiB, attachment_state: "uploaded", upload_id: "up-2" });
    expect(video[1]).toEqual({ object: "block", type: "file",
      file: { type: "file_upload", file_upload: { id: "up-2" }, name: "a.mp4" } });
    const png = eventBlocks({ ...base, attachment_kind: "document", attachment_name: "x.png", attachment_mime: "image/png",
      attachment_size: 1000, attachment_state: "uploaded", upload_id: "up-3" });
    expect(png[1]?.type).toBe("image");
  });

  it("沒下載的附件寫一行原因；附件在別頁時寫明", () => {
    const big = eventBlocks({ ...base, attachment_kind: "video", attachment_name: "big.mp4", attachment_mime: "video/mp4",
      attachment_size: 12.3 * MiB, attachment_state: "too_large" });
    expect(big).toHaveLength(2);
    expect(detail(big[1]).callout.rich_text[0]?.text.content)
      .toBe("未下載：big.mp4，12.3 MB，超過 Notion 單檔 5 MiB 上限，沒有下載。");
    const huge = eventBlocks({ ...base, attachment_kind: "video", attachment_name: "huge.mp4", attachment_size: 30 * MiB,
      attachment_state: "too_large_telegram" });
    expect(detail(huge[1]).callout.rich_text[0]?.text.content).toContain("超過 Telegram Bot 20 MB 下載上限");
    const elsewhere = eventBlocks({ ...base, original_url: "https://b.com", media_elsewhere: "https://a.com" });
    expect(elsewhere).toHaveLength(1);
    expect(content(elsewhere)).toContain("附件在 https://a.com 的頁面");
    const voice = eventBlocks({ ...base, original_url: "https://b.com", attachment_note: "語音" });
    expect(content(voice)).toContain("附件：語音（未保存）");
  });

  it("媒體分享的標題：種類＋台北時間；「標題：」照舊優先", () => {
    const event = { canonical: "telegram:abc", raw_text: "", shared_at: "2026-11-25T12:15:00.000Z", media: 1 };
    expect(localTitle({ ...event, attachment_kind: "photo" })).toBe("截圖 · 2026-11-25 20:15");
    expect(localTitle({ ...event, attachment_kind: "video" })).toBe("影片 · 2026-11-25 20:15");
    expect(localTitle({ ...event, attachment_kind: "document", attachment_name: "報告.pdf" })).toBe("檔案 · 報告.pdf");
    expect(localTitle({ ...event, attachment_kind: "photo", album: 1 })).toBe("相簿 · 2026-11-25 20:15");
    expect(localTitle({ ...event, attachment_kind: "photo", raw_text: "標題：IG 截圖" })).toBe("IG 截圖");
  });
});

describe("Telegram 檔案與 Notion 上傳", () => {
  const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

  it("getFile 回傳路徑與大小；下載超過上限就停止", async () => {
    const calls: Array<[string, string | undefined]> = [];
    const telegram = new Telegram("T", { wait: async () => {}, fetcher: async (input, init) => {
      const url = String(input);
      calls.push([url, init?.method]);
      if (url.endsWith("/getFile")) return ok({ ok: true, result: { file_id: "f", file_path: "photos/a.jpg", file_size: 3 } });
      return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-length": "3" } });
    } });
    expect(await telegram.getFile("f")).toEqual({ path: "photos/a.jpg", size: 3 });
    expect(new Uint8Array(await telegram.download("photos/a.jpg", 10))).toEqual(new Uint8Array([1, 2, 3]));
    expect(calls[1]?.[0]).toBe("https://api.telegram.org/file/botT/photos/a.jpg");
    await expect(telegram.download("photos/a.jpg", 2)).rejects.toMatchObject({ code: "file_too_large" });
  });

  it("下載失敗時錯誤不帶網址（網址裡有 token）", async () => {
    const telegram = new Telegram("SECRET", { wait: async () => {}, fetcher: async () => { throw new Error("boom https://x/botSECRET"); } });
    const error: unknown = await telegram.download("a", 10).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(JSON.stringify(error) + (error as ApiError).message).not.toContain("SECRET");
  });

  it("Notion 上傳：先建立、再以 multipart 傳送，回傳上傳 ID", async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined; headers: Headers }> = [];
    const notion = new Notion("N", "src", { wait: async () => {}, fetcher: async (input, init) => {
      const url = String(input);
      calls.push({ url, init, headers: new Headers(init?.headers) });
      if (url.endsWith("/file_uploads")) return ok({ id: "up-1", status: "pending" });
      return ok({ id: "up-1", status: "uploaded" });
    } });
    const id = await notion.upload({ name: "photo.jpg", mime: "image/jpeg", bytes: new Uint8Array([1, 2]) });
    expect(id).toBe("up-1");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ mode: "single_part", filename: "photo.jpg", content_type: "image/jpeg" });
    expect(calls[1]?.url).toBe("https://api.notion.com/v1/file_uploads/up-1/send");
    expect(calls[1]?.init?.body).toBeInstanceOf(FormData);
    expect(calls[1]?.headers.get("Content-Type")).toBeNull();
    expect(calls[1]?.headers.get("Notion-Version")).toBe("2026-03-11");
  });

  it("Notion 回應的狀態不是 uploaded 就丟錯", async () => {
    const notion = new Notion("N", "src", { wait: async () => {}, fetcher: async (url) =>
      ok(String(url).endsWith("/file_uploads") ? { id: "up-1" } : { id: "up-1", status: "failed" }) });
    await expect(notion.upload({ name: "a", mime: "image/png", bytes: new Uint8Array([1]) }))
      .rejects.toMatchObject({ code: "upload_not_confirmed" });
  });

  it("驗收模式的測試檔：PNG 與 PDF 可以下載；其他 file_id 視同 Telegram 拒絕", async () => {
    const files = fixtureFiles();
    const png = await files.getFile(FIXTURE_FILES.png);
    expect(new Uint8Array(await files.download(png.path, MAX_NOTION_FILE_BYTES)).slice(0, 4))
      .toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    await expect(files.getFile("other")).rejects.toMatchObject({ status: 400 });
  });

  it("驗收模式的測試影片要由 dev-entry 注入；沒注入時 fixture:mp4 視同不存在（不把 mp4 打包進正式 Worker）", async () => {
    const files = fixtureFiles();
    await expect(files.getFile(FIXTURE_FILES.mp4)).rejects.toMatchObject({ status: 400 });
    setFixtureVideo(new Uint8Array([1, 2, 3]));
    try {
      expect(await files.getFile(FIXTURE_FILES.mp4)).toEqual({ path: FIXTURE_FILES.mp4, size: 3 });
      expect([...await files.download(FIXTURE_FILES.mp4, 10)]).toEqual([1, 2, 3]);
    } finally { setFixtureVideo(null); }
  });
});

describe("回覆與狀態文字", () => {
  const done = { state: "done", reason: null, dependency_blocked: 0, original_url: "" };

  it("單則媒體分享：已存入並附上附件數量；沒存的附件另寫一行", () => {
    expect(batchReplyText({ messages: 1, noUrl: 0, events: [done], attachments: { saved: { photo: 1 }, skipped: 0 } }).text)
      .toBe("已存入 Notion 收件匣（1 張圖）。");
    expect(batchReplyText({ messages: 1, noUrl: 0, events: [done],
      attachments: { saved: { photo: 1, video: 1, document: 1, animation: 1 }, skipped: 1 } }).text)
      .toBe("已存入 Notion 收件匣（1 張圖、1 支影片、1 個檔案、1 個 GIF）。\n1 個附件超過 5 MiB，沒有存進 Notion。");
  });

  it("超過 Telegram 20 MB 的附件另外說明：開了 R2 也無法保存", () => {
    expect(batchReplyText({ messages: 1, noUrl: 0, events: [done], attachments: { saved: {}, skipped: 0, tooBig: 1 } }).text)
      .toBe("已存入 Notion 收件匣。\n1 個附件超過 Telegram Bot 20 MB 下載上限，無法保存。");
  });

  it("一批相簿：計數照舊，加一行附件；處理中的媒體事件列出「附件」而不是空網址", () => {
    const text = batchReplyText({ messages: 3, noUrl: 0, events: [done, done, done],
      attachments: { saved: { photo: 3 }, skipped: 0 } }).text;
    expect(text).toContain("已存入 Notion：3/3");
    expect(text).toContain("附件：3 張圖");
    const failed = batchReplyText({ messages: 2, noUrl: 0, attachments: { saved: {}, skipped: 0 },
      events: [done, { state: "blocked", reason: "x", dependency_blocked: 0, original_url: "" }] }).text;
    expect(failed).toContain("・附件（沒有網址）");
  });

  it("只有語音：說明不保存", () => {
    expect(batchReplyText({ messages: 1, noUrl: 1, noUrlNote: "語音", events: [] }).text)
      .toBe("收到語音；語音、音樂、貼圖與圓形影片目前不保存。這則沒有網址，沒有寫進 Notion。");
  });

  it("/status 列出沒存進 Notion 的附件數", () => {
    const base = { events: { done: 1 }, repliesNeedingCheck: 0, notion: { state: "ok" }, lastWrittenSeconds: 1,
      oldestWaitingSeconds: null };
    expect(statusText({ ...base, attachmentsSkipped: 2 })).toContain("附件：2 個超過 5 MiB，沒有存進 Notion");
    expect(statusText(base)).not.toContain("附件");
  });
});

// ---- DO 佇列裡的附件 ----

interface FakePage { id: string; key: string; markers: Set<string> }
type Written = ReadyEvent & { page: string };

class FakeNotion {
  token = "fake-token";
  source = "fake-source";
  pages = new Map<string, FakePage>();
  written: Written[] = [];
  uploads: Array<{ name: string; mime: string | null; bytes: Uint8Array }> = [];
  uploadFailure: ApiError | null = null;
  writeFailure: ApiError | null = null; // 下一次建頁／追加丟出的錯誤（只用一次）
  // 分類與讀取附件的測試才會補上這些方法。
  classificationSchema?: NotionClient["classificationSchema"];
  pageFields?: NotionClient["pageFields"];
  writeClassification?: NotionClient["writeClassification"];
  appendBlocks?: NotionClient["appendBlocks"];
  hasToggle?: NotionClient["hasToggle"];

  private page(id: string): FakePage {
    const page = this.pages.get(id);
    if (!page) throw new Error(`no fake page ${id}`);
    return page;
  }
  async find(key: string) { return [...this.pages.values()].find((p) => p.key === key)?.id ?? null; }
  async pageState() { return "live"; }
  async hasEvent(id: string, eventId: string) { return this.page(id).markers.has(eventId); }
  async upload(file: { name: string; mime: string | null; bytes: Uint8Array }) {
    if (this.uploadFailure) throw this.uploadFailure;
    this.uploads.push(file);
    return `up-${this.uploads.length}`;
  }
  async create(event: ReadyEvent) {
    if (this.writeFailure) { const error = this.writeFailure; this.writeFailure = null; throw error; }
    const id = `page-${this.pages.size + 1}`;
    this.pages.set(id, { id, key: event.source_key, markers: new Set([event.id]) });
    this.written.push({ page: id, ...event });
    return id;
  }
  async append(id: string, event: ReadyEvent) {
    this.page(id).markers.add(event.id);
    this.written.push({ page: id, ...event });
  }
}

class FakeFiles {
  calls: Array<string | null> = [];
  sizes: Record<string, number> = {};
  failure: ApiError | null = null;
  async getFile(fileId: string | null) {
    this.calls.push(fileId);
    if (this.failure) throw this.failure;
    if (fileId === "gone") throw new ApiError("remote_error", 400);
    return { path: `p/${fileId}`, size: this.sizes[fileId ?? ""] ?? 4 };
  }
  async download() { return new Uint8Array([1, 2, 3, 4]); }
}

async function setup() {
  const stub = env.INBOX.get(env.INBOX.newUniqueId());
  const clock = { now: START };
  const notion = new FakeNotion();
  const files = new FakeFiles();
  const sent: string[] = [];
  await runInDurableObject(stub, (instance) => {
    // 假 client 只實作這些流程會用到的方法，其餘不會被呼叫。
    instance.notion = notion as unknown as NotionClient;
    // 這組測試專門算每次 alarm 的寫入量與時序：關掉收到分享就立刻寫入（另有測試，#86 第二段）。
    instance.immediateWrite = false;
    instance.files = files;
    instance.telegram = { token: "fake", send: async (_c, text) => { sent.push(text); return 1; },
      edit: async (_c, text, id) => { sent.push(text); return id; }, notify: async () => 1 };
    instance.clock = () => clock.now;
  });
  let next = 1;
  return {
    stub, notion, files, sent, clock,
    async send(fields: Partial<TelegramMessage>) {
      const id = next++;
      const { updateId, share } = await parseUpdate(message(id, fields), OWNER, clock.now);
      return stub.ingest(updateId, share, new Date(clock.now * 1000).toISOString());
    },
    run: () => runInDurableObject(stub, (instance) => instance.alarm()),
    sql: (query: string, ...params: SqlStorageValue[]) => runInDurableObject(stub, (_i, state) => state.storage.sql.exec(query, ...params).toArray()),
  };
}

describe("DO：附件跟著事件寫入", () => {
  it("截圖：下載、上傳後才建頁；回覆「已存入（1 張圖）」", async () => {
    const t = await setup();
    await t.send({ photo: photo("p1") });
    await t.run();
    expect(t.files.calls).toEqual(["p1"]);
    expect(t.notion.uploads).toHaveLength(1);
    expect(t.notion.uploads[0]).toMatchObject({ name: "photo.jpg", mime: "image/jpeg" });
    expect(t.notion.written[0]).toMatchObject({ attachment_state: "uploaded", upload_id: "up-1", media: 1, original_url: "" });
    expect(await t.sql("SELECT state FROM events")).toEqual([{ state: "done" }]);
    t.clock.now += 20;
    await t.run();
    expect(t.sent.at(-1)).toBe("已存入 Notion 收件匣（1 張圖）。");
  });

  it("同一張圖重傳追加到原頁；相簿的每一張進同一頁", async () => {
    const t = await setup();
    await t.send({ photo: photo("p1") });
    await t.send({ photo: photo("p1") });
    await t.send({ photo: photo("a1"), media_group_id: "g" });
    await t.send({ photo: photo("a2"), media_group_id: "g" });
    await t.send({ photo: photo("a3"), media_group_id: "g" });
    for (let i = 0; i < 3; i++) await t.run();
    expect(t.notion.pages.size).toBe(2);
    expect(t.notion.written.map((w) => w.page)).toEqual(["page-1", "page-1", "page-2", "page-2", "page-2"]);
    expect(await t.sql("SELECT count(*) AS n FROM events WHERE state = 'done'")).toEqual([{ n: 5 }]);
  });

  it("相簿第一則有網址：整組跟著那個網址的頁面", async () => {
    const t = await setup();
    await t.send({ photo: photo("a1"), media_group_id: "g", caption: "https://example.com/post" });
    await t.send({ photo: photo("a2"), media_group_id: "g" });
    for (let i = 0; i < 2; i++) await t.run();
    expect(t.notion.pages.size).toBe(1);
    expect(t.notion.written.map((w) => w.upload_id)).toEqual(["up-1", "up-2"]);
  });

  it("超過 5 MiB 不下載，事件照常完成並記下原因；file_id 留著", async () => {
    const t = await setup();
    await t.send({ video: { file_id: "v", file_unique_id: "vu", file_name: "big.mp4", mime_type: "video/mp4", file_size: 12 * MiB } });
    await t.run();
    expect(t.files.calls).toEqual([]);
    expect(t.notion.written[0]).toMatchObject({ attachment_state: "too_large", upload_id: null });
    expect(await t.sql("SELECT state, file_id FROM events")).toEqual([{ state: "done", file_id: "v" }]);
  });

  it("大小未知時以 getFile 的大小判斷；Telegram 拒絕下載（400）時記為無法取得，分享照常寫入", async () => {
    const t = await setup();
    t.files.sizes["d"] = 30 * MiB;
    await t.send({ document: { file_id: "d", file_unique_id: "du", file_name: "x.zip" } });
    await t.send({ document: { file_id: "gone", file_unique_id: "gu", file_name: "y.pdf" } });
    await t.run();
    expect(t.notion.written.map((w) => w.attachment_state)).toEqual(["too_large_telegram", "unavailable"]);
  });

  it("Notion 上傳暫時失敗：事件退回 pending 重試，不建頁", async () => {
    const t = await setup();
    t.notion.uploadFailure = new ApiError("remote_error", 503);
    await t.send({ photo: photo("p1") });
    await t.run();
    expect(t.notion.pages.size).toBe(0);
    expect(await t.sql("SELECT state, reason FROM events")).toEqual([{ state: "pending", reason: "remote_error" }]);
    t.notion.uploadFailure = null;
    t.clock.now += 4000;
    await t.run();
    expect(await t.sql("SELECT state, attachment_state FROM events")).toEqual([{ state: "done", attachment_state: "uploaded" }]);
  });

  it("Notion 拒絕這個檔案（400）：記下原因，分享照常寫入", async () => {
    const t = await setup();
    t.notion.uploadFailure = new ApiError("remote_error", 400);
    await t.send({ document: { file_id: "z", file_unique_id: "zu", file_name: "a.zip", mime_type: "application/zip" } });
    await t.run();
    expect(await t.sql("SELECT state, attachment_state FROM events")).toEqual([{ state: "done", attachment_state: "rejected" }]);
    expect(detail(eventBlocks(t.notion.written[0]!)[1]).callout.rich_text[0]?.text.content).toContain("Notion 不接受這種檔案");
  });

  it("Notion 以其他 4xx（例如 413）拒絕上傳：同樣記為不接受，不卡住分享", async () => {
    const t = await setup();
    t.notion.uploadFailure = new ApiError("remote_error", 413);
    await t.send({ photo: photo("p1") });
    await t.run();
    expect(await t.sql("SELECT state, attachment_state FROM events")).toEqual([{ state: "done", attachment_state: "rejected" }]);
  });

  it("Telegram 一直暫時失敗：重試幾次後記為無法取得，分享照常寫入", async () => {
    const t = await setup();
    t.files.failure = new ApiError("network");
    await t.send({ photo: photo("p1"), caption: "https://example.com/a" });
    for (let i = 0; i < TELEGRAM_FILE_ATTEMPTS; i++) {
      await t.run();
      t.clock.now += 4000;
    }
    expect(await t.sql("SELECT state, attachment_state, attempts FROM events"))
      .toEqual([{ state: "done", attachment_state: "unavailable", attempts: TELEGRAM_FILE_ATTEMPTS }]);
    expect(t.notion.pages.size).toBe(1);
  });

  it("寫入時被 Notion 以 400 拒絕：附件標成不接受、清掉上傳，下次只寫文字", async () => {
    const t = await setup();
    t.notion.writeFailure = new ApiError("remote_error", 400);
    await t.send({ photo: photo("p1") });
    await t.run();
    expect(await t.sql("SELECT state, reason, attachment_state, upload_id FROM events"))
      .toEqual([{ state: "pending", reason: "attachment_rejected", attachment_state: "rejected", upload_id: null }]);
    t.clock.now += 60;
    await t.run();
    expect(t.notion.written[0]).toMatchObject({ attachment_state: "rejected", upload_id: null });
    expect(await t.sql("SELECT state FROM events")).toEqual([{ state: "done" }]);
  });

  it("上傳超過 50 分鐘還沒寫成：重新上傳，不用過期的上傳 ID", async () => {
    const t = await setup();
    await t.send({ photo: photo("p1") });
    await runInDurableObject(t.stub, (_i, state) => state.storage.sql.exec(
      "UPDATE events SET attachment_state = 'uploaded', upload_id = 'old', uploaded_at = ?", START - 3600));
    await t.run();
    expect(t.notion.written[0].upload_id).toBe("up-1");
  });

  it("有附件的事件算兩個名額：一次 alarm 最多處理 2 個", async () => {
    const t = await setup();
    for (const id of ["p1", "p2", "p3"]) await t.send({ photo: photo(id) });
    await t.run();
    expect(await t.sql("SELECT count(*) AS n FROM events WHERE state = 'done'")).toEqual([{ n: 2 }]);
  });

  it("只有語音：不寫 Notion，回覆說明不保存", async () => {
    const t = await setup();
    await t.send({ voice: { file_id: "v", file_unique_id: "vu" } });
    t.clock.now += 20;
    await t.run();
    expect(t.notion.pages.size).toBe(0);
    expect(t.sent).toEqual(["收到語音；語音、音樂、貼圖與圓形影片目前不保存。這則沒有網址，沒有寫進 Notion。"]);
  });

  it("說明文字有兩個網址：圖只上傳一次，第二個網址的事件記下附件在哪", async () => {
    const t = await setup();
    await t.send({ photo: photo("p1"), caption: "https://a.com/x https://b.com/y" });
    await t.run();
    expect(t.notion.uploads).toHaveLength(1);
    expect(t.notion.written.map((w) => [w.attachment_state, w.media_elsewhere])).toEqual([["uploaded", null], [null, "https://a.com/x"]]);
  });
});

describe("DO：媒體分享的分類", () => {
  async function classified(fields: Partial<TelegramMessage>) {
    const t = await setup();
    const calls: ClassifyPrompt[] = [];
    const writes: Array<Parameters<NotionClient["writeClassification"]>[1]> = [];
    await runInDurableObject(t.stub, (instance) => {
      instance.classifier = { name: "fake-model", classify: async (prompt) => { calls.push(prompt);
        return { raw: { category: "學習資源", adoption: "觀察", summary: "教學。", tags: [], confidence: 0.9 }, costUsd: 0 }; } };
      instance.fetchMeta = async () => { throw new Error("不該抓網頁"); };
      t.notion.classificationSchema = async () => ({ tags: [], missing: [] });
      t.notion.pageFields = async () => ({ ...UNCLASSIFIED });
      t.notion.writeClassification = async (_page, data) => { writes.push(data); };
    });
    await t.send(fields);
    for (let i = 0; i < 2; i++) await t.run();
    return { calls, writes };
  }

  it("沒有說明文字：不呼叫模型，直接寫待補資料與「只有截圖，尚未讀圖」", async () => {
    const { calls, writes } = await classified({ photo: photo("p1") });
    expect(calls).toEqual([]);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ scope: "只有截圖，尚未讀圖", model: "gleaner:未讀圖",
      result: { category: "待補資料", adoption: "不適用", tags: [], confidence: 0 } });
  });

  it("相簿第一則有網址：網址頁的分類用那個網址，不用後面照片的空網址", async () => {
    const t = await setup();
    const calls: Array<ClassifyPrompt | { fetched: string }> = [];
    await runInDurableObject(t.stub, (instance) => {
      instance.classifier = { name: "fake-model", classify: async (prompt) => { calls.push(prompt);
        return { raw: { category: "學習資源", adoption: "觀察", summary: "教學。", tags: [], confidence: 0.9 }, costUsd: 0 }; } };
      instance.fetchMeta = async (url) => { calls.push({ fetched: url }); return null; };
      t.notion.classificationSchema = async () => ({ tags: [], missing: [] });
      t.notion.pageFields = async () => ({ ...UNCLASSIFIED });
      t.notion.writeClassification = async () => {};
    });
    await t.send({ photo: photo("a1"), media_group_id: "g", caption: "https://example.com/post" });
    await t.send({ photo: photo("a2"), media_group_id: "g" });
    for (let i = 0; i < 3; i++) await t.run();
    expect(calls[0]).toEqual({ fetched: "https://example.com/post" });
    const second = calls[1];
    expect(second && "user" in second ? second.user : undefined).toContain("網址：https://example.com/post");
  });

  it("影片、相簿、檔案的閱讀範圍依種類寫，不一律寫「截圖」", async () => {
    const video = await classified({ video: { file_id: "v", file_unique_id: "vu", mime_type: "video/mp4", file_size: 1000 } });
    expect(video.writes[0]).toMatchObject({ scope: "只有影片，尚未讀取內容", result: { summary: "只有影片，尚未讀取內容。" } });
    const album = await classified({ photo: photo("a1"), media_group_id: "g" });
    expect(album.writes[0].scope).toBe("只有相簿，尚未讀圖");
    const file = await classified({ document: { file_id: "d", file_unique_id: "du", file_name: "a.pdf", file_size: 10 } });
    expect(file.writes[0].scope).toBe("只有檔案，尚未讀取內容");
  });

  it("有說明文字：用文字分類，不抓網頁", async () => {
    const { calls, writes } = await classified({ photo: photo("p1"), caption: "Claude Code 教學截圖" });
    expect(calls).toHaveLength(1);
    expect(calls[0].user).toContain("使用者備註：Claude Code 教學截圖");
    expect(calls[0].user).not.toContain("網址：telegram:");
    expect(writes[0]).toMatchObject({ scope: "分享備註（附件尚未讀圖）", result: { category: "學習資源" } });
  });
});

describe("DO：讀取附件內容（階段 (c) 第 2 步）", () => {
  const video = (id: string, seconds = 65) => ({ file_id: id, file_unique_id: `${id}-u`, mime_type: "video/mp4", file_size: 3 * MiB,
    duration: seconds });

  async function reading({ transcript = "大家好，今天介紹如何用 Cloudflare Workers 打造一個收件匣機器人，把分享存進 Notion。",
    transcribeFailures = 0 } = {}) {
    const t = await setup();
    const calls = {
      prompts: [] as ClassifyPrompt[], transcribe: 0, frames: 0, downloads: 0,
      describe: [] as Array<{ count: number; fromVideo: boolean | undefined }>,
      blocks: [] as Array<{ page: string; blocks: NotionBlock[] }>,
      writes: [] as Array<Parameters<NotionClient["writeClassification"]>[1]>,
      checks: 0,
    };
    let failures = transcribeFailures;
    await runInDurableObject(t.stub, (instance) => {
      instance.classifier = { name: "fake-model", classify: async (prompt) => { calls.prompts.push(prompt);
        return { raw: { category: "學習資源", adoption: "觀察", summary: "教學。", tags: [], confidence: 0.9 }, costUsd: 0 }; } };
      instance.reader = {
        transcribeName: "whisper", visionName: "gemma", canExtractFrames: true,
        transcribe: async () => {
          calls.transcribe++;
          if (failures-- > 0) throw new ApiError("transcribe_error", 503);
          return { text: transcript, seconds: 64.6 };
        },
        frames: async () => { calls.frames++; return [new Uint8Array([1]), new Uint8Array([2]), new Uint8Array([3])]; },
        describe: async (images, _mime, fromVideo) => { calls.describe.push({ count: images.length, fromVideo });
          return fromVideo ? "簡報畫面，標題寫著 Gleaner" : "一張架構圖"; },
      };
      instance.fetchMeta = async () => null;
      t.notion.classificationSchema = async () => ({ tags: [], missing: [] });
      t.notion.pageFields = async () => ({ ...UNCLASSIFIED });
      t.notion.writeClassification = async (_page, data) => { calls.writes.push(data); };
      t.notion.appendBlocks = async (page, blocks) => { calls.blocks.push({ page, blocks: blocks as NotionBlock[] }); };
      // 依標記查：同一頁已經有這個收合區塊才算寫過。
      t.notion.hasToggle = async (page, marker) => {
        calls.checks++;
        return calls.blocks.some((b) => b.page === page
          && b.blocks.some((x) => (x as Partial<Detail>).toggle?.rich_text[0]?.text.content === marker));
      };
    });
    return { t, calls };
  }
  const runAll = async (t: Awaited<ReturnType<typeof setup>>, times = 3) => { for (let i = 0; i < times; i++) { await t.run(); t.clock.now += 3600; } };

  describe("X 貼文的影片（階段 (c) 第 3 步）", () => {
    const xMeta = (seconds = 64) => ({ kind: "x_post", title: "", author: "作者 @a", description: "貼文全文", quoted: "",
      video: { url: "https://video.twimg.com/a.mp4", seconds, gif: false }, skipped: null, finalUrl: "https://x.com/a/status/1" });
    async function xReading(meta: PageMeta,
      download: (url: string, maxBytes: number) => Promise<Uint8Array> = async () => new Uint8Array([1, 2, 3])) {
      const r = await reading();
      await runInDurableObject(r.t.stub, (instance) => {
        instance.fetchMeta = async () => meta;
        instance.downloadVideo = async (url, maxBytes) => { r.calls.downloads++; return download(url, maxBytes); };
      });
      return r;
    }

    it("下載影片轉逐字稿、寫進頁面，連同貼文全文一起分類；重新分類時不重讀", async () => {
      const { t, calls } = await xReading(xMeta());
      await t.send({ text: "https://x.com/a/status/1" });
      await runAll(t);
      expect([calls.downloads, calls.transcribe]).toEqual([1, 1]);
      // 逐字稿一個收合區塊，網址讀到的貼文全文一個（#32）。
      expect(calls.blocks).toHaveLength(2);
      expect(JSON.stringify(calls.blocks[0].blocks)).toContain("inbox-reading:");
      expect(JSON.stringify(calls.blocks[1].blocks)).toContain("inbox-reading:link:");
      expect(calls.prompts[0].user).toContain("貼文內容：貼文全文");
      expect(calls.prompts[0].user).toContain("影片 1 逐字稿（1 分 05 秒）：大家好");
      expect(calls.writes[0]).toMatchObject({ scope: "網址＋X 貼文全文與作者＋影片逐字稿（1 分 05 秒）", model: "fake-model＋whisper" });

      await t.send({ text: "補充備註 https://x.com/a/status/1" });
      await runAll(t);
      expect(calls.writes).toHaveLength(2);
      // 重新分類時兩個區塊都不重複寫。
      expect([calls.downloads, calls.transcribe, calls.blocks.length]).toEqual([1, 1, 2]);
      expect(calls.prompts[1].user).toContain("影片 1 逐字稿");
    });

    it("IG Reels 的影片走同一條路：下載、轉逐字稿、連同 caption 一起分類", async () => {
      const igMeta = { kind: "instagram", title: "", author: "@a", description: "caption 內容",
        video: { url: "https://scontent.cdninstagram.com/v/a.mp4", seconds: 20, gif: false }, skipped: null,
        finalUrl: "https://www.instagram.com/reel/AbCdE12345/" };
      const { t, calls } = await xReading(igMeta);
      await t.send({ text: "https://www.instagram.com/reel/AbCdE12345/" });
      await runAll(t);
      expect([calls.downloads, calls.transcribe]).toEqual([1, 1]);
      expect(calls.prompts[0].user).toContain("貼文內容：caption 內容");
      expect(calls.writes[0].scope).toBe("網址＋IG 貼文說明與作者＋影片逐字稿（1 分 05 秒）");
    });

    it("超過 10 分鐘不下載；下載被拒（404）記為讀取失敗；兩者都照常分類", async () => {
      const long = await xReading(xMeta(700));
      await long.t.send({ text: "https://x.com/a/status/1" });
      await runAll(long.t);
      expect(long.calls.downloads).toBe(0);
      expect(long.calls.writes[0].scope).toBe("網址＋X 貼文全文與作者（1 支影片超過 10 分鐘未讀）");

      const gone = await xReading(xMeta(), async () => { throw new ApiError("video_download_error", 404); });
      await gone.t.send({ text: "https://x.com/a/status/1" });
      await runAll(gone.t);
      expect(gone.calls.transcribe).toBe(0);
      expect(gone.calls.writes[0].scope).toBe("網址＋X 貼文全文與作者（1 個附件讀取失敗）");
    });

    it("下載暫時失敗：交給分類重試，第二次成功就照常寫入", async () => {
      let fail = 1;
      const { t, calls } = await xReading(xMeta(), async () => {
        if (fail-- > 0) throw new ApiError("video_download_error", 503);
        return new Uint8Array([1]);
      });
      await t.send({ text: "https://x.com/a/status/1" });
      await runAll(t, 6);
      expect(calls.downloads).toBe(2);
      expect(calls.writes).toHaveLength(1);
      expect(calls.writes[0].scope).toContain("影片逐字稿");
    });
  });

  it("影片：轉逐字稿、寫進頁面，再用逐字稿分類", async () => {
    const { t, calls } = await reading();
    await t.send({ video: video("v1") });
    await runAll(t);
    expect(calls.transcribe).toBe(1);
    expect(calls.frames).toBe(0);
    expect(calls.blocks).toHaveLength(1);
    expect(JSON.stringify(calls.blocks[0].blocks)).toContain("打造一個收件匣機器人");
    expect(calls.prompts[0].user).toContain("影片 1 逐字稿（1 分 05 秒）：大家好");
    expect(calls.writes[0]).toMatchObject({ scope: "影片逐字稿（1 分 05 秒）", model: "fake-model＋whisper",
      result: { category: "學習資源" } });
    // 寫入前一律查一次標記（#48：嘗試次數會被 /retry 等歸零，第一次也可能已經寫過）。
    expect(calls.checks).toBe(1);
  });

  it("沒有旁白的影片：逐字稿太短就抽畫面看圖；GIF 直接看畫面", async () => {
    const silent = await reading({ transcript: "嗯" });
    await silent.t.send({ video: video("v1") });
    await runAll(silent.t);
    expect(silent.calls.describe).toEqual([{ count: 3, fromVideo: true }]);
    expect(silent.calls.writes[0]).toMatchObject({ scope: "影片逐字稿（1 分 05 秒）＋影片畫面（3 張）",
      model: "fake-model＋whisper＋gemma" });
    const noisy = await reading({ transcript: "我會說什麼? 我會說什麼? 我會說什麼? 我會說什麼? 我會說什麼? 我會說什麼?" });
    await noisy.t.send({ video: video("v1") });
    await runAll(noisy.t);
    expect(noisy.calls.describe).toEqual([{ count: 3, fromVideo: true }]);
    expect(noisy.calls.writes[0].scope).toBe("影片畫面（3 張）");
    const gif = await reading();
    await gif.t.send({ animation: { file_id: "g", file_unique_id: "gu", mime_type: "video/mp4", duration: 3 } });
    await runAll(gif.t);
    expect(gif.calls.transcribe).toBe(0);
    expect(gif.calls.writes[0].scope).toBe("影片畫面（3 張）");
  });

  it("相簿 5 張：只讀前 4 張，閱讀範圍註明另有 1 張沒讀", async () => {
    const { t, calls } = await reading();
    for (let i = 1; i <= 5; i++) await t.send({ photo: photo(`a${i}`), media_group_id: "g" });
    await runAll(t, 4);
    expect(calls.describe).toHaveLength(4);
    expect(calls.blocks).toHaveLength(4);
    expect(calls.writes.at(-1)?.scope).toBe("圖片內容（4 張）（另有 1 個附件未讀）");
    expect(calls.prompts.at(-1)?.user).toContain("圖片 4：一張架構圖");
  });

  it("超過 10 分鐘的影片不下載、不轉寫；沒有說明文字時照舊寫待補資料並註明原因", async () => {
    const { t, calls } = await reading();
    await t.send({ video: video("long", 900) });
    await runAll(t);
    expect(calls.transcribe).toBe(0);
    expect(calls.prompts).toEqual([]);
    expect(calls.writes[0]).toMatchObject({ scope: "只有影片，尚未讀取內容（1 支影片超過 10 分鐘未讀）",
      result: { category: "待補資料" } });
  });

  it("轉寫一直失敗：重試 3 次後放棄讀取，用其他資料照常分類", async () => {
    const { t, calls } = await reading({ transcribeFailures: 10 });
    await t.send({ video: video("v1"), caption: "Cloudflare 教學影片" });
    await runAll(t, 6);
    expect(calls.transcribe).toBe(3);
    expect(calls.prompts).toHaveLength(1);
    expect(calls.writes[0].scope).toBe("分享備註（附件尚未讀圖）（1 個附件讀取失敗）");
    const [row] = await t.sql("SELECT understand_state FROM events");
    expect(row.understand_state).toBe("failed");
  });

  it("逐字稿寫進頁面後分類失敗：重試時先查證，不重複寫逐字稿，也不重新轉寫", async () => {
    const { t, calls } = await reading();
    let fail = true;
    t.notion.writeClassification = async (_page, data) => {
      if (fail) { fail = false; throw new ApiError("remote_error", 500); }
      calls.writes.push(data);
    };
    await t.send({ video: video("v1") });
    await runAll(t, 4);
    expect(calls.transcribe).toBe(1);
    expect(calls.blocks).toHaveLength(1);
    expect(calls.writes).toHaveLength(1);
  });

  it("這次 alarm 已經寫過事件時，讀附件留到下一次（維持在 subrequest 上限內）", async () => {
    const { t, calls } = await reading();
    await t.send({ video: video("v1") });
    await t.run();
    expect(calls.transcribe).toBe(0);
    await t.run();
    expect(calls.transcribe).toBe(1);
  });
});
