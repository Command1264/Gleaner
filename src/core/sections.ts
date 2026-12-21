// 主題卡併入的小節（ADR 0009，#267）：從匯出的卡片內文找出每個小節的標題、文字與原文網址，讓 /find 找得到小節。純函式。
// 內文是 blocksToMarkdown 的結果：「## 來源」清單在最上面，主題摘要之後每個來源一個「### YYYY-MM-DD｜標題」小節。

import { EMBED_TEXT_MAX } from "./vectors.ts";

/** 換了小節的解析或比對規則就加一：VaultDO 會重新算每張卡片的小節。 */
export const SECTIONS_VERSION = "1";

/** 一個小節；url 是對到的來源網址，對不準（或來源是媒體）時是 null。text 是摘要、重點與細節。 */
export interface CardSection { title: string; date: string; text: string; url: string | null }

/** 小節轉成向量的文字：標題加摘要、重點與細節。 */
export const sectionText = (s: Pick<CardSection, "title" | "text">): string => `${s.title}\n${s.text}`.slice(0, EMBED_TEXT_MAX);

const HEADING = /^### (\d{4}-\d{2}-\d{2})｜(.+)$/u;
const DATE_TIME = /\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2}:\d{2})?/u;
/** 內文的 Markdown 標記換成一般文字：行內程式碼、粗體、跳脫字元與連結。 */
const plain = (s: string): string => s.replace(/\[([^\]]*)\]\([^)]*\)/gu, "$1").replace(/\*\*|`/gu, "").replace(/\\(.)/gu, "$1").trim();

/** 「## 來源」清單的每個來源：網址（媒體是 null）與第一次分享的時間（只有日期，或「日期 時間」）。 */
function sourcesOf(body: string): Array<{ url: string | null; at: string }> {
  const out: Array<{ url: string | null; at: string }> = [];
  let inside = false;
  for (const line of body.split("\n")) {
    if (/^#{2,3} /u.test(line)) inside = line.startsWith("## 來源");
    if (!inside) continue;
    if (line.startsWith("- ")) {
      out.push({ url: /\]\((https?:\/\/[^)\s]+)\)|<(https?:\/\/[^>\s]+)>/u.exec(line)?.slice(1).find(Boolean) ?? null, at: "" });
    } else if (out.length && /^ {2}- /u.test(line) && !out.at(-1)!.at) {
      out.at(-1)!.at = DATE_TIME.exec(line)?.[0] ?? "";
    }
  }
  return out;
}

/**
 * 卡片內文的小節，照內文順序（新的在前）。小節裡沒有網址，只能用分享日期對來源：
 * - 同一天只有一個小節、一個來源：就是它。
 * - 同一天有好幾個：數量相同、來源清單由舊到新（時間都不同）時，反過來一一對上（小節是後併入的在前）。
 *   清單不是由舊到新，表示後分享的先併入了：小節的順序可能照併入、也可能照時間，分不出來。
 * - 卡片原本的那個來源沒有小節（第一次併入時只替新來源加），來源剛好多一個時拿掉第一個再對。
 * 其他情況對不準，url 留 null：附錯網址比沒有更糟。
 */
export function cardSections(body: string): CardSection[] {
  const sections: Array<CardSection & { lines: string[] }> = [];
  let current: (CardSection & { lines: string[] }) | null = null;
  for (const line of body.split("\n")) {
    const head = HEADING.exec(line);
    if (head) {
      current = { date: head[1], title: plain(head[2]), text: "", url: null, lines: [] };
      sections.push(current);
    } else if (/^#{1,3} /u.test(line)) current = null;
    else if (current && line.trim() && !/^\s*!/u.test(line)) current.lines.push(plain(line.replace(/^\s*- /u, "")));
  }
  if (!sections.length) return [];
  const all = sourcesOf(body);
  const sources = all.length === sections.length + 1 ? all.slice(1) : all;
  for (const date of new Set(sections.map((s) => s.date))) {
    const mine = sections.filter((s) => s.date === date);
    const same = sources.filter((s) => s.at.startsWith(date));
    if (mine.length !== same.length) continue;
    if (same.length > 1 && same.some((s, i) => s.at.length <= 10 || (i > 0 && s.at <= same[i - 1].at))) continue;
    mine.forEach((s, i) => { s.url = same[same.length - 1 - i].url; });
  }
  return sections.map(({ lines, ...s }) => ({ ...s, text: lines.filter((l) => l && l !== "細節" && !/^(?:連結失效|這次沒讀到連結|（)/u.test(l)).join("\n") }));
}
