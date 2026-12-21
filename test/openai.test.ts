// OpenAI 相容服務的呼叫（#21，ADR 0012）：全部用假的 HTTP 回應，不連任何服務。
import { describe, expect, it } from "vitest";
import { openAiBaseUrl, openAiConfig, openAiModel, openAiPrices, openAiProblem } from "../src/core/openai-config.ts";
import { ApiError } from "../src/http.ts";
import { matchesSchema, openAiChatFromEnv, strictSchema } from "../src/openai.ts";

const SCHEMA = { type: "object", properties: { name: { type: "string" }, items: { type: "array", items: { type: "object",
  properties: { n: { type: "integer" } }, required: ["n"] } } }, required: ["name", "items"] };
const GOOD = JSON.stringify({ name: "卡片", items: [{ n: 1 }] });
const ENV = { OPENAI_BASE_URL: "https://llm.example/v1/", OPENAI_API_KEY: "test-key",
  OPENAI_PRICES: JSON.stringify({ "model-a": [1, 4, 0.1], "model-b": [2, 8], free: [0, 0] }) };

type Reply = { status?: number; body?: unknown; text?: string; headers?: Record<string, string> } | Error;
/** 正常的回應；message、finish_reason、usage 可以換掉。 */
const answer = (content: unknown = GOOD, extra: Record<string, unknown> = {}, usage: unknown = { prompt_tokens: 1000, completion_tokens: 100 }): Reply =>
  ({ body: { choices: [{ finish_reason: "stop", message: { content }, ...extra }], usage } });

function fake(replies: Reply[], model = "openai:model-a") {
  const calls: Array<{ url: string; headers: Headers; redirect?: string; body: Record<string, any> }> = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), headers: new Headers(init?.headers), redirect: init?.redirect, body: JSON.parse(String(init?.body)) });
    const next = replies.shift();
    if (!next) throw new Error("沒有準備這次回應");
    if (next instanceof Error) throw next;
    return new Response(next.text ?? JSON.stringify(next.body), { status: next.status ?? 200, headers: next.headers });
  };
  const chat = openAiChatFromEnv(model, ENV, { fetch })!;
  const ask = (schema: Record<string, unknown> | undefined = SCHEMA) => chat.chat({
    messages: [{ role: "system", content: "s" }, { role: "user", content: "u" }], maxTokens: 500, timeoutMs: 1000, schema });
  const fail = async (): Promise<ApiError & { costUsd?: number }> => {
    const error = await ask().then(() => null, (e) => e);
    expect(error).toBeInstanceOf(ApiError);
    return error;
  };
  return { calls, chat, ask, fail };
}

describe("設定", () => {
  it("位址只收 https，不收帳密、查詢參數與 #；去掉結尾斜線", () => {
    expect(openAiBaseUrl("https://openrouter.ai/api/v1/")).toBe("https://openrouter.ai/api/v1");
    expect(openAiBaseUrl("https://api.deepseek.com")).toBe("https://api.deepseek.com");
    for (const bad of ["http://localhost:11434/v1", "https://u:p@x.example", "https://x.example/?key=1", "https://x.example/#a", "x", "", null]) {
      expect(openAiBaseUrl(bad)).toBeNull();
    }
  });

  it("價格表：每個模型 2 或 3 個 0 以上的數字，其他一律不收", () => {
    expect(openAiPrices({ "org/model:free": [0, 0], b: [1, 4, 0.1] })).toEqual({ "org/model:free": [0, 0], b: [1, 4, 0.1] });
    for (const bad of [{ a: [1] }, { a: [1, 2, 3, 4] }, { a: [1, -1] }, { a: ["1", 2] }, { "有 空白": [1, 2] }, { a: 1 }, [], null, "x"]) {
      expect(openAiPrices(bad)).toBeNull();
    }
  });

  it("缺位址、缺金鑰或價格表看不懂：沒有設定；沒填價格的模型不能用", () => {
    expect(openAiConfig(ENV)?.baseUrl).toBe("https://llm.example/v1");
    expect(openAiConfig({ ...ENV, OPENAI_API_KEY: "" })).toBeNull();
    expect(openAiConfig({ ...ENV, OPENAI_BASE_URL: "http://llm.example" })).toBeNull();
    expect(openAiConfig({ ...ENV, OPENAI_PRICES: "{" })).toBeNull();
    expect(openAiModel("openai:a b")).toBeNull();
    expect(openAiProblem("openai:model-a", ENV)).toBeNull();
    expect(openAiProblem("openai:model-x", ENV)).toContain("沒有填價格");
    expect(openAiProblem("openai:constructor", ENV)).toContain("沒有填價格");
    expect(openAiProblem("openai:model-a", {})).toContain("還沒設定好");
    expect(openAiChatFromEnv("openai:model-x", ENV)).toBeNull();
    expect(openAiChatFromEnv("anthropic:claude-opus-5-5", ENV)).toBeNull();
  });

  it("價格全是 0 的模型不算付費", () => {
    expect(openAiChatFromEnv("openai:free", ENV)!.paid).toBe(false);
    expect(openAiChatFromEnv("openai:model-a", ENV)!.paid).toBe(true);
  });
});

describe("請求與回應", () => {
  it("先用固定輸出格式；金鑰放標頭、不跟隨轉址，不送 temperature", async () => {
    const api = fake([answer()]);
    expect(await api.ask()).toMatchObject({ raw: GOOD });
    const [call] = api.calls;
    expect(call.url).toBe("https://llm.example/v1/chat/completions");
    expect(call.headers.get("authorization")).toBe("Bearer test-key");
    expect(call.redirect).toBe("manual");
    expect(call.body).toEqual({ model: "model-a", max_completion_tokens: 500,
      messages: [{ role: "system", content: "s" }, { role: "user", content: "u" }],
      response_format: { type: "json_schema", json_schema: { name: "gleaner", strict: true, schema: strictSchema(SCHEMA) } } });
  });

  it("strictSchema 補上每一層的 additionalProperties，不改原本的物件", () => {
    const strict = strictSchema(SCHEMA) as any;
    expect(strict.additionalProperties).toBe(false);
    expect(strict.properties.items.items.additionalProperties).toBe(false);
    expect(SCHEMA).not.toHaveProperty("additionalProperties");
  });

  it("服務不接受時依序換格式；成功的格式記住，下次直接用", async () => {
    const api = fake([{ status: 400, body: { error: {} } }, { status: 422, body: { error: {} } }, answer(), answer()]);
    await api.ask();
    expect(api.calls.map((c) => [c.body.response_format.type, "max_tokens" in c.body])).toEqual(
      [["json_schema", false], ["json_schema", true], ["json_object", true]]);
    expect(api.calls[2].body.messages[0].content).toContain("JSON Schema");
    expect(api.calls[2].body.messages[0].content).toContain('"required"');
    await api.ask();
    expect(api.calls[3].body.response_format).toEqual({ type: "json_object" });
  });

  it("三種格式都被拒絕：丟出 400，而且不記住（下次仍從固定輸出格式開始）", async () => {
    const bad = { status: 400, body: { error: { message: "提示詞原文" } } };
    const api = fake([bad, bad, bad, answer()]);
    const error = await api.fail();
    expect(error).toMatchObject({ status: 400, code: "model_error" });
    expect(JSON.stringify([error.message, error])).not.toContain("提示詞");
    await api.ask();
    expect(api.calls[3].body.response_format.type).toBe("json_schema");
  });

  it("不理會 json_schema、直接回文字：改用 JSON 模式再問一次，兩次的費用都算", async () => {
    const api = fake([answer("這是一張卡片"), answer("```json\n" + GOOD + "\n```")]);
    const out = await api.ask();
    expect(out.raw).toBe(GOOD);
    expect(out.costUsd).toBeCloseTo(2 * (1000 * 1 + 100 * 4) / 1e6, 12);
    expect(api.calls[1].body.response_format).toEqual({ type: "json_object" });
  });

  it("JSON 模式的欄位也不合格：當失敗，費用照算", async () => {
    const api = fake([answer('{"name":1}'), answer('{"name":"x"}')]);
    const error = await api.fail();
    expect(error).toMatchObject({ code: "model_output_invalid", status: 502 });
    expect(error.costUsd).toBeCloseTo(2 * 1400 / 1e6, 12);
  });

  it("沒給結構時回傳純文字", async () => {
    const api = fake([answer("  標題 ")]);
    const chat = await api.chat.chat({ messages: [{ role: "user", content: "u" }], maxTokens: 10, timeoutMs: 1000 });
    expect(chat.raw).toBe("  標題 ");
    expect(api.calls[0].body).not.toHaveProperty("response_format");
  });

  it("matchesSchema 檢查型別與必填", () => {
    expect(matchesSchema({ name: "x", items: [{ n: 1 }] }, SCHEMA)).toBe(true);
    expect(matchesSchema({ name: "x", items: [{ n: 1.5 }] }, SCHEMA)).toBe(false);
    expect(matchesSchema([], SCHEMA)).toBe(false);
  });
});

describe("費用", () => {
  it("prompt_tokens 含快取命中：扣掉後分開計價；沒填快取價時照輸入算", async () => {
    const usage = { prompt_tokens: 1000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 600 }, cost: 99 };
    expect((await fake([answer(GOOD, {}, usage)]).ask()).costUsd).toBeCloseTo((400 * 1 + 600 * 0.1 + 100 * 4) / 1e6, 12);
    expect((await fake([answer(GOOD, {}, usage)], "openai:model-b").ask()).costUsd).toBeCloseTo((1000 * 2 + 100 * 8) / 1e6, 12);
    // DeepSeek 用另一個欄位名稱。
    expect((await fake([answer(GOOD, {}, { prompt_tokens: 1000, completion_tokens: 100, prompt_cache_hit_tokens: 600 })]).ask()).costUsd)
      .toBeCloseTo((400 * 1 + 600 * 0.1 + 100 * 4) / 1e6, 12);
  });

  it("沒回報 usage：用文字長度估計，不能算成 0 元", async () => {
    expect((await fake([answer(GOOD, {}, null)]).ask()).costUsd).toBeGreaterThan(0);
    expect((await fake([answer(GOOD, {}, null)], "openai:free").ask()).costUsd).toBe(0);
  });
});

describe("錯誤", () => {
  const status = async (reply: Reply) => { const e = await fake([reply]).fail(); return [e.code, e.status]; };

  it("額度用完一律是 credit_exhausted 402（OpenAI 用 429 表示）", async () => {
    expect(await status({ status: 402, body: { error: { code: 402 } } })).toEqual(["credit_exhausted", 402]);
    expect(await status({ status: 429, body: { error: { type: "insufficient_quota" } } })).toEqual(["credit_exhausted", 402]);
    expect(await status({ status: 429, body: { error: { code: "credit_balance_exhausted" } } })).toEqual(["credit_exhausted", 402]);
    expect(await status({ status: 403, body: { error: { message: "Key limit exceeded" } } })).toEqual(["credit_exhausted", 402]);
    // Anthropic 的相容端點沿用 Claude API 的訊息，狀態碼是 400；其他 400 不算額度用完。
    const low = "Your credit balance is too low to access the Anthropic API.";
    expect(await status({ status: 400, body: { error: { type: "invalid_request_error", message: low } } })).toEqual(["credit_exhausted", 402]);
    const long: Reply = { status: 400, body: { error: { type: "invalid_request_error", message: "prompt is too long" } } };
    expect((await fake([long, long, long]).fail()).status).toBe(400);
  });

  it("限流與服務忙碌是 503：不能讓呼叫端當成 Notion 限流", async () => {
    expect(await status({ status: 429, body: { error: { type: "rate_limit_exceeded", message: "Rate limit exceeded" } } })).toEqual(["model_error", 503]);
    expect(await status({ status: 529, body: {} })).toEqual(["model_error", 503]);
    expect(await status(new TypeError("network"))).toEqual(["model_error", 503]);
    expect(await status({ text: "<html>" })).toEqual(["model_error", 503]);
  });

  it("金鑰失效照原狀態碼；內容審查的 403 不算金鑰失效", async () => {
    expect(await status({ status: 401, body: { error: { message: "bad key" } } })).toEqual(["model_error", 401]);
    expect(await status({ status: 403, body: {} })).toEqual(["model_error", 403]);
    expect(await status({ status: 403, body: { error: { message: "Input was flagged" } } })).toEqual(["model_refusal", 502]);
  });

  it("HTTP 200 但內容是 error（OpenRouter）", async () => {
    expect(await status({ body: { error: { code: 402, message: "x" } } })).toEqual(["credit_exhausted", 402]);
    expect(await status({ body: { error: { code: 429 } } })).toEqual(["model_error", 503]);
    expect(await status({ body: { error: { message: "x" } } })).toEqual(["model_error", 503]);
    expect(await status(answer("", { finish_reason: "error" }))).toEqual(["model_error", 503]);
  });

  it("截斷、拒答與空回應：不換格式重問，費用帶在錯誤上", async () => {
    for (const [reply, code] of [
      [answer(GOOD, { finish_reason: "length" }), "model_truncated"],
      [answer("", { finish_reason: "content_filter" }), "model_refusal"],
      [answer(null, { message: { content: null, refusal: "no" } }), "model_refusal"],
      [answer(""), "model_empty_response"],
    ] as Array<[Reply, string]>) {
      const api = fake([reply]);
      const error = await api.fail();
      expect(error.code).toBe(code);
      expect(error.costUsd).toBeCloseTo(1400 / 1e6, 12);
      expect(api.calls).toHaveLength(1);
    }
  });

  it("轉址：不跟隨，當失敗", async () => {
    expect(await status({ status: 302, text: "", headers: { location: "https://other.example" } })).toEqual(["unexpected_redirect", 502]);
  });
});
