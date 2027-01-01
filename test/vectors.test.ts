// 卡片向量（#14，2026-12-04 使用者同意：向量存在 VaultDO，用標題＋摘要＋重點，/audit 找標籤或分類可能標錯的卡片）。
import { describe, expect, it } from "vitest";
import { auditCandidates, decodeVector, embedNeurons, embedText, encodeVector, nearestCards, normalize, tokenNeurons } from "../src/core/vectors.ts";

describe("要轉成向量的文字", () => {
  it("標題＋摘要＋重點；不含來源、逐字稿與圖片", () => {
    const body = [
      "這是摘要第一句。第二句。",
      "",
      "![](x.png)",
      "",
      "## 重點",
      "",
      "- 第一點",
      "- 第二點",
      "",
      "## 來源",
      "",
      "- [作者：https://example.com](https://example.com)",
      "",
      "## 逐字稿",
      "",
      "很長的逐字稿",
    ].join("\n");
    expect(embedText("卡片標題", body)).toBe("卡片標題\n這是摘要第一句。第二句。\n第一點\n第二點");
  });

  it("ADR 0009 新版面（來源在最上面）：摘要在來源之後，細節也算進重點", () => {
    const body = [
      "## 來源",
      "",
      "- [作者：https://example.com](https://example.com)",
      "  - 分享時間：2026-12-12 01:05",
      "",
      "這是摘要。",
      "",
      "## 重點",
      "",
      "- 第一點",
      "- 細節",
      "  - 花了 20 小時",
    ].join("\n");
    expect(embedText("卡片標題", body)).toBe("卡片標題\n這是摘要。\n第一點\n細節\n花了 20 小時");
  });

  it("主題卡（ADR 0009）：摘要只取主題摘要，不含後面的來源小節", () => {
    const body = [
      "## 來源",
      "",
      "- [A：https://a.example](https://a.example)",
      "- [B：https://b.example](https://b.example)",
      "",
      "主題摘要。",
      "",
      "### 2026-12-13｜第二篇",
      "",
      "第二篇的摘要。",
      "",
      "- 第二篇重點",
      "",
      "## 重點",
      "",
      "- 第一點",
    ].join("\n");
    expect(embedText("主題", body)).toBe("主題\n主題摘要。\n第一點");
  });

  it("沒有重點段落時只用標題與摘要；太長時截斷", () => {
    expect(embedText("標題", "只有摘要。")).toBe("標題\n只有摘要。");
    expect(embedText("標題", "長".repeat(10_000)).length).toBe(4000);
  });
});

describe("向量的儲存與估算", () => {
  it("Float32 與位元組互轉不失真", () => {
    const v = new Float32Array([0.5, -1.25, 3]);
    expect([...decodeVector(encodeVector(v))]).toEqual([0.5, -1.25, 3]);
    // SQLite 讀回的是 ArrayBuffer。
    expect([...decodeVector(encodeVector(v).buffer as ArrayBuffer)]).toEqual([0.5, -1.25, 3]);
  });

  it("正規化成長度 1；零向量維持零", () => {
    expect([...normalize([3, 4])].map((x) => Math.round(x * 100) / 100)).toEqual([0.6, 0.8]);
    expect([...normalize([0, 0])]).toEqual([0, 0]);
  });

  it("Neurons 估算：依字元估 token，bge-m3 每百萬 token 1,075 Neurons", () => {
    expect(tokenNeurons(1_000_000)).toBeCloseTo(1075);
    expect(embedNeurons(["一二三", "ab"])).toBeCloseTo(tokenNeurons(3 * 0.75 + 2 * 0.35 + 4), 8);
    // 卡片文字（中文夾英文名稱）平均每個字元約 0.6～0.7 token（官方數字，2026-12-23、12-30、12-31）。
    const text = "用 Claude Code 自動整理收件匣，把分享的連結變成卡片，並同步到筆記軟體。".repeat(10);
    expect(embedNeurons([text]) / tokenNeurons(text.length)).toBeGreaterThan(0.5);
    expect(embedNeurons([text]) / tokenNeurons(text.length)).toBeLessThan(0.75);
  });
});

describe("/audit 的候選", () => {
  // 兩個方向：x 軸是「開發」、y 軸是「健康」。
  const dev = [1, 0.05];
  const health = [0.05, 1];
  const card = (id: string, vector: number[], tags: string[], category = "AI開發／規則與Prompt") =>
    ({ id, title: id, category, tags, text: id, vector: normalize(vector) });

  it("內容離自己的標籤遠、離另一個標籤近：列為候選，附上比較近的標籤", () => {
    const cards = [
      card("d1", dev, ["開發"]), card("d2", dev, ["開發"]), card("d3", dev, ["開發"]),
      card("h1", health, ["健康"]), card("h2", health, ["健康"]), card("h3", health, ["健康"]),
      // 內容是開發，卻標了健康。
      card("wrong", dev, ["健康"]),
    ];
    const result = auditCandidates(cards, { limit: 5 });
    expect(result.map((c) => c.id)).toEqual(["wrong"]);
    expect(result[0].suggestTags[0]).toBe("開發");
  });

  it("分類也比對；只看至少 3 張卡片的標籤與分類", () => {
    const cards = [
      card("a1", dev, ["開發"], "甲"), card("a2", dev, ["開發"], "甲"), card("a3", dev, ["開發"], "甲"),
      card("b1", health, ["健康"], "乙"), card("b2", health, ["健康"], "乙"), card("b3", health, ["健康"], "乙"),
      card("cat", health, ["健康"], "甲"),
      // 只有兩張的標籤不當比較對象。
      card("s1", dev, ["少"]), card("s2", dev, ["少"]),
    ];
    const result = auditCandidates(cards, { limit: 5 });
    expect(result.map((c) => c.id)).toEqual(["cat"]);
    expect(result[0].suggestCategories[0]).toBe("乙");
  });

  it("依差距排序，最多 limit 張；沒有向量的卡片不算", () => {
    const cards = [
      card("d1", dev, ["開發"]), card("d2", dev, ["開發"]), card("d3", dev, ["開發"]),
      card("h1", health, ["健康"]), card("h2", health, ["健康"]), card("h3", health, ["健康"]),
      card("far", dev, ["健康"]), card("near", [1, 0.6], ["健康"]),
    ];
    expect(auditCandidates(cards, { limit: 1 }).map((c) => c.id)).toEqual(["far"]);
    expect(auditCandidates(cards, { limit: 5 }).map((c) => c.id)).toEqual(["far", "near"]);
  });
});

describe("找最相似的卡片（#26）", () => {
  it("依相似度由高到低，最多 limit 張；維度不同的卡片略過", () => {
    const query = normalize([1, 0]);
    const cards = [
      { id: "far", vector: normalize([0, 1]) },
      { id: "near", vector: normalize([1, 0.1]) },
      { id: "mid", vector: normalize([1, 1]) },
      { id: "odd", vector: normalize([1, 0, 0]) },
    ];
    const found = nearestCards(query, cards, 2);
    expect(found.map((c) => c.id)).toEqual(["near", "mid"]);
    expect(found[0].score).toBeGreaterThan(found[1].score);
    expect(nearestCards(query, cards, 10).map((c) => c.id)).toEqual(["near", "mid", "far"]);
    expect(nearestCards(query, [], 5)).toEqual([]);
  });
});
