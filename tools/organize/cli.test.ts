// tools/organize/cli.ts 的測試：網路一律用假的 fetcher，JSON 檔放在暫存資料夾。
// 執行：npm run test:tools
import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkLinks, run } from "./cli.ts";
import type { Card } from "../../src/core/cards.ts";

const card = (over: Partial<Card> & { notionImages?: string[] } = {}) => ({
  title: "測試卡片", category: "學習資源", adoption: "觀察", tags: ["課程與教學"], summary: "摘要。", points: ["重點一"],
  sources: [{ url: "https://example.com/a", key: "k1", author: "", reposter: "", note: "", sharedAt: "2026-11-30" }],
  images: [], transcripts: [], created: "2026-12-01", updated: "2026-12-01", linkStatus: "正常", ...over,
});

async function tmp(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "gleaner-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const response = (status: number) => ({ status, body: { cancel: async () => {} } });

test("check-links 只有 404、410 算失效，錯誤算沒讀到", async () => {
  const statuses: Record<string, number> = { "https://a.example/": 200, "https://b.example/": 404, "https://c.example/": 410, "https://d.example/": 403 };
  const agents: string[] = [];
  const fetcher = async (url: string, init: { headers: Record<string, string> }) => {
    agents.push(init.headers["User-Agent"]);
    if (url === "https://e.example/") throw Object.assign(new Error("t"), { name: "TimeoutError" });
    return response(statuses[url]!);
  };
  const results = await checkLinks([...Object.keys(statuses), "https://e.example/", "file:///etc/passwd"], { fetcher, gapMs: 0 });
  assert.deepEqual(results.map((r) => r.linkStatus), ["正常", "失效", "失效", "未讀到", "未讀到", "未讀到"]);
  assert.equal(results[4].error, "timeout");
  assert.equal(results[5].error, "unsupported protocol");
  assert.equal(agents[0], "Mozilla/5.0 (compatible; GleanerBot/1.0)");
});

test("proposal 印出提案文字；notion-card 產生欄位與內文、不送 Obsidian路徑；不完整的卡片報錯", async (t) => {
  const dir = await tmp(t);
  const file = join(dir, "p.json");
  await writeFile(file, JSON.stringify({ date: "2026-12-01", inbox: "測試收件匣", items: [], needsInfo: [] }));
  assert.match((await run(["proposal", "--file", file]) as { text: string }).text, /整理提案 2026-12-01/u);
  const cardFile = join(dir, "c.json");
  await writeFile(cardFile, JSON.stringify(card({ notionImages: ['<image source="file-upload://x" />'] })));
  const payload = await run(["notion-card", "--card", cardFile]) as { properties: Record<string, unknown>; content: string };
  assert.equal(payload.properties.Name, "測試卡片");
  assert.equal("Obsidian路徑" in payload.properties, false);
  assert.match(payload.content, /file-upload:\/\/x/u);
  await writeFile(cardFile, JSON.stringify(card({ category: "待補資料" })));
  await assert.rejects(run(["notion-card", "--card", cardFile]), /invalid card: category/u);
});

test("拿掉的本機 vault 指令與未知指令都報錯", async () => {
  for (const command of ["write-card", "init-vault", "save-image", "nope"]) {
    await assert.rejects(run([command]), /unknown command/u);
  }
  await assert.rejects(run(["proposal", "--file"]), /missing value/u);
});

test("--taxonomy：用 Notion 的選項名稱檢查卡片與列出標籤（#133 Q15）", async (t) => {
  const dir = await tmp(t);
  const options = join(dir, "options.json");
  await writeFile(options, JSON.stringify({ categories: ["學習資源", "寵物"], tags: ["課程與教學", "寵物", "其他"] }));
  const cardFile = join(dir, "c.json");
  await writeFile(cardFile, JSON.stringify(card({ category: "寵物", tags: ["寵物"] })));
  // 預設清單沒有「寵物」：不給 --taxonomy 時擋下，給了就通過。
  await assert.rejects(run(["notion-card", "--card", cardFile]), /invalid card: category, tags/u);
  const payload = await run(["notion-card", "--card", cardFile, "--taxonomy", options]) as { properties: Record<string, unknown> };
  assert.equal(payload.properties.Name, "測試卡片");
  const rules = (await run(["rules", "--taxonomy", options]) as { text: string }).text;
  assert.match(rules, /## 卡片標籤（共 3 個）/u);
  assert.match(rules, /- 新增的標籤：寵物/u);
  await writeFile(options, JSON.stringify({ categories: ["學習資源"], tags: ["課程與教學"] }));
  await assert.rejects(run(["rules", "--taxonomy", options]), /invalid taxonomy .*「其他」/u);
  await writeFile(options, JSON.stringify({ categories: "學習資源" }));
  await assert.rejects(run(["rules", "--taxonomy", options]), /need \{"categories"/u);
});

test("--taxonomy：也收 Gleaner MCP 的 get_taxonomy 結果，用裡面的說明與分組（#133 第 4 步）", async (t) => {
  const dir = await tmp(t);
  const file = join(dir, "taxonomy.json");
  await writeFile(file, JSON.stringify({ version: 5, categories: [{ name: "寵物", hint: "貓狗", cards: 3 }],
    tagGroups: [{ name: "生活", tags: [{ name: "寵物用品", guide: "飼料與玩具", cards: 1 }, { name: "其他", guide: "", cards: 0 }] }],
    usage: { categoryOptions: 2, tagOptions: 2, limit: 100 }, countsAt: null, pendingProposals: 0 }));
  const rules = (await run(["rules", "--taxonomy", file]) as { text: string }).text;
  assert.match(rules, /寵物用品/u);
  assert.match(rules, /飼料與玩具/u);
  await writeFile(file, JSON.stringify({ categories: [{ name: "寵物" }], tagGroups: [] }));
  await assert.rejects(run(["rules", "--taxonomy", file]), /not a valid get_taxonomy result/u);
});
