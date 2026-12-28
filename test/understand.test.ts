// 讀取附件內容（階段 (c) 第 2 步）：純函式與模型呼叫的格式。DO 流程的測試在 media.test.ts 的「讀取附件內容」。
import { describe, expect, it } from "vitest";
import { MAX_VIDEO_SECONDS, formatDuration, frameTimes, looksHallucinated, promptLines, readKind, readingBlock, readingMarker, readingParts,
  unreadNote } from "../src/core/understand.ts";
import { MediaReader, TRANSCRIBE_MODEL, VISION_MODEL, readerFromEnv } from "../src/reader.ts";
import { ApiError } from "../src/http.ts";
import type { ReadItem } from "../src/core/understand.ts";
import type { NotionBlock } from "../src/core/notion-text.ts";

// 測試只關心部分欄位：補上必填的 id 與 visual_images。
const item = (fields: Partial<ReadItem>): ReadItem => ({ id: "x", visual_images: 0, ...fields });
// 假的 Media binding 與 env 只實作測試用到的方法，所以轉成完整型別。
const asMedia = (m: object): MediaBinding => m as unknown as MediaBinding;
const asEnv = (e: object): Partial<Env> => e as unknown as Partial<Env>;
/**
 * 假的 Media binding，每一步都回傳要釋放的 stub（同正式環境的 env.MEDIA）。open 是還沒釋放的步驟：
 * 剩下任何一個，Durable Object 就不能休眠（#332）。
 */
function trackedMedia(respond: () => Promise<Response>): { media: MediaBinding; opened: string[]; open: Set<object> } {
  const opened: string[] = [];
  const open = new Set<object>();
  const stub = <T extends object>(name: string, value: T): T => {
    opened.push(name);
    open.add(value);
    return Object.assign(value, { [Symbol.dispose]: () => { open.delete(value); } });
  };
  const output = () => stub("output", { response: () => stub("response", respond()) });
  const media = { input: () => stub("input", { output, transform: () => stub("transform", { output }) }) };
  return { media: asMedia(media), opened, open };
}
/** 記下模型呼叫與輸出設定的假 binding 資料。 */
interface Call { model: string; input: Record<string, unknown> }
type Toggle = { rich_text: Array<{ text: { content: string } }>; children: Array<{ paragraph: { rich_text: Array<{ text: { content: string } }> } }> };

describe("讀取附件：純函式", () => {
  it("影片、GIF、圖片要讀，PDF 不讀；檔案依 MIME 判斷", () => {
    expect(readKind({ attachment_kind: "video" })).toBe("video");
    expect(readKind({ attachment_kind: "document", attachment_mime: "video/quicktime" })).toBe("video");
    expect(readKind({ attachment_kind: "animation" })).toBe("gif");
    expect(readKind({ attachment_kind: "photo" })).toBe("image");
    expect(readKind({ attachment_kind: "document", attachment_mime: "image/png" })).toBe("image");
    expect(readKind({ attachment_kind: "document", attachment_mime: "application/pdf" })).toBeNull();
    expect(readKind({ attachment_kind: null })).toBeNull();
  });

  it("時間寫成「45 秒」「1 分 05 秒」；畫面取 1/4、1/2、3/4，長度不明時取前幾秒", () => {
    expect(formatDuration(45.4)).toBe("45 秒");
    expect(formatDuration(65)).toBe("1 分 05 秒");
    expect(formatDuration(null)).toBe("0 秒");
    expect(frameTimes(40)).toEqual(["10s", "20s", "30s"]);
    expect(frameTimes(null)).toEqual(["0s", "1s", "2s"]);
  });

  it("閱讀範圍列出讀到的種類與長度；沒讀到的另外說明", () => {
    const video = item({ read_kind: "video", transcript: "大家好", transcript_seconds: 65, visual: null, visual_images: 0 });
    const silent = item({ read_kind: "video", transcript: null, visual: "畫面", visual_images: 3 });
    const image = item({ read_kind: "image", visual: "截圖", visual_images: 1 });
    expect(readingParts([video])).toBe("影片逐字稿（1 分 05 秒）");
    expect(readingParts([video, { ...video, transcript_seconds: 10 }])).toBe("影片逐字稿（2 支，1 分 15 秒）");
    expect(readingParts([silent, image, image])).toBe("影片畫面（3 張）＋圖片內容（2 張）");
    expect(readingParts([item({ read_kind: "image", understand_state: "failed" })])).toBeNull();
    expect(unreadNote([item({ understand_state: "too_long" }), item({ understand_state: "failed" })], 2))
      .toBe(`1 支影片超過 ${MAX_VIDEO_SECONDS / 60} 分鐘未讀，1 個附件讀取失敗，另有 2 個附件未讀`);
    expect(unreadNote([item({ understand_state: "done" })])).toBe("");
  });

  it("給模型看的逐字稿合計最多 3,000 字；圖片描述標成「圖片 N」", () => {
    const long = item({ read_kind: "video", transcript: "字".repeat(5000), transcript_seconds: 300 });
    const lines = promptLines([long, item({ read_kind: "video", transcript: "第二支", transcript_seconds: 5 }),
      item({ read_kind: "image", visual: "一張架構圖" })]);
    expect(lines[0]).toMatch(/^影片 1 逐字稿（5 分 00 秒）：字+…$/u);
    expect(lines[0]!.length).toBeLessThan(3100);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe("圖片 3：一張架構圖");
  });

  it("寫進 Notion 的區塊：標記＋全文，切成 1,800 字以內的段落", () => {
    const block = readingBlock({ id: "1:2:1", read_kind: "video", transcript: "字".repeat(4000), transcript_seconds: 70,
      visual: "畫面說明", visual_images: 3 }) as NotionBlock & { toggle: Toggle };
    expect(block.toggle.rich_text[0]!.text.content).toBe(readingMarker("1:2:1"));
    const texts = block.toggle.children.map((c) => c.paragraph.rich_text[0]!.text.content);
    expect(texts.every((t) => t.length <= 1800)).toBe(true);
    expect(texts.join("")).toContain("影片逐字稿（1 分 10 秒，Whisper 自動轉寫）");
    expect(texts.join("")).toContain("影片畫面（3 張）（看圖模型描述）：\n畫面說明");
    expect(readingBlock(item({ id: "x", read_kind: "image", understand_state: "failed" }))).toBeNull();
  });
});

describe("讀取附件：模型呼叫", () => {
  it("Whisper 收 mp4 的 base64 與繁體提示；回傳整理過的文字與長度", async () => {
    const calls: Call[] = [];
    const reader = new MediaReader({ run: async (model: string, input: Record<string, unknown>) => { calls.push({ model, input });
      return { text: "  大家好，\n今天  介紹 ", transcription_info: { duration: 16.6 } }; } });
    expect(await reader.transcribe(new Uint8Array([1, 2, 3]))).toEqual({ text: "大家好， 今天 介紹", seconds: 16.6 });
    expect(calls[0]!.model).toBe(TRANSCRIBE_MODEL);
    expect(calls[0]!.input).toMatchObject({ audio: "AQID", initial_prompt: "以下是台灣繁體中文的影片逐字稿。", vad_filter: true });
  });

  it("看圖：圖片放成 data URI、關閉推理；模型錯誤轉成暫時性錯誤", async () => {
    const calls: Call[] = [];
    const reader = new MediaReader({ run: async (model: string, input: Record<string, unknown>) => { calls.push({ model, input });
      return { choices: [{ message: { content: " 一張截圖 " } }] }; } });
    expect(await reader.describe([new Uint8Array([1, 2, 3])], "image/png")).toBe("一張截圖");
    expect(calls[0]!.model).toBe(VISION_MODEL);
    const messages = calls[0]!.input["messages"] as Array<{ content: unknown[] }>;
    expect(calls[0]!.input["chat_template_kwargs"]).toEqual({ enable_thinking: false });
    expect(messages[0]!.content[1]).toEqual({ type: "image_url", image_url: { url: "data:image/png;base64,AQID" } });
    const broken = new MediaReader({ run: async () => { throw new Error("boom"); } });
    await expect(broken.describe([new Uint8Array([1])])).rejects.toMatchObject({ code: "vision_error", status: 503 });
    await expect(broken.transcribe(new Uint8Array([1]))).rejects.toBeInstanceOf(ApiError);
  });

  it("模型或抽畫面一直不回應：逾時轉成暫時性錯誤，不卡住 alarm（#42）", async () => {
    const never = { run: () => new Promise(() => {}) };
    const stuckMedia = { input: () => ({ transform: () => ({ output: () => ({ response: () => new Promise(() => {}) }) }) }) };
    const reader = new MediaReader(never, asMedia(stuckMedia), { timeoutMs: 20 });
    await expect(reader.transcribe(new Uint8Array([1]))).rejects.toMatchObject({ status: 503 });
    await expect(reader.describe([new Uint8Array([1])])).rejects.toMatchObject({ code: "vision_error", status: 503 });
    await expect(reader.frames(new Uint8Array([1]), 10)).rejects.toMatchObject({ code: "frame_error", status: 503 });
  });

  it("Whisper 讀不了 mp4 的音訊（3030，IG Reels）：抽 m4a 再讀；抽不出音訊當作沒有旁白；其他錯誤照常重試", async () => {
    const decodeError = new Error("3030: Failed to decode audio file. Ensure it is a valid audio format.");
    const inputs: unknown[] = [];
    const ai = { run: async (_model: string, input: Record<string, unknown>) => {
      inputs.push(input["audio"]);
      if (input["audio"] === "AQID") throw decodeError;
      return { text: "旁白", transcription_info: { duration: 20 } };
    } };
    const outputs: Array<Record<string, unknown>> = [];
    const media = { input: () => ({ output: (o: Record<string, unknown>) => { outputs.push(o); return { response: async () => new Response(new Uint8Array([7])) }; } }) };
    expect(await new MediaReader(ai, asMedia(media)).transcribe(new Uint8Array([1, 2, 3]))).toEqual({ text: "旁白", seconds: 20 });
    expect(outputs).toEqual([{ mode: "audio", format: "m4a" }]);
    expect(inputs).toEqual(["AQID", "Bw=="]);

    const noAudio = { input: () => ({ output: () => ({ response: async () => { throw new Error("no audio track"); } }) }) };
    expect(await new MediaReader(ai, asMedia(noAudio)).transcribe(new Uint8Array([1, 2, 3]))).toEqual({ text: "", seconds: null });
    // 沒有 Media binding，或錯誤不是 3030（例如暫時性故障）：丟出暫時性錯誤，交給重試。
    await expect(new MediaReader(ai).transcribe(new Uint8Array([1, 2, 3]))).rejects.toMatchObject({ code: "transcribe_error" });
    const flaky = { run: async () => { throw new Error("5xx"); } };
    await expect(new MediaReader(flaky, asMedia(media)).transcribe(new Uint8Array([1]))).rejects.toMatchObject({ code: "transcribe_error" });
    // 抽畫面熔斷時也不抽音訊（同樣消耗 Media Transformations 額度，#48）：丟出 media_paused，等額度重置後再讀（#58）。
    const paused = new MediaReader(ai, asMedia(media));
    paused.framesPaused = true;
    expect(paused.mediaPaused).toBe(true);
    outputs.length = 0;
    await expect(paused.transcribe(new Uint8Array([1, 2, 3]))).rejects.toMatchObject({ code: "media_paused" });
    expect(outputs).toEqual([]);
    expect(new MediaReader(ai).mediaPaused).toBe(false);
  });

  it("抽畫面：沒有 Media binding 時不抽；有時取 3 張 JPEG", async () => {
    expect(await new MediaReader({ run: async () => ({}) }).frames(new Uint8Array([1]), 10)).toEqual([]);
    const outputs: Array<Record<string, unknown>> = [];
    const media = { input: () => ({ transform: () => ({ output: (o: Record<string, unknown>) => { outputs.push(o);
      return { response: async () => new Response(new Uint8Array([9])) }; } }) }) };
    const frames = await new MediaReader({ run: async () => ({}) }, asMedia(media)).frames(new Uint8Array([1]), 40);
    expect(frames).toHaveLength(3);
    expect(outputs.map((o) => o["time"])).toEqual(["10s", "20s", "30s"]);
    expect(outputs[0]).toMatchObject({ mode: "frame", format: "jpg" });
  });

  it("Media 的每一步用完都釋放：成功、失敗、逾時都一樣，否則 Durable Object 不能休眠（#332）", async () => {
    const steps = ["input", "transform", "output", "response"];
    const undecodable = { run: async () => { throw new Error("3030: Failed to decode audio file."); } };
    const ok = trackedMedia(async () => new Response(new Uint8Array([9])));
    await new MediaReader(undecodable, ok.media).frames(new Uint8Array([1]), 40);
    expect(ok.opened).toEqual([...steps, ...steps, ...steps]);
    expect(ok.open.size).toBe(0);

    const audio = trackedMedia(async () => new Response(new Uint8Array([9])));
    await expect(new MediaReader(undecodable, audio.media).transcribe(new Uint8Array([1]))).rejects.toMatchObject({ code: "transcribe_error" });
    expect(audio.opened).toEqual(["input", "output", "response"]);
    expect(audio.open.size).toBe(0);

    const broken = trackedMedia(async () => { throw new Error("boom"); });
    await expect(new MediaReader(undecodable, broken.media).frames(new Uint8Array([1]), 40)).rejects.toMatchObject({ code: "frame_error" });
    expect(broken.opened).toEqual(steps);
    expect(broken.open.size).toBe(0);

    const stuck = trackedMedia(() => new Promise(() => {}));
    await expect(new MediaReader(undecodable, stuck.media, { timeoutMs: 20 }).frames(new Uint8Array([1]), 40)).rejects.toMatchObject({ code: "frame_error" });
    expect(stuck.opened).toEqual(steps);
    expect(stuck.open.size).toBe(0);
  });

  it("分類沒開時不讀附件", () => {
    expect(readerFromEnv(asEnv({ GLEANER_CLASSIFY: "0", AI: { run() {} } }))).toBeNull();
    expect(readerFromEnv(asEnv({ GLEANER_CLASSIFY: "1", AI: { run() {} } }))!.canExtractFrames).toBe(false);
    expect(readerFromEnv(asEnv({ GLEANER_CLASSIFY: "1", AI: { run() {} }, MEDIA: { input() {} } }))!.canExtractFrames).toBe(true);
  });
});

describe("Whisper 幻覺", () => {
  it("同一句重複多次視為沒有旁白；一般逐字稿不受影響", () => {
    expect(looksHallucinated("我只會有很多人在一起。 我會說什麼? 我會說什麼? 我會說什麼? 我會說什麼? 我會說什麼? 我會說什麼? 我會說什麼?"))
      .toBe(true);
    expect(looksHallucinated("大家好，今天介紹如何用 Cloudflare Workers 打造一個收件匣機器人，把分享存進 Notion。")).toBe(false);
    expect(looksHallucinated("好。好。")).toBe(false);
    expect(looksHallucinated("")).toBe(false);
  });
});
