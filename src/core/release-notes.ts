// 部署通知（#124）：讀 CHANGELOG.md 的「未發布」與各正式版本段落、判斷這次是新版本還是回退，產生給擁有者的通知文字。
// 1.0.0 起跨版本升級時，上次通知之後的每個正式版本合併成一則通知。
// 版本 ID 與建立時間來自 Cloudflare 的 Version metadata binding（平台查證 D8，2026-12-03）。
// 官方文件沒寫回退後讀到的是不是舊版 ID，所以回退同時用「看過這個 ID」與「建立時間比看過的最新版本舊」判斷。
import { formatLocal } from "./time.ts";

/**
 * 一個版本給使用者看的變更：新功能與修正，各是一行一項。
 * highlights 是「### 重點」（#80）：通知只列這些，其他寫數量並附 GitHub 連結；CHANGELOG 沒寫重點時不帶這個欄位。
 */
export type ReleaseNotes = { highlights?: string[]; features: string[]; fixes: string[] };
/** 看過的版本：ID 與建立時間（epoch 秒）。 */
export type SeenVersion = { id: string; at: number };
/** same：和上次相同；new：新版本；rollback：回到比最新版本舊的版本；restore：回退後換回最新的版本。 */
export type VersionChange = "same" | "new" | "rollback" | "restore";

const UNRELEASED = "未發布";
const FEATURES = "新功能";
const FIXES = "修正";
const HIGHLIGHTS = "重點";
/** 記下最近幾個版本（回退最多只能回到最近 100 個版本，實際只會回到最近幾個）。 */
export const SEEN_LIMIT = 30;

/**
 * CHANGELOG 的一段：version 是正式版本號（X.Y.Z），null 是「未發布」。
 * partial：pendingSections 拿掉了之前通知過的項目，notes 只是這一段的一部分。
 */
export type ReleaseSection = { version: string | null; notes: ReleaseNotes; partial?: true };

/** 截斷時附上的完整變更紀錄（GitHub Release）。 */
export const RELEASES_URL = "https://github.com/Command1264/Gleaner/releases";

/** 「未發布」的完整內容（開發版的通知附上這個）。 */
export const UNRELEASED_URL = "https://github.com/Command1264/Gleaner/blob/develop/CHANGELOG.md";

/** 最新的正式版本（GitHub REST API，不用登入；草稿與預覽版不算）。新版本提醒（#54）每天查一次。 */
export const LATEST_RELEASE_API = "https://api.github.com/repos/Command1264/Gleaner/releases/latest";

/** 新版本提醒附上的升級說明。 */
export const UPGRADE_GUIDE_URL = "https://github.com/Command1264/Gleaner/blob/main/docs/runbooks/release.zh-TW.md#升級使用者";

/**
 * GitHub「最新 Release」回應裡的版本號（tag 是 vX.Y.Z 或 X.Y.Z）與連結。讀不懂、草稿或預覽版時回傳 null。
 * 連結不是 Gleaner 的 Release 頁時改用 RELEASES_URL，通知裡只放 Gleaner 自己的網址。
 */
export function parseLatestRelease(body: unknown): { version: string; url: string } | null {
  if (body === null || typeof body !== "object") return null;
  const { tag_name: tag, html_url: link, draft, prerelease } = body as Record<string, unknown>;
  if (draft === true || prerelease === true || typeof tag !== "string") return null;
  const match = /^v?(\d+\.\d+\.\d+)$/u.exec(tag);
  if (!match) return null;
  const url = typeof link === "string" && link.startsWith(`${RELEASES_URL}/`) ? link : RELEASES_URL;
  return { version: match[1], url };
}

/** 新版本提醒的文字。 */
export function updateNoticeText(latest: { version: string; url: string }, current: string): string {
  return [`Gleaner 有新的正式版本 ${latest.version}（目前是 ${current}）。`, `更新內容：${latest.url}`,
    `升級方式：${UPGRADE_GUIDE_URL}`].join("\n");
}

/** 「## 1.2.0（2026-12-20）」開頭的版本號。 */
const RELEASE_HEADING = /^(\d+)\.(\d+)\.(\d+)(?!\d)/u;

/**
 * CHANGELOG.md 的「## 未發布」與「## X.Y.Z（日期）」段落，照檔案順序（由新到舊）。
 * 每段只讀「### 重點」「### 新功能」「### 修正」底下「- 」開頭的行；其他段落（例如 1.0.0 以前的「## 0.x」舊紀錄）不讀。
 */
export function changelogSections(changelog: string): ReleaseSection[] {
  const sections: ReleaseSection[] = [];
  let section: ReleaseSection | null = null;
  let list: string[] | null = null;
  for (const raw of changelog.split(/\r?\n/u)) {
    const line = raw.trim();
    if (line.startsWith("## ")) {
      const heading = line.slice(3).trim();
      const version = RELEASE_HEADING.exec(heading)?.[0] ?? null;
      section = heading === UNRELEASED || version ? { version, notes: { features: [], fixes: [] } } : null;
      if (section) sections.push(section);
      list = null;
    } else if (section && line.startsWith("### ")) {
      const heading = line.slice(4).trim();
      if (heading === HIGHLIGHTS) section.notes.highlights ??= [];
      list = heading === FEATURES ? section.notes.features : heading === FIXES ? section.notes.fixes
        : heading === HIGHLIGHTS ? section.notes.highlights ?? null : null;
    } else if (list && /^[-*] /u.test(line)) {
      const item = line.slice(2).trim();
      if (item) list.push(item);
    }
  }
  for (const { notes } of sections) if (notes.highlights?.length === 0) delete notes.highlights;
  return sections;
}

/** CHANGELOG.md「## 未發布」底下「### 新功能」與「### 修正」的項目（「- 」開頭的行）。 */
export function unreleasedNotes(changelog: string): ReleaseNotes {
  return changelogSections(changelog).find((s) => s.version === null)?.notes ?? { features: [], fixes: [] };
}

/** CHANGELOG.md 裡最新的正式版本號；還沒有正式版本時回傳 null。 */
export function latestRelease(changelog: string): string | null {
  return changelogSections(changelog).find((s) => s.version !== null)?.version ?? null;
}

/** 依數字比較兩個 X.Y.Z 版本號：a 較新回傳正數。 */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return (pa[i] ?? 0) - (pb[i] ?? 0);
  }
  return 0;
}

/**
 * 這次部署要通知的段落（由新到舊）：「未發布」，加上比 lastRelease 新的每個正式版本。
 * lastRelease 是上次通知時最新的正式版本；null（新安裝或從 1.0.0 以前升級）時只列最新的正式版本，不倒出全部歷史。
 * announced 是上次通知時「未發布」的項目：開發中已經通知過的項目，發版後不再重複列；整段都通知過就不列這段。
 * 拿掉了部分項目的段落標 partial。
 */
export function pendingSections(sections: ReleaseSection[], lastRelease: string | null, announced: ReleaseNotes): ReleaseSection[] {
  const newestRelease = sections.find((s) => s.version !== null)?.version ?? null;
  const seen = new Set([...announced.highlights ?? [], ...announced.features, ...announced.fixes]);
  const pending: ReleaseSection[] = [];
  for (const { version, notes } of sections) {
    const wanted = version === null
      || (lastRelease === null ? version === newestRelease : compareVersions(version, lastRelease) > 0);
    if (!wanted) continue;
    const fresh = (items: string[]) => items.filter((i) => !seen.has(i));
    const kept: ReleaseNotes = { features: fresh(notes.features), fixes: fresh(notes.fixes) };
    const highlights = fresh(notes.highlights ?? []);
    if (highlights.length) kept.highlights = highlights;
    if (!highlights.length && !kept.features.length && !kept.fixes.length) continue;
    const total = (notes.highlights?.length ?? 0) + notes.features.length + notes.fixes.length;
    const partial = highlights.length + kept.features.length + kept.fixes.length < total;
    pending.push(partial ? { version, notes: kept, partial } : { version, notes: kept });
  }
  return pending;
}

/** Version metadata 的建立時間（ISO 字串）轉成 epoch 秒；讀不懂時回傳 null。 */
export function versionAt(timestamp: string): number | null {
  const ms = Date.parse(timestamp);
  return Number.isFinite(ms) ? ms / 1000 : null;
}

/** 和看過的版本比較，判斷這次的版本變化。 */
export function versionChange(seen: SeenVersion[], current: SeenVersion): VersionChange {
  if (seen.at(-1)?.id === current.id) return "same";
  if (!seen.length) return "new";
  const newest = Math.max(...seen.map((v) => v.at));
  if (current.at < newest) return "rollback";
  return seen.some((v) => v.id === current.id) ? "restore" : "new";
}

/** 把這次的版本記到最後（同一個 ID 只留一筆），最多留 SEEN_LIMIT 個。 */
export function rememberVersion(seen: SeenVersion[], current: SeenVersion): SeenVersion[] {
  return [...seen.filter((v) => v.id !== current.id), current].slice(-SEEN_LIMIT);
}

/** meta 裡記下的版本清單；格式不對時當成沒看過任何版本。 */
export function parseSeen(text: string): SeenVersion[] {
  if (!text) return [];
  try {
    const value: unknown = JSON.parse(text);
    if (!Array.isArray(value)) return [];
    return value.filter((v): v is SeenVersion => typeof v?.id === "string" && typeof v?.at === "number");
  } catch {
    return [];
  }
}

/** 「12/03 15:20」：使用者時區的月日與時間。 */
function shortTime(seconds: number, timeZone: string): string {
  return formatLocal(seconds, timeZone).slice(5).replace("-", "/");
}

/** Telegram 一則訊息最多 4096 字；留一點餘裕給截斷說明（#137）。 */
export const NOTICE_MAX_CHARS = 4000;

/** 比這次版本舊、之前沒通知過的段落加在版本後面的註記（#239）。 */
const EARLIER = "（之前沒通知過）";

/**
 * 給擁有者的部署通知。回退與換回只寫版本，不列變更（那是舊版本打包時的內容）；config 是沒有新項目的重新部署。
 * sections 是 pendingSections 的結果（由新到舊）；release 是這個版本打包時最新的正式版本號。
 * 多個段落時每段前面標版本（「〔1.2.0〕」，「未發布」標「〔開發中〕」）。比這次版本舊的段落（較早版本裡之前沒通知過的項目：跳過幾版升級，
 * 或上一版的通知漏了）加註「（之前沒通知過）」；只剩這種段落時也標版本，不讓舊項目看起來像這一版的（#239）。
 * 超過 NOTICE_MAX_CHARS 時截斷，最後一行說明還有幾項並附 GitHub Release（#137：超過 4096 字 Telegram 會拒收）。
 */
export function deployNoticeText(change: Exclude<VersionChange, "same"> | "config", current: SeenVersion,
  sections: ReleaseSection[], timeZone: string, release: string | null = null): string {
  const id = current.id.slice(0, 8);
  const when = shortTime(current.at, timeZone);
  if (change === "rollback") return `Gleaner 已回退到 ${when} 建立的版本（版本 ${id}）。之後版本的新功能與修正暫時不在。`;
  if (change === "restore") return `Gleaner 已換回 ${when} 建立的版本（版本 ${id}），回退期間拿掉的新功能與修正恢復了。`;
  if (change === "config") return `Gleaner 已重新部署（版本 ${id}，${when} 建立）：這次只更新設定，沒有新的功能或修正。`;
  const developing = sections.some((s) => s.version === null);
  const label = release === null ? "新版本" : developing ? ` ${release} 之後的開發版` : ` ${release}`;
  const lines = [`Gleaner 已更新到${label}（版本 ${id}，${when} 建立）`];
  const own = developing ? null : release;
  const labelled = sections.length > 1 || sections.some((s) => s.version !== own);
  for (const { version, notes, partial } of sections) {
    if (labelled) lines.push(`〔${version ?? "開發中"}〕${version === own ? "" : EARLIER}`);
    if (notes.highlights?.length) {
      // 有重點（#80）：只列重點，其他寫數量並附完整內容的連結。部分項目之前通知過時不寫數量：
      // 剩下的數量和連結裡的全部對不上，看起來像這一版只有那幾項（1.7.0 的通知寫「完整的 1 項新功能」）。
      const url = version === null ? UNRELEASED_URL : `${RELEASES_URL}/tag/v${version}`;
      const counts = partial ? "" : [notes.features.length ? `${notes.features.length} 項${FEATURES}` : "",
        notes.fixes.length ? `${notes.fixes.length} 項${FIXES}` : ""].filter(Boolean).join("、");
      lines.push(`${HIGHLIGHTS}：`, ...notes.highlights.map((item) => `・${item}`), counts ? `完整的 ${counts}：${url}` : `完整內容：${url}`);
      continue;
    }
    if (notes.features.length) lines.push(`${FEATURES}：`, ...notes.features.map((item) => `・${item}`));
    if (notes.fixes.length) lines.push(`${FIXES}：`, ...notes.fixes.map((item) => `・${item}`));
  }
  if (lines.length === 1) lines.push("這一版沒有寫變更說明。");
  const text = lines.join("\n");
  if (text.length <= NOTICE_MAX_CHARS) return text;
  const items = lines.filter((line) => line.startsWith("・")).length;
  const kept: string[] = [];
  let length = 0;
  for (const line of lines) {
    if (length + line.length + 1 > NOTICE_MAX_CHARS - 40 - RELEASES_URL.length) break;
    kept.push(line);
    length += line.length + 1;
  }
  const shown = kept.filter((line) => line.startsWith("・")).length;
  return [...kept, `…還有 ${items - shown} 項，完整內容見 ${RELEASES_URL}`].join("\n");
}
