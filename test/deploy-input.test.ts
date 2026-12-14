// 部署按鈕的輸入（#194）：選填欄位填 "-" 代表不使用；Notion 欄位可以貼資料庫網址，也可以貼 data source ID。
import { describe, expect, it } from "vitest";
import { cleanEnv, notionId, runtimeEnv } from "../src/config.ts";
import { ApiError } from "../src/http.ts";
import { Notion } from "../src/notion.ts";

const ID = "1a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d";
const BARE = ID.replaceAll("-", "");
const VIEW = "9f8e7d6c5b4a49388271605f4e3d2c1b";

describe("notionId", () => {
  it("接受 data source ID、去掉連字號的 ID、collection:// 與資料庫網址", () => {
    expect(notionId(ID)).toBe(ID);
    expect(notionId(BARE.toUpperCase())).toBe(ID);
    expect(notionId(`collection://${ID}`)).toBe(ID);
    expect(notionId(`https://www.notion.so/me/Gleaner-${BARE}?v=${VIEW}&pvs=4`)).toBe(ID);
    expect(notionId(`https://app.notion.com/p/${BARE}#top`)).toBe(ID);
    expect(notionId(`  https://www.notion.so/${BARE}  `)).toBe(ID);
  });

  it("網址的查詢參數（?v= 是檢視的 ID）不算", () => {
    expect(notionId(`https://www.notion.so/me/Gleaner?v=${VIEW}`)).toBeNull();
  });

  it("看不懂時回 null", () => {
    expect(notionId("")).toBeNull();
    expect(notionId("https://www.notion.so/me/Gleaner")).toBeNull();
    expect(notionId("收件匣")).toBeNull();
  });
});

describe("cleanEnv", () => {
  it("\"-\" 當成沒設定；Notion 欄位換成 data source ID", () => {
    const env = cleanEnv({
      ANTHROPIC_API_KEY: "-", YOUTUBE_API_KEY: " - ", GLEANER_AUTO_ORGANIZE: "-", GLEANER_TIMEZONE: "Asia/Taipei",
      NOTION_DATA_SOURCE_ID: `https://www.notion.so/me/Inbox-${BARE}?v=${VIEW}`,
      GLEANER_CARDS_DATA_SOURCE_ID: "-",
    });
    expect(env).toMatchObject({
      ANTHROPIC_API_KEY: "", YOUTUBE_API_KEY: "", GLEANER_AUTO_ORGANIZE: "", GLEANER_TIMEZONE: "Asia/Taipei",
      NOTION_DATA_SOURCE_ID: ID, GLEANER_CARDS_DATA_SOURCE_ID: "",
    });
  });

  it("看不懂的網址清空，/status 會說設定缺漏；其他寫法原樣保留", () => {
    expect(cleanEnv({ NOTION_DATA_SOURCE_ID: "https://www.notion.so/me/Inbox" }).NOTION_DATA_SOURCE_ID).toBe("");
    expect(cleanEnv({ NOTION_DATA_SOURCE_ID: "inbox-ds" }).NOTION_DATA_SOURCE_ID).toBe("inbox-ds");
  });

  it("沒有要改的值時回傳同一個物件；binding 照樣保留", () => {
    const binding = { get: () => null };
    const env = { NOTION_DATA_SOURCE_ID: ID, INBOX: binding };
    expect(cleanEnv(env)).toBe(env);
    expect(cleanEnv({ ...env, EXA_API_KEY: "-" }).INBOX).toBe(binding);
  });

  it("runtimeEnv 不在驗收模式時也會整理", () => {
    expect(runtimeEnv({ NOTION_DATA_SOURCE_ID: BARE, ANTHROPIC_API_KEY: "-" }))
      .toMatchObject({ NOTION_DATA_SOURCE_ID: ID, ANTHROPIC_API_KEY: "" });
  });
});

describe("Notion 欄位填的是資料庫 ID", () => {
  const DS = "77777777-7777-4777-8777-777777777777";
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  function client(database: unknown) {
    const paths: string[] = [];
    const fetcher = (async (url: RequestInfo | URL) => {
      const path = String(url).replace("https://api.notion.com/v1/", "");
      paths.push(path);
      if (path === `data_sources/${DS}`) return json(200, { id: DS });
      if (path === `databases/${ID}`) return database === null ? json(404, { object: "error" }) : json(200, database);
      return json(404, { object: "error", code: "object_not_found" });
    }) as typeof fetch;
    return { notion: new Notion("t", ID, { fetcher, wait: async () => {} }), paths };
  }

  it("查出資料庫裡的 data source，之後直接用它", async () => {
    const { notion, paths } = client({ object: "database", data_sources: [{ id: DS, name: "收件匣" }] });
    await notion.probe();
    await notion.probe();
    expect(paths).toEqual([`data_sources/${ID}`, `databases/${ID}`, `data_sources/${DS}`, `data_sources/${DS}`]);
    expect(notion.source).toBe(DS);
  });

  it("資料庫有好幾個 data source 時不猜，照原本的 404 回報", async () => {
    const { notion } = client({ object: "database", data_sources: [{ id: DS }, { id: "88888888-8888-4888-8888-888888888888" }] });
    await expect(notion.probe()).rejects.toMatchObject({ status: 404 });
    expect(notion.source).toBe(ID);
  });

  it("也不是資料庫時照原本的 404 回報", async () => {
    const { notion, paths } = client(null);
    const error = await notion.probe().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 404 });
    expect(paths).toEqual([`data_sources/${ID}`, `databases/${ID}`]);
  });
});
