// 認出「看起來沒講完」的貼文（#336，2026-12-27 使用者決定只在有明顯跡象時才算）：作者把內容拆成好幾則，或把重點放在留言。
// 用固定規則，不另外呼叫模型。規則用 59 則實際分享過的 Threads、IG、X 原文試過（2026-12-29）；寧可漏掉，不要常常誤報。
import type { LinkMeta } from "./classify.ts";

/** 寫進閱讀範圍與提示詞的原因；/gleaner-organize 也用這段文字辨認（needsInfo）。 */
export const UNFINISHED_POST = "貼文看起來沒講完，後續可能在下一則或留言";

/** 讀到的是貼文本身的平台；url_text（只剩網址裡的文字）本來就不完整，不判斷。 */
const POST_KINDS = new Set(["x_post", "threads", "instagram", "facebook", "bluesky"]);

/** 句子的分界：貼文讀進來時換行已經變成空白，所以 emoji 前後也算不出行，只看標點。 */
const SENTENCE_END = /[。！？!?\n]/u;
/** 請人留言、互動的句子：結尾的 👇 是指留言區，不是還有下文。 */
const CALL_TO_REPLY = /留言|評論|评论|私訊|私信|告訴我|分享給|comment|\bdm\b|tell me|let me know/iu;
const DOWN = /(?:👇[\u{1F3FB}-\u{1F3FF}]?|⬇\uFE0F?|↓)+$/u;

/** 結尾是 👇、↓，而且不是問句或請人留言。 */
function pointsDown(text: string): boolean {
  if (!DOWN.test(text)) return false;
  const before = text.replace(DOWN, "").trimEnd();
  if (/[?？]$/u.test(before)) return false;
  return !CALL_TO_REPLY.test(before.split(SENTENCE_END).at(-1) ?? "");
}

/**
 * 開頭或結尾的編號（1/5、（2/n））：前面的數字比後面小才算。
 * 日期（12/25、「活動 1/5」）也長這樣：總數超過 20 不算；沒有括號時，整則的開頭或結尾要有空白隔開，且同一句沒有日期用語。
 */
function numbered(text: string): boolean {
  const NUMBER = String.raw`(\d{1,2})\s?[/／]\s?(\d{1,2}|n)`;
  const bracketed = [...text.matchAll(new RegExp(`^[(（\\[【]${NUMBER}[)）\\]】]|[(（\\[【]${NUMBER}[)）\\]】]$`, "giu"))];
  const bare = [...text.matchAll(new RegExp(`^${NUMBER}(?=\\s|$)|(?<=\\s)${NUMBER}$`, "giu"))]
    .filter((m) => !/日期|時間|活動|截止|報名|開始|更新|發布|星期|週|周|\d[:：]\d/u.test(
      m.index === 0 ? text.slice(0, 30) : text.slice(-30)));
  return [...bracketed, ...bare].some((m) => {
    const [at, total] = [m[1] ?? m[3], m[2] ?? m[4]];
    return /^n$/iu.test(total) || (Number(at) >= 1 && Number(at) < Number(total) && Number(total) <= 20);
  });
}

/** 明說東西放在留言或下一則。「留言『關鍵字』我私訊你」是領取活動，不算。 */
const ELSEWHERE = [
  /(?:連結|链接|網址|全文|原文|提示詞|提示词|指令|教學|教程|詳細|完整|步驟|後續)[^。！？!?\n「『]{0,8}(?:在|放|貼|見)[^。！？!?\n「『]{0,4}(?:留言|評論|评论)/u,
  /(?:下一則|下一篇貼文|下則)(?:繼續|再說|再講|接著)|(?:未完)?待續/u,
  /\b(?:links?|prompts?|details|version|guide|steps)\b[^.!?\n]{0,20}\bin (?:the )?(?:first |1st )?(?:comments?|repl(?:y|ies))\b/iu,
  /\((?:cont(?:inued|'d)?|to be continued)\)\s*$/iu,
];

/** 開頭說有 N 點，內文從 1 開始編號，卻停在前面幾點（至少列了 3 點才算）。 */
function listStopsEarly(text: string): boolean {
  const said = text.slice(0, 80).match(/(?<![\d./])(\d{1,2})\s?(?:點|个|個|招|種|种|步|件|條|条|款)(?!月|小時|小时|人|星期|字)/u);
  if (!said) return false;
  let last = 0;
  for (const m of text.matchAll(/(?:^|\s)(\d{1,2})\s?[.、．)）:：]/gu)) if (Number(m[1]) === last + 1) last++;
  return last >= 3 && last < Number(said[1]);
}

/**
 * 這則貼文看起來還沒講完、而且沒讀到後續。已經標不完整、已接到同一串的後續、附影片（👇 多半指影片）時不算。
 */
export function looksUnfinished(meta: LinkMeta | null | undefined): boolean {
  if (!meta?.kind || !POST_KINDS.has(meta.kind) || meta.incomplete || meta.body || meta.thread?.after.length) return false;
  // Facebook 影片的說明和標題相同（或沒有說明）時只留標題。
  const read = meta.description || (meta.kind === "facebook" ? meta.title : "") || "";
  // 結尾的主題標籤不算內文。
  const text = read.replace(/(?:\s*[#＃][^\s#＃]+)+\s*$/u, "").trim();
  if (!text) return false;
  const video = Boolean((meta as { video?: unknown }).video);
  return (!video && pointsDown(text)) || numbered(text) || /🧵$/u.test(text) || ELSEWHERE.some((r) => r.test(text)) || listStopsEarly(text);
}
