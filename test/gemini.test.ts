// Gemini 看 YouTube 影片（ADR 0009 Q53，查證文件 G14）。官方文件 https://aistudio.google.com/docs/video-understanding（2026-12-12 查證）。
import { describe, expect, it } from "vitest";
import { MAX_VIDEO_NOTES, VIDEO_MODELS, VIDEO_NOTES_PROMPT, fetchGeminiVideoNotes } from "../src/platforms/gemini.ts";

const VIDEO = "https://www.youtube.com/watch?v=bp5VQw9FAGw";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const answer = (text: string) => json({
  candidates: [{ content: { parts: [{ text: "思考過程", thought: true }, { text }] } }],
  usageMetadata: { promptTokenCount: 81156, candidatesTokenCount: 1142, thoughtsTokenCount: 100 },
});

const quota = (quotaId: string) => json({ error: { code: 429, details: [
  { "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId }] },
  { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "40s" }] } }, 429);

describe("fetchGeminiVideoNotes", () => {
  it("只送影片網址、固定提示詞與低解析度；key 放在標頭；回傳重點（不含思考過程）與 token 數", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const result = await fetchGeminiVideoNotes(VIDEO, "test-key", VIDEO_MODELS.primary, async (url, init) => {
      calls.push({ url: String(url), init: init! });
      return answer("* 10:20 程式是 Claude Fable 5.2 寫的");
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`https://generativelanguage.googleapis.com/v1beta/models/${VIDEO_MODELS.primary}:generateContent`);
    expect(new Headers(calls[0].init.headers).get("x-goog-api-key")).toBe("test-key");
    const body = String(calls[0].init.body);
    expect(body).not.toContain("test-key");
    expect(JSON.parse(body)).toEqual({
      contents: [{ parts: [{ file_data: { file_uri: VIDEO } }, { text: VIDEO_NOTES_PROMPT }] }],
      generationConfig: { mediaResolution: "MEDIA_RESOLUTION_LOW" },
    });
    expect(result).toEqual({ ok: true, notes: "* 10:20 程式是 Claude Fable 5.2 寫的", model: VIDEO_MODELS.primary,
      inputTokens: 81156, outputTokens: 1242 });
  });

  it("429 分出每天與每分鐘的額度；其他錯誤與逾時回傳狀態碼", async () => {
    const ask = (response: () => Response) => fetchGeminiVideoNotes(VIDEO, "k", VIDEO_MODELS.primary, async () => response());
    expect(await ask(() => quota("GenerateRequestsPerDayPerProjectPerModel-FreeTier"))).toEqual({ ok: false, status: 429, quota: "day" });
    expect(await ask(() => quota("GenerateRequestsPerMinutePerProjectPerModel-FreeTier"))).toEqual({ ok: false, status: 429, quota: "minute" });
    expect(await ask(() => json({}, 429))).toEqual({ ok: false, status: 429, quota: "minute" });
    expect(await ask(() => json({}, 503))).toEqual({ ok: false, status: 503 });
    expect(await ask(() => { throw new DOMException("timeout", "TimeoutError"); })).toEqual({ ok: false, status: 0 });
  });

  it("沒有文字算 404；重點太長時截斷", async () => {
    expect(await fetchGeminiVideoNotes(VIDEO, "k", VIDEO_MODELS.primary, async () => json({ candidates: [] })))
      .toEqual({ ok: false, status: 404 });
    const long = await fetchGeminiVideoNotes(VIDEO, "k", VIDEO_MODELS.primary, async () => answer("字".repeat(MAX_VIDEO_NOTES + 5)));
    expect(long.ok && long.notes.length).toBe(MAX_VIDEO_NOTES);
  });
});
