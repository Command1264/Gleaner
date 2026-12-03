// 部署通知（#124）：部署腳本呼叫 /deployed、以及 Worker 每 15 分鐘的排程，把目前的版本傳進來；
// 發現新版本或回退就靜音通知擁有者一次。
// 送出與失敗規則和其他通知相同（Alerts.notifyOwner）：先記下再送；結果不明不補發；被明確拒絕就還原，等一小時再試。
// #137：排程可能碰到還沒換掉的舊執行個體，看到較舊的版本不一定是回退，所以只有部署腳本（/deployed）才判斷回退與換回。
import {
  type ReleaseNotes, changelogSections, deployNoticeText, latestRelease, parseSeen, pendingSections, rememberVersion, versionAt,
  versionChange,
} from "../core/release-notes.ts";
import type { InboxHost } from "./host.ts";

/** meta：看過的版本（JSON，[{ id, at }]，最後一筆是上次通知的版本）。 */
export const DEPLOY_VERSIONS_KEY = "deploy_versions";
/** meta：上一次通知新版本時「未發布」的項目（JSON）；已通知過的項目不再重複列（#137）。 */
const DEPLOY_NOTES_KEY = "deploy_notes";
/** meta：上一次通知新版本時最新的正式版本號（1.0.0 起）；之後的每個正式版本合併成一則通知。 */
export const DEPLOY_RELEASE_KEY = "deploy_release";
const RETRY_KEY = "deploy_notice_retry_at";

/** Version metadata binding 的內容（只用到 ID 與建立時間）。 */
export type VersionInfo = { id: string; timestamp: string };

/**
 * announce 做了什麼：sent 已送出；same 版本沒變；ignored 排程看到較舊的版本（不判斷回退）；
 * unconfigured 沒有 Telegram 或擁有者；paused Telegram 限流或等重送；rejected 被 Telegram 拒絕（之後重送）；unknown 結果不明。
 */
export type AnnounceResult = "sent" | "same" | "ignored" | "unconfigured" | "paused" | "rejected" | "unknown";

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
}

/** meta 裡記下的「未發布」項目；格式不對時當成沒有通知過任何項目。 */
function parseNotes(text: string): ReleaseNotes {
  try {
    const value = JSON.parse(text) as Partial<ReleaseNotes> | null;
    const list = (v: unknown) => (Array.isArray(v) ? v.filter((i): i is string => typeof i === "string") : []);
    return { features: list(value?.features), fixes: list(value?.fixes) };
  } catch {
    return { features: [], fixes: [] };
  }
}
