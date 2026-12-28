// 網址分享的回覆文字，依事件狀態決定。移植自 prototype/node-inbox/src/inbox.mjs 的 refreshReplies。
import type { CardSyncGap } from "./card-sync-gap.ts";
import { NO_URL_TEXT as NO_URL_REPLY } from "../telegram.ts";
import { barCells } from "./status-text.ts";
// 「已存入」只在全部事件都讀回確認後出現（架構第 1 節 #4、GLOSSARY.md）。

/** 回覆文字用到的事件欄位（欄位名稱與 SQLite 的事件資料列相同）。 */
export interface ReplyEvent {
  state: string;
  reason?: string | null;
  dependency_blocked?: number | null;
  original_url?: string | null;
}

/** final：之後不會再變；progress：只是「正在寫入」，可以等寬限期 */
export interface Reply { text: string | null; final: boolean; progress: boolean }

/** 附件存進 Notion 的結果計數。 */
export interface AttachmentCounts {
  saved: Record<string, number>;
  skipped?: number;
  tooBig?: number;
  unavailable?: number;
}

/**
 * @param events 同一則分享的事件
 */
export function replyText(events: ReplyEvent[]): Reply {
  const total = events.length;
  if (!total) return { text: null, final: false, progress: false };
  const done = events.filter((e) => e.state === "done").length;
  if (done === total) {
    return { text: `已存入 Notion 收件匣${total > 1 ? `（${total}/${total}）` : ""}。`, final: true, progress: false };
  }
  const count = total > 1 ? `（${done}/${total}）` : "";
  const result = (text: string, progress = false): Reply => ({ text, final: false, progress });
  if (events.some((e) => e.state === "blocked" || e.state === "review" || e.dependency_blocked)) {
    // 其餘都已存入、只剩需要人工檢查的：之後只有 /retry 會改變，先收尾（#47）。
    const settled = events.every((e) => e.state === "done" || needsCheck(e));
    return { ...result(`Notion 尚未完成${count}；分享已保存在 Gleaner，需要人工檢查。`), final: settled };
  }
  if (events.some((e) => e.state === "uncertain")) {
    return result(`Notion 結果待確認${count}；分享已保存在 Gleaner，會自動查證。`);
  }
  if (events.some((e) => e.state === "pending" && e.reason)) {
    return result(`Notion 暫時無法寫入${count}；分享已保存在 Gleaner，稍後自動重試。`);
  }
  return result(`已收到，正在寫入 Notion${count}。`, true);
}

const LISTED_FAILURES = 5;
const URL_LENGTH = 80;
const BAR_CELLS = 10;

const shorten = (url: string | null | undefined): string => (!url ? "附件（沒有網址）" : url.length > URL_LENGTH ? `${url.slice(0, URL_LENGTH - 1)}…` : url);
const ATTACHMENT_UNITS = [["photo", "張圖"], ["video", "支影片"], ["document", "個檔案"], ["animation", "個 GIF"]] as const;

/** 「1 張圖、2 支影片」；沒有存進 Notion 的附件不算。 */
function attachmentSummary(attachments: AttachmentCounts | null | undefined): string {
  const saved = attachments?.saved ?? {};
  return ATTACHMENT_UNITS.filter(([kind]) => saved[kind]).map(([kind, unit]) => `${saved[kind]} ${unit}`).join("、");
}

function skippedLines(attachments: AttachmentCounts | null | undefined): string[] {
  const lines: string[] = [];
  if (attachments?.skipped) lines.push(`${attachments.skipped} 個附件超過 5 MiB，沒有存進 Notion。`);
  if (attachments?.tooBig) lines.push(`${attachments.tooBig} 個附件超過 Telegram Bot 20 MB 下載上限，無法保存。`);
  if (attachments?.unavailable) lines.push(`${attachments.unavailable} 個附件無法下載或 Notion 不接受，沒有存進 Notion。`);
  return lines;
}

/** 只有語音、貼圖這類不存檔的附件、又沒有網址時的回覆。 */
export const unsupportedText = (label: string): string =>
  `收到${label}；語音、音樂、貼圖與圓形影片目前不保存。這則沒有網址，沒有寫進 Notion。`;
const needsCheck = (e: ReplyEvent): boolean => e.state === "blocked" || e.state === "review" || Boolean(e.dependency_blocked);

/**
 * 一批訊息共用的一則回覆。只有一則訊息時沿用單則的文字；多則時列出計數與進度條。
 * 進度條只算「已存入」：處理中與需要人工檢查都是中間或例外狀態，不算進度。
 */
export function batchReplyText({ messages, noUrl, noUrlNote = null, events, attachments = null }: {
  messages: number;
  noUrl: number;
  noUrlNote?: string | null;
  attachments?: AttachmentCounts | null;
  events: ReplyEvent[];
}): Reply {
  if (messages <= 1) {
    if (noUrl) return { text: noUrlNote ? unsupportedText(noUrlNote) : NO_URL_REPLY, final: true, progress: false };
    const reply = replyText(events);
    // 收尾不等於全部存入（只剩需要人工檢查的也會收尾，#47）：全部存入才改寫成「已存入」。
    if (!reply.final || events.some((e) => e.state !== "done")) return reply;
    // 全部存入後才附上附件數量，例如「已存入 Notion 收件匣（1 張圖）。」
    const summary = attachmentSummary(attachments);
    const count = events.length > 1 ? `${events.length}/${events.length}` : "";
    const detail = [count, summary].filter(Boolean).join("，");
    const text = [`已存入 Notion 收件匣${detail ? `（${detail}）` : ""}。`, ...skippedLines(attachments)].join("\n");
    return { ...reply, text };
  }
  const total = events.length;
  const done = events.filter((e) => e.state === "done").length;
  const failed = events.filter((e) => e.state !== "done" && needsCheck(e));
  const waiting = total - done - failed.length;
  const lines = [waiting ? `這批 ${messages} 則訊息處理中。` : `這批 ${messages} 則訊息已處理完成。`];
  if (total) {
    lines.push(`已存入 Notion：${done}/${total} ${barCells(done / total, BAR_CELLS, { round: Math.floor })}`);
  }
  if (waiting) lines.push(`處理中：${waiting}`);
  if (failed.length) {
    lines.push(`需要人工檢查：${failed.length}`);
    for (const e of failed.slice(0, LISTED_FAILURES)) lines.push(`・${shorten(e.original_url)}`);
    if (failed.length > LISTED_FAILURES) lines.push(`・另有 ${failed.length - LISTED_FAILURES} 個`);
  }
  const summary = attachmentSummary(attachments);
  if (summary) lines.push(`附件：${summary}`);
  lines.push(...skippedLines(attachments));
  if (noUrl) lines.push(`沒有網址：${noUrl} 則（沒有寫進 Notion）`);
  const progress = waiting > 0 && !failed.length &&
    events.every((e) => e.state === "done" || (e.state === "pending" && !e.reason));
  // 只剩需要人工檢查的也算收尾：之後只有 /retry 會改變（#47）。
  return { text: lines.join("\n"), final: waiting === 0, progress };
}

/** 卡片寫好了，搜尋或匯出還沒更新的說明（#266）；都好了是空字串。 */
function gapNote(gaps: readonly CardSyncGap[] = []): string {
  if (gaps.includes("export")) return "搜尋和 Obsidian 還沒更新完，會自動補上（最慢約 15 分鐘）。";
  const search = gaps.includes("vector") ? "目前只能用關鍵字搜尋到，用意思找的部分會自動補上。"
    : gaps.includes("terms") ? "用相關的詞還搜尋不到，會自動補上。" : "";
  return `${search}${gaps.includes("obsidian") ? "Obsidian 匯出暫停中，恢復後會自動補上。" : ""}`;
}

/** 內容不完整的種類：true 是 X 長文或文章只讀到開頭（2026-12-06），"unfinished" 是貼文看起來沒講完（#336）。 */
export type IncompleteKind = true | "unfinished";

/** 自動整理的結果（src/inbox/organize.ts 的 batchStatus）。 */
export type OrganizeLine =
  /** ahead：排在這個來源前面、還在等整理的來源數（#86）。 */
  | { kind: "waiting"; ahead?: number }
  /** 有通道時還沒輪到的來源（#86 第二段）：ahead 只算前面還沒開始的；沒有時不寫排第幾。 */
  | { kind: "queued"; ahead?: number }
  /** 等「影片抽畫面」額度重置後才讀、才整理（#58）；resume 是重置日「MM/DD」。 */
  | { kind: "media_wait"; resume: string }
  /** 沒有字幕的 YouTube 影片排隊等 Gemini 看（ADR 0009 Q53）；看完才整理成卡片。 */
  | { kind: "video_wait" }
  /** 本月 Claude 花費到了上限（#138）；resume 是換月日「MM/DD」。 */
  | { kind: "budget_wait"; resume: string; service?: string }
  /** 卡片資料庫沒連上、沒有權限或欄位不對（#224）：自動整理暫停，修好後自動繼續。 */
  | { kind: "setup_wait" }
  /** Claude API 額度用完（#151）；resume 是下一次再試的時間「MM/DD HH:mm」。 */
  /** service：不是用 Claude 整理時的服務名稱（#21）。 */
  | { kind: "credit_wait"; resume: string; auth?: boolean; service?: string }
  /** incomplete：內容不完整，卡片建好了、收件匣頁面留著等使用者補充。 */
  /** confirming：使用者按了「復原」，回覆換成「確定復原」「取消」（#213）。 */
  | { kind: "new" | "merge"; id: number; title: string; undone: boolean; undoable: boolean; uncertain?: boolean; incomplete?: IncompleteKind;
    topic?: boolean; confirming?: boolean;
    /** 卡片寫好了，但搜尋或匯出還沒更新的部分（#266）：寫在後面，之後自動補上。 */
    gaps?: CardSyncGap[];
    /** 按了「確定復原」、正在復原：按鈕原地顯示「⏳ 正在復原…」，其他收掉（#213）。 */
    busy?: boolean;
    /** 已復原、30 天內：可以按「重新整理」救回來（#215）；redoing 是按下後正在處理，按鈕原地顯示「⏳ 整理中…」。 */
    redoable?: boolean; redoing?: boolean }
  /** 網頁暫時連不上、等重試（#115）：text 說明發生什麼事與什麼時候再讀。 */
  | { kind: "site_wait"; text: string }
  /** reason：網頁讀不到的原因（#115）；沒有時是一般的內容太少。 */
  | { kind: "needs_info"; reason?: string }
  /** 自動整理關閉、內容不完整：收件匣標了「待人工補充」（2026-12-06）。either：分不出是哪一種。 */
  | { kind: "incomplete"; incomplete: IncompleteKind | "either" }
  /** 自動整理關閉、X 貼文還在分類：不加文字，回覆先不收尾，等分類完看要不要提醒（2026-12-06）。 */
  | { kind: "reading" }
  | { kind: "fallback" }
  /** 已復原後按「重新整理」時收件匣頁面已經不在（#215）：請使用者再傳一次連結。 */
  | { kind: "redo_gone" };

/** 回覆下方的按鈕；sameRow 的按鈕接在前一個按鈕的同一列。 */
export interface ReplyButtonSpec { text: string; data: string; sameRow?: boolean }
/** 按「重新整理」時收件匣頁面已經不在（#215）：寫在原本的回覆上，不另發訊息（2026-12-17）。 */
export const REDO_GONE_NOTE = "收件匣頁面已經不在了，沒有重新整理。把連結再傳一次給我，就會照常整理成卡片。";

const BUTTON_TITLE = 12;
/** X 長文或文章只讀到開頭時的提醒（2026-12-06 使用者決定）。 */
export const INCOMPLETE_NOTE = "X 長文／文章只讀到開頭";
/** 貼文看起來沒講完、接不到後續時的提醒（#336，2026-12-27 使用者決定）。 */
export const UNFINISHED_NOTE = "這則貼文看起來還沒講完，後續可能在下一則或留言";

/** 內容不完整的說明，以及請使用者怎麼補；kept 是收件匣頁面現在的狀態。 */
function incompleteText(kind: IncompleteKind | "either", kept: string): string {
  const [note, what] = kind === true ? [INCOMPLETE_NOTE, "原文"]
    : kind === "unfinished" ? [UNFINISHED_NOTE, "後續內容"]
      : [`${INCOMPLETE_NOTE}，或貼文還沒講完`, "原文或後續內容"];
  return `${note}：${kept}，請在「人工補充」貼上${what}，貼好後把連結再傳一次給我（或執行 /gleaner-organize），就會併進卡片`
    + (kind === true ? "" : "；不用補的話，刪掉收件匣那一頁就好");
}

/**
 * 在收件回覆後面加上自動整理的結果（ADR 0005，ROADMAP 階段 (e) 第 5 步），並列出「復原」按鈕（30 天內有效）；
 * 已復原的列出「重新整理」按鈕（復原後 30 天內有效，#215）。
 * 還在整理的來源讓回覆保持未收尾，整理完再編輯同一則回覆。沒有整理資料時原樣回傳。
 */
export function withOrganize(reply: Reply, lines: OrganizeLine[], undoPrefix: string): Reply & { buttons: ReplyButtonSpec[] } {
  if (!lines.length || reply.text === null) return { ...reply, buttons: [] };
  const many = lines.length > 1;
  const out: string[] = [];
  const buttons: ReplyButtonSpec[] = [];
  for (const line of lines) {
    if (line.kind === "waiting") {
      out.push(`${many ? "・" : ""}正在整理成卡片…${line.ahead ? `（前面還有 ${line.ahead} 則）` : ""}`);
    } else if (line.kind === "queued") {
      out.push(`${many ? "・" : ""}排隊中${line.ahead === undefined ? "" : line.ahead ? `，前面還有 ${line.ahead} 則` : "，下一則就輪到"}。`);
    }
    else if (line.kind === "media_wait") {
      out.push(`${many ? "・" : ""}「影片抽畫面」的免費額度這個月用完了，${line.resume} 重置後再整理成卡片。`);
    }
    else if (line.kind === "video_wait") {
      out.push(`${many ? "・" : ""}影片沒有字幕，正在請 Gemini 看影片，看完再整理成卡片；免費額度用完時會等額度恢復。`);
    }
    else if (line.kind === "credit_wait") {
      out.push(`${many ? "・" : ""}${line.auth
        ? `${line.service ?? "Claude API"} key 無法使用，自動整理暫停；換好 key 重新部署後會繼續（${line.resume} 再試一次）。`
        : `${line.service ?? "Claude API"} 額度用完了，自動整理暫停；儲值或額度入帳後會繼續（${line.resume} 再試一次）。`}`);
    }
    else if (line.kind === "setup_wait") {
      out.push(`${many ? "・" : ""}卡片資料庫無法使用，自動整理暫停；修好後會自動繼續（傳 /status 可以看原因）。`);
    }
    else if (line.kind === "budget_wait") {
      out.push(`${many ? "・" : ""}本月 ${line.service ? "AI" : "Claude"} 花費到了上限，${line.resume} 換月後再整理成卡片；急的話可以用 Claude Code 的 /gleaner-organize 整理。`);
    }
    else if (line.kind === "site_wait") out.push(`${many ? "・" : ""}${line.text}`);
    else if (line.kind === "needs_info") {
      out.push(`${many ? "・" : ""}${line.reason
        ? `${line.reason}，沒有整理成卡片：已在收件匣標「待人工補充」，請在「人工補充」寫標題或重點。`
        : "內容太少，沒有整理成卡片：已在收件匣標「待人工補充」。"}`);
    }
    else if (line.kind === "incomplete") {
      out.push(`${many ? "・" : ""}${incompleteText(line.incomplete, "已在收件匣標「待人工補充」")}。`);
    }
    else if (line.kind === "reading") continue;
    else if (line.kind === "fallback") out.push(`${many ? "・" : ""}自動整理沒有完成，留在收件匣，之後由 Claude Code 整理。`);
    else if (line.kind === "redo_gone") out.push(`${many ? "・" : ""}${REDO_GONE_NOTE}`);
    else {
      const title = line.title ? `〈${line.title}〉` : "";
      // 一批有多個來源時，按鈕文字加〈短標題〉，才知道按的是哪一個。
      const short = [...line.title].length > BUTTON_TITLE ? `${[...line.title].slice(0, BUTTON_TITLE).join("")}…` : line.title;
      const named = (label: string): string => (many && short ? `${label}〈${short}〉` : label);
      if (line.undone) {
        out.push(`${many ? "・" : ""}${line.topic ? `已復原併入${title}：拿掉這次併入的來源與小節，主題摘要改回原本的樣子`
          : line.kind === "merge" ? `已復原併入${title}：拿掉這次的分享紀錄` : `已復原${title}：卡片已移到垃圾桶`}，`
          + `收件匣頁面已還原並標「不自動整理」。${gapNote(line.gaps)}`);
        if (line.redoable || line.redoing) {
          buttons.push({ text: named(line.redoing ? "⏳ 整理中…" : "重新整理"), data: `${undoPrefix}re:${line.id}` });
        }
      } else {
        const head = line.topic ? `已併入同主題的卡片${title}，主題摘要已更新`
          : line.kind === "merge" ? `已併入原本的卡片${title}（同一個來源再分享）`
          : `已整理成卡片${title}${line.uncertain ? "（分類沒有把握，可以到 Notion 確認）" : ""}`;
        out.push(`${many ? "・" : ""}${head}${line.incomplete
          ? `，但${line.incomplete === true ? " " : ""}${incompleteText(line.incomplete, "收件匣先保留並標「待人工補充」")}` : ""}。${gapNote(line.gaps)}`);
        if (line.undoable) {
          if (line.confirming || line.busy) {
            // 「復原」是破壞性的：按下去先問，確定了才動 Notion（#213，2026-12-16 使用者誤觸後要求）。
            const what = line.topic ? "會拿掉這次併入的來源與小節，主題摘要改回原本的樣子"
              : line.kind === "merge" ? "會拿掉這次的分享紀錄" : "卡片會移到垃圾桶";
            if (line.confirming) out.push(`${many ? "・" : ""}要復原${title}嗎？${what}，收件匣頁面還原並標「不自動整理」。`);
            if (line.busy) buttons.push({ text: named("⏳ 正在復原…"), data: `${undoPrefix}ok:${line.id}` });
            // 同一列、各占一半，肯定的在左：和「允許｜拒絕」「同意｜拒絕」「套用｜不套用」一致（2026-12-17 使用者決定）。
            else buttons.push({ text: named("確定復原"), data: `${undoPrefix}ok:${line.id}` },
              { text: named("取消"), data: `${undoPrefix}no:${line.id}`, sameRow: true });
          } else {
            buttons.push({ text: named("復原"), data: `${undoPrefix}${line.id}` });
          }
        }
      }
    }
  }
  // 只有一個來源、收件匣頁面已經不在（#215）：開頭的「已存入 Notion 收件匣」和說明互相矛盾，只留說明（2026-12-18 驗收）。
  if (!many && lines[0].kind === "redo_gone") {
    const rest = reply.text.split("\n").filter((line) => !line.startsWith("已存入 Notion 收件匣"));
    return { text: [...out, ...rest].join("\n"), final: reply.final, progress: false, buttons };
  }
  const waiting = lines.some((l) => l.kind === "waiting" || l.kind === "queued" || l.kind === "media_wait" || l.kind === "video_wait" || l.kind === "budget_wait" || l.kind === "setup_wait" || l.kind === "credit_wait" || l.kind === "site_wait" || l.kind === "reading");
  return { text: [reply.text, ...out].join("\n"), final: reply.final && !waiting, progress: false, buttons };
}
