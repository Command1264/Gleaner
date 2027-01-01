// 讀附件內容的模型呼叫（架構第 3 節「讀取附件內容」）：Whisper 轉逐字稿、Media Transformations 抽畫面、
// Gemma 4 看圖。實測紀錄見查證文件 G7。錯誤一律轉成暫時性的 ApiError，不保留內容（可能含分享的檔案資訊）。
import { ApiError, withTimeout } from "./http.ts";
import { FRAME_COUNT, frameTimes } from "./core/understand.ts";
import { type AiBinding, GEMMA_NEURONS, authStatusOf, chargedCost, gemmaOrOpenAi } from "./llm.ts";
import { log } from "./log.ts";
import { type OpenAiChat, openAiChatFromEnv } from "./openai.ts";
import { disposeAll } from "./rpc.ts";

/** Whisper 的回應（只列會讀的欄位）。 */
interface WhisperResult { text?: unknown; transcription_info?: { duration?: unknown } }
/** 看圖模型的回應（只列會讀的欄位）。 */
interface VisionResult {
  usage?: { prompt_tokens?: number; completion_tokens?: number; neurons?: number };
  choices?: Array<{ message?: { content?: unknown } }>;
  response?: unknown;
}

/** 抽畫面熔斷、這個內容要等額度重置後再讀（#58）：不算讀取失敗，分類延到重置時間。 */
export const MEDIA_PAUSED = "media_paused";
/** 等抽畫面額度重置的分類原因（sources.classify_reason，#58）；回覆用它說明要等到何時。 */
export const MEDIA_WAIT_REASON = "read:media_paused";

export const TRANSCRIBE_MODEL = "@cf/openai/whisper-large-v3-turbo";
export const VISION_MODEL = "@cf/google/gemma-4-26b-a4b-it";
// 不加這句時，Whisper 對中文輸出簡體字（G7 實測）。
const TRANSCRIBE_PROMPT = "以下是台灣繁體中文的影片逐字稿。";
const IMAGE_PROMPT = "用台灣繁體中文描述這張圖：主題是什麼、畫面上有哪些重要文字（照抄）。150 字以內，只寫內容，不要開場白。";
const FRAMES_PROMPT = "這幾張是同一支影片的畫面。用台灣繁體中文描述影片內容：畫面上有什麼、出現哪些重要文字（照抄）。150 字以內，只寫內容，不要開場白。";

function base64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

const shortName = (model: string): string => model.replace(/^@cf\/[^/]+\//u, "");

// Workers AI 的 Neurons 估算（定價頁，查證文件 B6，2026-11-30）：Whisper 每分鐘音訊 46.63；
// Gemma 4 的單價在 llm.ts。失敗或回應沒有 usage 時每次看圖估 10（實測 3 張畫面約 9.6，查證文件 G7）。
const WHISPER_NEURONS_PER_MINUTE = 46.63;
const VISION_NEURONS = { ...GEMMA_NEURONS, fallback: 10 };

/** 看圖用 OpenAI 相容服務時（#21）：呼叫前問能不能用（每月上限、暫停中），呼叫後記花費與金鑰狀態。Governor 提供。 */
export interface VisionGate {
  allowed(model: { provider: "openai"; paid: boolean }): boolean;
  used(costUsd: number, status: number | null, paid: boolean): void;
}
/** 推理模型會先思考再回答，要多留一些 tokens；描述本身只有 150 字。 */
const OPENAI_VISION_TOKENS = 2000;

/** 請 OpenAI 相容服務看圖；圖片用 data URL 送出（各家都支援，不用另外放一個公開網址）。 */
export async function describeWithOpenAi(chat: OpenAiChat, prompt: string, images: Uint8Array[], mime: string, timeoutMs: number):
  Promise<{ text: string; costUsd: number }> {
  const { raw, costUsd } = await chat.chat({ maxTokens: OPENAI_VISION_TOKENS, timeoutMs, messages: [{ role: "user", content: [
    { type: "text", text: prompt }, ...images.map((b) => ({ type: "image_url" as const, image_url: { url: `data:${mime};base64,${base64(b)}` } }))] }] });
  return { text: raw.replace(/\s+/gu, " ").trim(), costUsd };
}

/** 位元組包成 Media Transformations 要的串流（Response 一律有 body）。 */
const streamOf = (bytes: Uint8Array): ReadableStream<Uint8Array> => new Response(bytes).body as ReadableStream<Uint8Array>;

export class MediaReader {
  // 欄位由建構子的 Object.assign 設定；declare 只宣告型別，不產生執行期的欄位定義。
  declare ai: AiBinding;
  declare media: MediaBinding | null;
  timeouts: { transcribe: number; vision: number; media: number };
  neurons: number;
  mediaOps: number;
  framesPaused: boolean;
  /** 選了 OpenAI 相容服務看圖時才有（#21）；不能用或失敗時退回 Gemma 4。 */
  private readonly vision: { chat: OpenAiChat; gate: VisionGate } | null;
  /** 最近一次看圖實際用的模型。 */
  private visionUsed: string;

  /** @param ai env.AI @param media env.MEDIA；沒有時影片不抽畫面 */
  constructor(ai: AiBinding, media: MediaBinding | null = null, { timeoutMs, vision = null }:
    { timeoutMs?: number; vision?: { chat: OpenAiChat; gate: VisionGate } | null } = {}) {
    Object.assign(this, { ai, media });
    this.vision = vision;
    this.visionUsed = vision?.chat.name ?? shortName(VISION_MODEL);
    // 逾時（毫秒）：轉逐字稿 2 分鐘、看圖與抽畫面 1 分鐘；測試可以縮短（#42）。
    this.timeouts = { transcribe: timeoutMs ?? 120_000, vision: timeoutMs ?? 60_000, media: timeoutMs ?? 60_000 };
    // 用量估算：累積到 takeUsage() 取走。
    this.neurons = 0;
    this.mediaOps = 0;
    // 用量熔斷時暫停抽畫面（InboxDO 設定）。
    this.framesPaused = false;
  }

  /** 取走累積的用量估算並歸零。 */
  takeUsage(): { neurons: number; media: number } {
    const usage = { neurons: this.neurons, media: this.mediaOps };
    this.neurons = 0;
    this.mediaOps = 0;
    return usage;
  }

  get transcribeName(): string { return shortName(TRANSCRIBE_MODEL); }
  get visionName(): string { return this.visionUsed; }
  get canExtractFrames(): boolean { return Boolean(this.media) && !this.framesPaused; }
  /** 有 Media binding 但用量熔斷暫停抽畫面：要用到抽畫面的內容等額度重置後再讀（#58）。 */
  get mediaPaused(): boolean { return Boolean(this.media) && this.framesPaused; }

  /**
   * Whisper 直接讀 mp4（G7）。讀不了這個檔案的音訊（錯誤 3030，例如 IG Reels 的 mp4，2026-11-29 實測）時，
   * 改用 Media Transformations 抽出 m4a 再讀；抽不出音訊（沒有音軌）就當作沒有旁白，回空字串，交給抽畫面。
   */
  async transcribe(bytes: Uint8Array): Promise<{ text: string; seconds: number | null }> {
    let result: WhisperResult | null | undefined;
    try {
      result = await this.whisper(bytes);
    } catch (error) {
      const undecodable = /\b3030\b|decode audio/iu.test(String((error as Error | undefined)?.message ?? ""));
      // 抽音訊也用 Media Transformations：熔斷時不抽（#48），丟出 media_paused，等額度重置後再讀（#58）。
      if (undecodable && this.mediaPaused) throw new ApiError(MEDIA_PAUSED, 503);
      if (!this.media || !undecodable) throw new ApiError("transcribe_error", 503);
      let audio: Uint8Array;
      try {
        audio = await this.extract(this.media, bytes, { mode: "audio", format: "m4a" });
      } catch {
        return { text: "", seconds: null };
      }
      try {
        result = await this.whisper(audio);
      } catch {
        throw new ApiError("transcribe_error", 503);
      }
    }
    if (typeof result?.text !== "string") throw new ApiError("transcribe_empty_response", 502);
    const seconds = Number(result.transcription_info?.duration);
    // 照實際秒數計費，沒有最低一分鐘（2026-12-23 官方數字：49.09 秒 38.15 Neurons）：扣掉呼叫前先估的那一分鐘。
    if (Number.isFinite(seconds)) this.neurons += (seconds / 60 - 1) * WHISPER_NEURONS_PER_MINUTE;
    return { text: result.text.replace(/\s+/gu, " ").trim(), seconds: Number.isFinite(seconds) ? seconds : null };
  }

  whisper(bytes: Uint8Array): Promise<WhisperResult | null | undefined> {
    // 失敗或逾時的呼叫也可能已經消耗 Neurons（逾時時還在背景跑）：先估一分鐘的量，成功時再改成實際長度。
    this.neurons += WHISPER_NEURONS_PER_MINUTE;
    return withTimeout(this.ai.run(TRANSCRIBE_MODEL, { audio: base64(bytes), initial_prompt: TRANSCRIBE_PROMPT, vad_filter: true }),
      this.timeouts.transcribe) as Promise<WhisperResult | null | undefined>;
  }

  /**
   * 用 Media Transformations 轉出一個檔案。env.MEDIA 是遠端 RPC，每一步都回傳一個 stub；做完、失敗或逾時都要全部釋放，
   * 否則 Durable Object 不能休眠，之後每次閒置都照樣計費（#332）。逾時的呼叫釋放後仍在等對方回應，要等它結束才能休眠。
   */
  private async extract(media: MediaBinding, bytes: Uint8Array, options: MediaTransformationOutputOptions,
    transform?: MediaTransformationInputOptions): Promise<Uint8Array> {
    this.mediaOps++;
    const stubs: unknown[] = [];
    const keep = <T>(stub: T): T => {
      stubs.unshift(stub); // 後拿到的先釋放
      return stub;
    };
    try {
      const input = keep(media.input(streamOf(bytes)));
      const output = keep(transform ? keep(input.transform(transform)).output(options) : input.output(options));
      const response = keep(output.response());
      return await withTimeout((async () => new Uint8Array(await (await response).arrayBuffer()))(), this.timeouts.media);
    } finally {
      disposeAll(stubs);
    }
  }

  /** 從影片抽 3 張 JPEG。 */
  async frames(bytes: Uint8Array, seconds: number | null | undefined): Promise<Uint8Array[]> {
    if (!this.media) return [];
    const images: Uint8Array[] = [];
    try {
      for (const time of frameTimes(seconds).slice(0, FRAME_COUNT)) {
        images.push(await this.extract(this.media, bytes, { mode: "frame", time, format: "jpg" }, { width: 640 }));
      }
    } catch {
      throw new ApiError("frame_error", 503);
    }
    return images;
  }

  async describe(images: Uint8Array[], mime = "image/jpeg", fromVideo = false): Promise<string> {
    const prompt = fromVideo ? FRAMES_PROMPT : IMAGE_PROMPT;
    if (this.vision?.gate.allowed(this.vision.chat)) {
      const { chat, gate } = this.vision;
      try {
        const { text, costUsd } = await describeWithOpenAi(chat, prompt, images, mime, this.timeouts.vision);
        gate.used(costUsd, 0, chat.paid);
        this.visionUsed = chat.name;
        return text;
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        gate.used(chargedCost(error).costUsd, authStatusOf(error), chat.paid);
        log("WARN", "vision_fallback", { status: error.status, state: error.code });
      }
    }
    this.visionUsed = shortName(VISION_MODEL);
    const content = [{ type: "text", text: prompt },
      ...images.map((b) => ({ type: "image_url", image_url: { url: `data:${mime};base64,${base64(b)}` } }))];
    let result: VisionResult | null | undefined;
    try {
      result = await withTimeout(this.ai.run(VISION_MODEL, { messages: [{ role: "user", content }], max_completion_tokens: 400,
        temperature: 0.2, chat_template_kwargs: { enable_thinking: false } }), this.timeouts.vision) as VisionResult | null | undefined;
    } catch {
      // 失敗或逾時也可能已經消耗 Neurons，照估計值算。
      this.neurons += VISION_NEURONS.fallback;
      throw new ApiError("vision_error", 503);
    }
    const u = result?.usage;
    // 回應有實際的 Neurons 就照用（同 llm.ts），沒有時依 token 單價估。
    this.neurons += typeof u?.neurons === "number" ? u.neurons : u ? (u.prompt_tokens ?? 0) * VISION_NEURONS.input + (u.completion_tokens ?? 0) * VISION_NEURONS.output
      : VISION_NEURONS.fallback;
    const text = result?.choices?.[0]?.message?.content ?? result?.response;
    if (typeof text !== "string" || !text.trim()) throw new ApiError("vision_empty_response", 502);
    return text.replace(/\s+/gu, " ").trim();
  }
}

/** 分類開啟且有 AI binding 時才讀附件；沒有 Media binding 時影片只轉逐字稿。 */
export function readerFromEnv(env: Partial<Env> | null | undefined, gate: VisionGate | null = null): MediaReader | null {
  if (env?.GLEANER_CLASSIFY !== "1" || !env.AI?.run) return null;
  const chat = gate && openAiChatFromEnv(gemmaOrOpenAi(env.GLEANER_VISION_MODEL), env);
  return new MediaReader(env.AI, env.MEDIA?.input ? env.MEDIA : null, { vision: chat && gate ? { chat, gate } : null });
}
