// 部署通知（#124）：部署腳本呼叫 /deployed、以及 Worker 每 15 分鐘的排程，把目前的版本傳進來；
// 發現新版本或回退就靜音通知擁有者一次。
// 送出與失敗規則和其他通知相同（Alerts.notifyOwner）：先記下再送；結果不明不補發；被明確拒絕就還原，等一小時再試。
// #137：排程可能碰到還沒換掉的舊執行個體，看到較舊的版本不一定是回退，所以只有部署腳本（/deployed）才判斷回退與換回。
import {
  LATEST_RELEASE_API, type ReleaseNotes, changelogSections, compareVersions, deployNoticeText, latestRelease, parseLatestRelease,
  parseSeen, pendingSections, rememberVersion, updateNoticeText, versionAt, versionChange,
} from "../core/release-notes.ts";
import { withDeadline } from "../http.ts";
import { log } from "../log.ts";
import type { InboxHost } from "./host.ts";

/** meta：看過的版本（JSON，[{ id, at }]，最後一筆是上次通知的版本）。 */
export const DEPLOY_VERSIONS_KEY = "deploy_versions";
/** meta：上一次通知新版本時「未發布」的項目（JSON）；已通知過的項目不再重複列（#137）。 */
const DEPLOY_NOTES_KEY = "deploy_notes";
/** meta：上一次通知新版本時最新的正式版本號（1.0.0 起）；之後的每個正式版本合併成一則通知。 */
export const DEPLOY_RELEASE_KEY = "deploy_release";
const RETRY_KEY = "deploy_notice_retry_at";
/** meta：下一次查 GitHub 最新正式版本的時間（秒）。 */
export const UPDATE_CHECK_KEY = "update_check_at";
/** meta：已經提醒過的最新正式版本號。 */
const UPDATE_NOTIFIED_KEY = "update_notified";
const UPDATE_RETRY_KEY = "update_notice_retry_at";
const DAY_SECONDS = 86400;
const HOUR_SECONDS = 3600;
const USER_AGENT = "Gleaner (+https://github.com/Command1264/Gleaner)";

/**
 * checkUpdate 做了什麼：sent 已提醒；notified 這一版提醒過；current 沒有更新的正式版本；waiting 還沒到下次檢查；
 * failed 查不到（一小時後再試）；disabled 關掉了；unconfigured／paused／rejected／unknown 同 AnnounceResult。
 */
export type UpdateResult = "sent" | "notified" | "current" | "waiting" | "failed" | "disabled" | "unconfigured" | "paused" |
  "rejected" | "unknown";

/** Version metadata binding 的內容（只用到 ID 與建立時間）。 */
export type VersionInfo = { id: string; timestamp: string };

/**
 * announce 做了什麼：sent 已送出；same 版本沒變；ignored 排程看到較舊的版本（不判斷回退）；
 * unconfigured 沒有 Telegram 或擁有者；paused Telegram 限流或等重送；rejected 被 Telegram 拒絕（之後重送）；unknown 結果不明；
 * stale InboxDO 還在跑舊程式（它打包的 CHANGELOG 是舊的），什麼都不做，等它換成新程式再比對。
 */
export type AnnounceResult = "sent" | "same" | "ignored" | "unconfigured" | "paused" | "rejected" | "unknown" | "stale";

export class Releases {
  private readonly host: InboxHost;

  constructor(host: InboxHost) {
    this.host = host;
  }

  /**
   * 和看過的版本比較，需要時送出部署通知。changelog 是這個版本打包時的 CHANGELOG.md。
   * fromDeploy：部署腳本呼叫（/deployed）時才判斷回退與換回；排程只通知新版本（#137）。
   */
  async announce(version: VersionInfo, changelog: string, { fromDeploy = false } = {}): Promise<AnnounceResult> {
    const { host } = this;
    const { store } = host;
    if (!version.id || !host.telegram.token || host.owner === null) return "unconfigured";
    const now = host.clock();
    if (store.pausedUntil("telegram_pause") > now || store.meta(RETRY_KEY) > now) return "paused";
    const raw = store.metaText(DEPLOY_VERSIONS_KEY);
    const seen = parseSeen(raw);
    const current = { id: version.id, at: versionAt(version.timestamp) ?? now };
    const change = versionChange(seen, current);
    if (change === "same") return "same";
    if (change !== "new" && !fromDeploy) return "ignored";
    const previousNotes = store.metaText(DEPLOY_NOTES_KEY);
    const previousRelease = store.metaText(DEPLOY_RELEASE_KEY);
    const sections = changelogSections(changelog);
    const release = latestRelease(changelog);
    const pending = pendingSections(sections, previousRelease || null, parseNotes(previousNotes));
    const configOnly = change === "new" && seen.length > 0 && pending.length === 0;
    store.setMeta(DEPLOY_VERSIONS_KEY, JSON.stringify(rememberVersion(seen, current)));
    if (change === "new") {
      store.setMeta(DEPLOY_NOTES_KEY, JSON.stringify(sections.find((s) => s.version === null)?.notes ?? { features: [], fixes: [] }));
      store.setMeta(DEPLOY_RELEASE_KEY, release ?? "");
    }
    const kind = configOnly ? "config" : change;
    const { rejected, status } = await host.alerts.notifyOwner([deployNoticeText(kind, current, pending, host.timeZone, release)],
      [[DEPLOY_VERSIONS_KEY, raw], [DEPLOY_NOTES_KEY, previousNotes], [DEPLOY_RELEASE_KEY, previousRelease]],
      `deploy_notice_${kind}`, RETRY_KEY, { silent: true });
    return status === 0 ? "sent" : rejected ? "rejected" : "unknown";
  }

  /**
   * 新版本提醒（#54 升級方式）：每天查一次 GitHub 上最新的正式版本，比這個版本打包的 CHANGELOG 裡最新的正式版本新，
   * 就靜音提醒擁有者一次（同一版只提醒一次）。只送固定的網址與 Gleaner 的 User-Agent，不帶任何使用者的資料。
   * 查不到（限流、網路）時一小時後再試；送出與失敗規則同部署通知（Alerts.notifyOwner）。
   */
  async checkUpdate(changelog: string, { enabled, fetcher = fetch }: { enabled: boolean; fetcher?: typeof fetch }):
    Promise<UpdateResult> {
    const { host } = this;
    const { store } = host;
    if (!enabled) return "disabled";
    if (!host.telegram.token || host.owner === null) return "unconfigured";
    const current = latestRelease(changelog);
    if (current === null) return "current";
    const now = host.clock();
    if (store.meta(UPDATE_CHECK_KEY) > now) return "waiting";
    if (store.pausedUntil("telegram_pause") > now || store.meta(UPDATE_RETRY_KEY) > now) return "paused";
    store.setMeta(UPDATE_CHECK_KEY, now + DAY_SECONDS);
    let latest: { version: string; url: string } | null = null;
    let status = 0;
    try {
      latest = await withDeadline(10_000, async (signal) => {
        const res = await fetcher(LATEST_RELEASE_API, {
          headers: { accept: "application/vnd.github+json", "user-agent": USER_AGENT },
          redirect: "manual", signal,
        });
        status = res.status;
        return res.ok ? parseLatestRelease(await res.json().catch(() => null)) : null;
      });
    } catch {
      status = 0;
    }
    if (latest === null) {
      store.setMeta(UPDATE_CHECK_KEY, now + HOUR_SECONDS);
      log("WARN", "update_check_failed", { status });
      return "failed";
    }
    if (compareVersions(latest.version, current) <= 0) return "current";
    const previous = store.metaText(UPDATE_NOTIFIED_KEY);
    if (previous === latest.version) return "notified";
    store.setMeta(UPDATE_NOTIFIED_KEY, latest.version);
    const result = await host.alerts.notifyOwner([updateNoticeText(latest, current)], [[UPDATE_NOTIFIED_KEY, previous]],
      "update_notice", UPDATE_RETRY_KEY, { silent: true });
    // 被拒絕時等重送時間（UPDATE_RETRY_KEY）到了就再查，不必再等一天。
    if (result.rejected) store.setMeta(UPDATE_CHECK_KEY, 0);
    return result.status === 0 ? "sent" : result.rejected ? "rejected" : "unknown";
  }
}

/** meta 裡記下的「未發布」項目；格式不對時當成沒有通知過任何項目。 */
function parseNotes(text: string): ReleaseNotes {
  try {
    const value = JSON.parse(text) as Partial<ReleaseNotes> | null;
    const list = (v: unknown) => (Array.isArray(v) ? v.filter((i): i is string => typeof i === "string") : []);
    const highlights = list(value?.highlights);
    return { ...(highlights.length ? { highlights } : {}), features: list(value?.features), fixes: list(value?.fixes) };
  } catch {
    return { features: [], fixes: [] };
  }
}
