// Gemini 看 YouTube 影片（ADR 0009 Q53，查證文件 G14）。官方文件 https://aistudio.google.com/docs/video-understanding（2026-12-12 查證）。
import { describe, expect, it } from "vitest";
import { GEMINI_VIDEO_MODELS, MAX_VIDEO_NOTES, VIDEO_NOTES_PROMPT, fetchGeminiVideoNotes } from "../src/platforms/gemini.ts";

const VIDEO = "https://www.youtube.com/watch?v=bp5VQw9FAGw";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const answer = (text: string) => json({
  candidates: [{ content: { parts: [{ text: "思考過程", thought: true }, { text }] } }],
  usageMetadata: { promptTokenCount: 81156, candidatesTokenCount: 1142, thoughtsTokenCount: 100 },
});

describe("fetchGeminiVideoNotes", () => {
  it("只送影片網址、固定提示詞與低解析度；key 放在標頭；回傳重點（不含思考過程）與 token 數", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const result = await fetchGeminiVideoNotes(VIDEO, "test-key", async (url, init) => {
      calls.push({ url: String(url), init: init! });
      return answer("* 10:20 程式是 Claude Fable 5.2 寫的");
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_VIDEO_MODELS[0].model}:generateContent`);
    expect(new Headers(calls[0].init.headers).get("x-goog-api-key")).toBe("test-key");
    const body = String(calls[0].init.body);
    expect(body).not.toContain("test-key");
    expect(JSON.parse(body)).toEqual({
      contents: [{ parts: [{ file_data: { file_uri: VIDEO } }, { text: VIDEO_NOTES_PROMPT }] }],
      generationConfig: { mediaResolution: "MEDIA_RESOLUTION_LOW" },
    });
    expect(result).toEqual({ ok: true, notes: "* 10:20 程式是 Claude Fable 5.2 寫的", model: GEMINI_VIDEO_MODELS[0].model,
      inputTokens: 81156, outputTokens: 1242 });
  });

  it("第一個模型額度用完（429）、逾時或伺服器錯誤時改用下一個模型", async () => {
    for (const first of [() => json({}, 429), () => { throw new DOMException("timeout", "TimeoutError"); }, () => json({}, 503)]) {
      const asked: string[] = [];
      const result = await fetchGeminiVideoNotes(VIDEO, "k", async (url) => {
        asked.push(String(url));
        return asked.length === 1 ? first() : answer("重點");
      });
      expect(asked.map((u) => u.split("/models/")[1])).toEqual(GEMINI_VIDEO_MODELS.slice(0, 2).map((m) => `${m.model}:generateContent`));
      expect(result).toMatchObject({ ok: true, notes: "重點", model: GEMINI_VIDEO_MODELS[1].model });
    }
  });

  it("key 失效（401、403）或影片不能讀（400）時不換模型", async () => {
    for (const status of [400, 401, 403]) {
      let asked = 0;
      const result = await fetchGeminiVideoNotes(VIDEO, "k", async () => { asked += 1; return json({ error: {} }, status); });
      expect(asked).toBe(1);
      expect(result).toEqual({ ok: false, status });
    }
  });

  it("所有模型都失敗時回傳最後一個狀態；沒有文字算 404；重點太長時截斷", async () => {
    expect(await fetchGeminiVideoNotes(VIDEO, "k", async () => json({}, 429))).toEqual({ ok: false, status: 429 });
    expect(await fetchGeminiVideoNotes(VIDEO, "k", async () => json({ candidates: [] }))).toEqual({ ok: false, status: 404 });
    const long = await fetchGeminiVideoNotes(VIDEO, "k", async () => answer("字".repeat(MAX_VIDEO_NOTES + 5)));
    expect(long.ok && long.notes.length).toBe(MAX_VIDEO_NOTES);
  });
});
