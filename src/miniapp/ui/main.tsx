// 管理畫面（Telegram Mini App，#52）的進入點。第二版起可以在「名單與稽核」增刪網域名單，第三版在「狀態」加上動作按鈕，第四版的匯出與補讀進度會自動更新，
// 第六版在「設定」可以直接改不用部署的設定。#133 第 3 步加上「分類」分頁（切到這個分頁時才讀資料）。
import { render } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { AuditAction, AuditActionResponse, AuditActionResult, CardProgress, CommandAction, CommandActionResponse,
  CommandActionResult, DashboardProgress, DashboardResponse, DomainAction, DomainActionResponse, DomainActionResult,
  AgentConnectionsResponse, ProgressResponse, VaultKeyResponse, VaultKeyResult, ProposalAction, SettingActionResponse, SettingActionResult, SuggestionAction, TaxonomyActionResponse, TaxonomyPage, TaxonomyPageResponse }
  from "../types.ts";
import type { TaxonomyEdit } from "../../core/taxonomy.ts";
import { Tabs } from "./components.tsx";
import { confirmBox, webApp } from "./webapp.ts";
import { TaxonomyTab } from "./taxonomy.tsx";
import { type AgentList, type Dashboard, ListsView, type Notice, NoticeDialog, SettingsView, StatusView, UsageView } from "./views.tsx";
import { isStalePage, pageVersion } from "./version.ts";

/** 這個畫面載入時的 Worker 版本（#234），和資料的版本比對，看得出是不是快取的舊畫面。 */
const PAGE_VERSION = pageVersion(document);

type TabId = "status" | "usage" | "settings" | "lists" | "taxonomy";
const TABS: Array<{ id: TabId; label: string }> = [
  { id: "status", label: "狀態" },
  { id: "usage", label: "用量" },
  { id: "settings", label: "設定" },
  { id: "lists", label: "名單與稽核" },
  { id: "taxonomy", label: "分類" },
];

const ERROR_TEXT: Record<string, string> = {
  unauthorized: "只有 Gleaner 的擁有者能看這個畫面。請從 Bot 的選單按鈕打開。",
  expired: "這次開啟已經太久，請關掉畫面再從 Bot 打開一次。",
  outside: "請在 Telegram 裡從 Bot 的選單按鈕打開這個畫面。",
};
const fallbackError = "暫時讀不到資料，請稍後再按「重新整理」。";


function applyScheme(): void {
  document.documentElement.dataset.scheme = webApp?.colorScheme ?? "light";
}

async function load(): Promise<{ data: Dashboard } | { error: string }> {
  const initData = webApp?.initData ?? "";
  if (!initData) return { error: ERROR_TEXT.outside };
  try {
    const response = await fetch("/app/api/dashboard", { headers: { "X-Telegram-Init-Data": initData }, cache: "no-store" });
    const body = await response.json() as DashboardResponse;
    if (body.ok) return { data: body.data };
    return { error: ERROR_TEXT[body.error] ?? fallbackError };
  } catch {
    return { error: fallbackError };
  }
}

const ACTION_ERROR = "沒有改成，請稍後再試一次。";

async function sendAction(action: DomainAction, host: string): Promise<{ result: DomainActionResult } | { error: string }> {
  const initData = webApp?.initData ?? "";
  if (!initData) return { error: ERROR_TEXT.outside };
  try {
    const response = await fetch("/app/api/domains", { method: "POST", cache: "no-store",
      headers: { "X-Telegram-Init-Data": initData, "content-type": "application/json" }, body: JSON.stringify({ action, host }) });
    const body = await response.json() as DomainActionResponse;
    if (body.ok) return { result: body.result };
    return { error: ERROR_TEXT[body.error] ?? ACTION_ERROR };
  } catch {
    return { error: ACTION_ERROR };
  }
}

async function sendCommand(action: CommandAction): Promise<{ result: CommandActionResult } | { error: string }> {
  const initData = webApp?.initData ?? "";
  if (!initData) return { error: ERROR_TEXT.outside };
  try {
    const response = await fetch("/app/api/commands", { method: "POST", cache: "no-store",
      headers: { "X-Telegram-Init-Data": initData, "content-type": "application/json" }, body: JSON.stringify({ action }) });
    const body = await response.json() as CommandActionResponse;
    if (body.ok) return { result: body.result };
    return { error: ERROR_TEXT[body.error] ?? COMMAND_ERROR };
  } catch {
    return { error: COMMAND_ERROR };
  }
}

const COMMAND_ERROR = "沒有執行成功，請稍後再試一次。";

async function sendAudit(action: AuditAction, batch: number, n: number | null): Promise<{ result: AuditActionResult } | { error: string }> {
  const initData = webApp?.initData ?? "";
  if (!initData) return { error: ERROR_TEXT.outside };
  try {
    const response = await fetch("/app/api/audit", { method: "POST", cache: "no-store",
      headers: { "X-Telegram-Init-Data": initData, "content-type": "application/json" }, body: JSON.stringify({ action, batch, n }) });
    const body = await response.json() as AuditActionResponse;
    if (body.ok) return { result: body.result };
    return { error: ERROR_TEXT[body.error] ?? COMMAND_ERROR };
  } catch {
    return { error: COMMAND_ERROR };
  }
}

async function sendSetting(key: string, value: string | null, test: boolean): Promise<{ result: SettingActionResult } | { error: string }> {
  const initData = webApp?.initData ?? "";
  if (!initData) return { error: ERROR_TEXT.outside };
  try {
    const response = await fetch("/app/api/settings", { method: "POST", cache: "no-store",
      headers: { "X-Telegram-Init-Data": initData, "content-type": "application/json" }, body: JSON.stringify({ key, value, test }) });
    const body = await response.json() as SettingActionResponse;
    if (body.ok) return { result: body.result };
    return { error: ERROR_TEXT[body.error] ?? ACTION_ERROR };
  } catch {
    return { error: ACTION_ERROR };
  }
}

/** 推導被 Cloudflare 中止或連不上時的說明（#194 Q5）。 */
const VAULT_KEY_ERROR = "這次沒算完，沒有設定。可以再試一次；一直失敗的話，改在電腦上執行 node scripts/vault-key.ts。";

/** Obsidian 加密密碼（#194）。 */
async function sendVaultPassword(password: string): Promise<{ result: VaultKeyResult } | { error: string }> {
  const initData = webApp?.initData ?? "";
  if (!initData) return { error: ERROR_TEXT.outside };
  try {
    const response = await fetch("/app/api/vault-key", { method: "POST", cache: "no-store",
      headers: { "X-Telegram-Init-Data": initData, "content-type": "application/json" }, body: JSON.stringify({ password }) });
    const body = await response.json() as VaultKeyResponse;
    if (body.ok) return { result: body.result };
    return { error: ERROR_TEXT[body.error] ?? VAULT_KEY_ERROR };
  } catch {
    return { error: VAULT_KEY_ERROR };
  }
}

/** 讀「分類」分頁的資料（#133 第 3 步）。 */
async function loadTaxonomy(): Promise<{ page: TaxonomyPage } | { error: string }> {
  const initData = webApp?.initData ?? "";
  if (!initData) return { error: ERROR_TEXT.outside };
  try {
    const response = await fetch("/app/api/taxonomy", { headers: { "X-Telegram-Init-Data": initData }, cache: "no-store" });
    const body = await response.json() as TaxonomyPageResponse;
    if (body.ok) return { page: body.page };
    return { error: ERROR_TEXT[body.error] ?? fallbackError };
  } catch {
    return { error: fallbackError };
  }
}

/** 改分類樹或全部復原（POST /app/api/taxonomy）。 */
async function sendTaxonomy(body: TaxonomyEdit | { kind: "undo"; job: number }
  | { kind: "suggestion"; id: number; action: SuggestionAction; name?: string; hint?: string }
  | { kind: "proposal"; id: number; action: ProposalAction }): Promise<{ done: boolean; message: string } | { error: string }> {
  const initData = webApp?.initData ?? "";
  if (!initData) return { error: ERROR_TEXT.outside };
  try {
    const response = await fetch("/app/api/taxonomy", { method: "POST", cache: "no-store",
      headers: { "X-Telegram-Init-Data": initData, "content-type": "application/json" }, body: JSON.stringify(body) });
    const got = await response.json() as TaxonomyActionResponse;
    if (got.ok) return got.result;
    return { error: ERROR_TEXT[got.error] ?? ACTION_ERROR };
  } catch {
    return { error: ACTION_ERROR };
  }
}

/** 已連線的 Agent（#133 第 4 步 Q49）：GET 列出，POST 撤銷一個或取名。 */
async function agentsRequest(body: { action: "revoke"; id: string } | { action: "rename"; id: string; name: string } | null):
  Promise<NonNullable<AgentList> | { error: string }> {
  const initData = webApp?.initData ?? "";
  if (!initData) return { error: ERROR_TEXT.outside };
  try {
    const response = await fetch("/app/api/agents", body
      ? { method: "POST", cache: "no-store", headers: { "X-Telegram-Init-Data": initData, "content-type": "application/json" },
        body: JSON.stringify(body) }
      : { headers: { "X-Telegram-Init-Data": initData }, cache: "no-store" });
    const got = await response.json() as AgentConnectionsResponse;
    if (got.ok) return { enabled: got.enabled, connections: got.connections };
    if (got.error === "not_found") return { error: "找不到這個連線，可能已經撤銷或過期。請切到別的分頁再回來重新讀取。" };
    return { error: ERROR_TEXT[got.error] ?? (body ? ACTION_ERROR : fallbackError) };
  } catch {
    return { error: body ? ACTION_ERROR : fallbackError };
  }
}

/** 讀進度；失敗時回 null（下一輪再試）。 */
async function loadProgress(): Promise<DashboardProgress | null> {
  const initData = webApp?.initData ?? "";
  if (!initData) return null;
  try {
    const response = await fetch("/app/api/progress", { headers: { "X-Telegram-Init-Data": initData }, cache: "no-store" });
    const body = await response.json() as ProgressResponse;
    return body.ok ? body.progress : null;
  } catch {
    return null;
  }
}

/** 還有沒結束的匯出或補讀。 */
const running = (p: DashboardProgress | null): boolean =>
  Boolean(p && [p.export, p.backfill, p.audit].some((item) => item && !item.final));
/** 自動更新的間隔：匯出與稽核套用通常幾十秒到 1～2 分鐘就完成，讀得勤一點；只有補讀時放慢（每次都要數整張補讀表）。 */
const pollDelay = (p: DashboardProgress): number => ((p.export && !p.export.final) || p.audit ? 5000 : 10000);
/** 自動更新最多持續這麼久，之後請使用者按「重新整理」（畫面開著忘了關時不一直讀）。 */
const POLL_LIMIT_MS = 30 * 60 * 1000;

function App() {
  // 通知的「打開分類分頁」按鈕開的是 /app#taxonomy（#133 第 5 步）。
  const [tab, setTab] = useState<TabId>(location.hash === "#taxonomy" ? "taxonomy" : "status");
  const [data, setData] = useState<Dashboard | null>(null);
  // 等待中的按鈕（按鈕裡轉圈）與對話框（沒做成的原因、讀不到資料、測試結果）；卡片上方不預留訊息的位置（2026-12-09 使用者要求）。
  const [pending, setPending] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState(true);
  const [acting, setActing] = useState(false);
  const [commanding, setCommanding] = useState(false);
  const [commandMessage, setCommandMessage] = useState("");
  // 匯出與補讀的進度：和其他資料分開更新，進行中時定時只讀進度（不重抓整個畫面，也不檢查 Notion）。
  const [progress, setProgress] = useState<DashboardProgress | null>(null);
  const [watch, setWatch] = useState<CardProgress | null>(null);
  const [auditing, setAuditing] = useState(false);
  const [pollStopped, setPollStopped] = useState(false);
  const [changing, setChanging] = useState(false);
  const [tick, setTick] = useState(0);
  const pollStart = useRef(0);
  // 「分類」分頁（#133 第 3 步）：第一次切過去時才讀；改名、合併、刪除在背景跑時定時重讀（安靜更新）。
  const [taxonomy, setTaxonomy] = useState<TaxonomyPage | null>(null);
  const [taxonomyActing, setTaxonomyActing] = useState(false);
  const [taxonomyTick, setTaxonomyTick] = useState(0);
  const [taxonomyStopped, setTaxonomyStopped] = useState(false);
  const taxonomyStart = useRef(0);
  // 設定分頁「已連線的 Agent」：切到設定分頁時讀。
  const [agents, setAgents] = useState<AgentList>(null);

  // 名單動作：成功時只換掉名單（其他資料不重抓），名單本身就是結果；沒做成時用對話框說明原因。
  // 白名單上的網域要封鎖時先確認，再用 forceblock 送一次。
  const act = async (action: DomainAction, host: string): Promise<boolean> => {
    setActing(true);
    setPending(`domain:${action}:${host}`);
    const res = await sendAction(action, host);
    setActing(false);
    setPending(null);
    if ("error" in res) {
      setNotice({ text: res.error });
      return false;
    }
    const { result } = res;
    setData((d) => (d ? { ...d, domains: result.domains } : d));
    if (result.confirm && result.host) {
      if (await confirmBox(result.message)) return act("forceblock", result.host);
      return false;
    }
    if (!result.done) setNotice({ text: result.message });
    return result.done;
  };

  // 動作按鈕：結果顯示在按鈕上方，完成後重新整理一次（狀態的數字會變）。匯出被大量刪除保護擋下時先確認，再用 export-delete 送一次。
  const command = async (action: CommandAction): Promise<void> => {
    setCommanding(true);
    setPending(`command:${action}`);
    const res = await sendCommand(action);
    setCommanding(false);
    setPending(null);
    if ("error" in res) {
      setCommandMessage(res.error);
      return;
    }
    const { result } = res;
    setCommandMessage(result.message);
    setWatch(result.progress);
    void refresh();
    if (result.confirm) {
      if (await confirmBox(result.confirm)) await command("export-delete");
      else setCommandMessage(`${result.message}
沒有從 Obsidian 刪除卡片。`);
    }
  };

  // 手動暫停與恢復（/pause、/resume）：做成時「背景工作」那一列的文字與按鈕就是結果，其他數字在背景重新整理；沒做成用對話框說明。
  const togglePause = async (action: "pause" | "resume"): Promise<void> => {
    setCommanding(true);
    setPending(`command:${action}`);
    const res = await sendCommand(action);
    setCommanding(false);
    setPending(null);
    if ("error" in res) {
      setNotice({ text: res.error });
      return;
    }
    const { pause } = res.result;
    if (pause) setData((d) => (d ? { ...d, usage: { ...d.usage, pause } } : d));
    void refresh();
  };

  // 稽核動作：成功時只換掉稽核紀錄（每筆的結果就在紀錄上），再讀一次進度（套用中就開始自動更新，套用完重新整理）；
  // 沒做成時用對話框說明原因。
  const auditAct = async (action: AuditAction, batch: number, n: number | null): Promise<void> => {
    setAuditing(true);
    setPending(`audit:${action}:${batch}:${n ?? "all"}`);
    const res = await sendAudit(action, batch, n);
    if ("error" in res) {
      setAuditing(false);
      setPending(null);
      setNotice({ text: res.error });
      return;
    }
    const { result } = res;
    setData((d) => (d ? { ...d, audits: result.audits } : d));
    if (result.done) {
      const next = await loadProgress();
      if (next) setProgress(next);
    } else setNotice({ text: result.message });
    setAuditing(false);
    setPending(null);
  };

  // 改設定（第六版）：立刻生效，不用確認（只有刪除類的動作才確認，2026-12-08 使用者決定）；成功時只換掉可改的設定。
  // 改成功時畫面上的值就是結果，不另外顯示文字；沒改成（或連不上）與測試模型（test，只回報結果、不改設定）的結果用對話框顯示
  // （2026-12-09 使用者驗收回饋：卡片上方不要放訊息）。
  // 測試要等每個模型回應，先開對話框畫無限進度條，結果出來再換成結果。
  const changeSetting = async (key: string, value: string | null, test = false): Promise<void> => {
    setChanging(true);
    setPending(`setting:${key}:${test ? "test" : value === null ? "reset" : "save"}`);
    if (test) setNotice({ text: "正在測試，每個模型呼叫一次…", pending: true });
    const res = await sendSetting(key, value, test);
    setChanging(false);
    setPending(null);
    if ("error" in res) setNotice({ text: res.error });
    else {
      const { result } = res;
      setData((d) => (d ? { ...d, editable: result.editable } : d));
      if (test || !result.done) setNotice({ text: result.message });
      else setNotice(null);
    }
  };

  // Obsidian 加密密碼（#194）：按鈕原地轉圈、其他按鈕停用；設定成功時卡片換成「已設定」，沒設定成用對話框說明原因。
  const setVaultPassword = async (password: string): Promise<boolean> => {
    setChanging(true);
    setPending("vault-key");
    const res = await sendVaultPassword(password);
    setChanging(false);
    setPending(null);
    if ("error" in res) {
      setNotice({ text: res.error });
      return false;
    }
    if (!res.result.done) {
      setNotice({ text: res.result.message });
      return false;
    }
    setData((d) => (d?.vaultKey ? { ...d, vaultKey: { ...d.vaultKey, source: "app" } } : d));
    return true;
  };

  // 「分類」分頁：手動讀取（切到分頁、按重新整理）失敗時用對話框說明；背景重讀失敗保持安靜，保留上一次的資料。
  const refreshTaxonomy = async (manual = false): Promise<void> => {
    const result = await loadTaxonomy();
    if ("page" in result) setTaxonomy(result.page);
    else if (manual) setNotice({ text: result.error });
  };

  // 改分類樹：改成時重讀分頁（清單、用量、進度都會變），不另外顯示文字；沒改成時用對話框說明原因。
  const taxonomyAct = async (edit: TaxonomyEdit): Promise<boolean> => {
    setTaxonomyActing(true);
    setPending(edit.kind === "addCategory" || edit.kind === "addTag" ? `taxonomy:${edit.kind}:` : `taxonomy:${edit.kind}:${edit.name}`);
    const res = await sendTaxonomy(edit);
    if ("error" in res) setNotice({ text: res.error });
    else {
      if (!res.done) setNotice({ text: res.message });
      await refreshTaxonomy();
    }
    setTaxonomyActing(false);
    setPending(null);
    return !("error" in res) && res.done;
  };

  // 自動建議（#133 第 5 步）：新增、合併、取消。新增與合併在背景做，分頁會自動重讀到做完。
  const taxonomySuggest = async (id: number, action: SuggestionAction, edits?: { name: string; hint: string }): Promise<void> => {
    setTaxonomyActing(true);
    setPending(`suggestion:${action}:${id}`);
    const res = await sendTaxonomy({ kind: "suggestion", id, action, ...(edits ?? {}) });
    if ("error" in res) setNotice({ text: res.error });
    else {
      if (!res.done) setNotice({ text: res.message });
      await refreshTaxonomy();
    }
    setTaxonomyActing(false);
    setPending(null);
  };

  // 本機 Agent 的提案（#133 第 4 步 Q48）：同意後在背景套用，分頁會自動重讀到做完。
  const taxonomyProposal = async (id: number, action: ProposalAction): Promise<void> => {
    setTaxonomyActing(true);
    setPending(`proposal:${action}:${id}`);
    const res = await sendTaxonomy({ kind: "proposal", id, action });
    if ("error" in res) setNotice({ text: res.error });
    else {
      if (!res.done) setNotice({ text: res.message });
      await refreshTaxonomy();
    }
    setTaxonomyActing(false);
    setPending(null);
  };

  const taxonomyUndo = async (job: number): Promise<void> => {
    setTaxonomyActing(true);
    setPending(`taxonomy:undo:${job}`);
    const res = await sendTaxonomy({ kind: "undo", job });
    if ("error" in res) setNotice({ text: res.error });
    else {
      if (!res.done) setNotice({ text: res.message });
      await refreshTaxonomy();
    }
    setTaxonomyActing(false);
    setPending(null);
  };

  useEffect(() => {
    if (tab === "taxonomy" && !taxonomy) void refreshTaxonomy(true);
    if (tab === "settings") {
      void agentsRequest(null).then((res) => {
        if ("error" in res) setNotice({ text: res.error });
        else setAgents(res);
      });
    }
  }, [tab]);

  const revokeAgent = async (id: string, client: string): Promise<void> => {
    if (!await confirmBox(`撤銷「${client}」的連線？之後它要重新登入才能讀分類樹或提出修改。`)) return;
    setChanging(true);
    setPending(`agent:revoke:${id}`);
    const res = await agentsRequest({ action: "revoke", id });
    if ("error" in res) setNotice({ text: res.error });
    else setAgents(res);
    setChanging(false);
    setPending(null);
  };

  /** 替連線取名；成功時回 true（關掉輸入框）。 */
  const renameAgent = async (id: string, name: string): Promise<boolean> => {
    setChanging(true);
    setPending(`agent:rename:${id}`);
    const res = await agentsRequest({ action: "rename", id, name });
    const ok = !("error" in res);
    if ("error" in res) setNotice({ text: res.error });
    else setAgents(res);
    setChanging(false);
    setPending(null);
    return ok;
  };

  // 有改名、合併、刪除在跑時每 5 秒重讀分頁；跑完再讀一次就停。最多 30 分鐘；畫面在背景時先不讀。
  useEffect(() => {
    const working = taxonomy?.suggestions.ready.some((s) => s.state === "adopting" || s.state === "merging")
      || taxonomy?.proposals?.some((p) => p.state === "approved");
    if (tab !== "taxonomy" || (!taxonomy?.progress && !working)) {
      taxonomyStart.current = 0;
      return undefined;
    }
    if (!taxonomyStart.current) taxonomyStart.current = Date.now();
    if (Date.now() - taxonomyStart.current > POLL_LIMIT_MS) {
      setTaxonomyStopped(true);
      return undefined;
    }
    setTaxonomyStopped(false);
    const timer = setTimeout(async () => {
      if (document.hidden) setTaxonomyTick((n) => n + 1);
      else await refreshTaxonomy();
    }, 5000);
    return () => clearTimeout(timer);
  }, [tab, taxonomy, taxonomyTick]);

  // 重新整理：手動（按按鈕、打開畫面）時按鈕裡轉圈，失敗時保留上一次的資料、用對話框說明；
  // 動作做完或進度結束時的自動重新整理保持安靜（不轉圈、失敗也不跳對話框，下次再讀）。
  const refresh = async (manual = false) => {
    if (manual) setBusy(true);
    const result = await load();
    if ("data" in result) {
      setData(result.data);
      setProgress(result.data.progress);
    } else if (manual) {
      setNotice({ text: result.error });
    }
    if (manual && tab === "taxonomy") await refreshTaxonomy(true);
    if (manual) setBusy(false);
  };

  useEffect(() => {
    void refresh(true);
  }, []);

  // 有進行中的項目就定時讀進度；全部結束時重新整理一次，讓卡片上的數字跟著更新。畫面在背景時先不讀。
  useEffect(() => {
    if (!running(progress)) {
      pollStart.current = 0;
      return undefined;
    }
    if (!pollStart.current) pollStart.current = Date.now();
    if (Date.now() - pollStart.current > POLL_LIMIT_MS) {
      setPollStopped(true);
      return undefined;
    }
    setPollStopped(false);
    const timer = setTimeout(async () => {
      const next = document.hidden ? null : await loadProgress();
      if (!next) {
        setTick((t) => t + 1);
        return;
      }
      setProgress(next);
      if (!running(next)) void refresh();
    }, pollDelay(progress!));
    return () => clearTimeout(timer);
  }, [progress, tick]);

  return (
    <main>
      <header class="top">
        <div>
          <h1>Gleaner</h1>
          <p class="muted">{data ? `更新於 ${data.at}` : "--"}</p>
        </div>
        <button type="button" class={busy ? "refresh busy" : "refresh"} aria-busy={busy} onClick={() => void refresh(true)} disabled={busy}>
          重新整理
        </button>
      </header>
      {isStalePage(PAGE_VERSION, data?.workerVersion)
        ? <p class="stale" role="status">畫面不是最新版：請關掉管理畫面再重新打開。</p> : null}
      <NoticeDialog notice={notice} close={() => setNotice(null)} />
      <Tabs tabs={TABS} current={tab} onSelect={setTab} />
      <div class="content" role="tabpanel">
        {tab === "status" ? <StatusView data={data} command={command} commanding={commanding} pending={pending} message={commandMessage}
          progress={progress} watch={watch} pollStopped={pollStopped} /> : null}
        {tab === "usage" ? <UsageView data={data} togglePause={togglePause} commanding={commanding} pending={pending} /> : null}
        {tab === "settings" ? <SettingsView data={data} change={changeSetting} changing={changing} pending={pending}
          agents={agents} revokeAgent={revokeAgent} renameAgent={renameAgent} setVaultPassword={setVaultPassword} /> : null}
        {tab === "lists" ? <ListsView data={data} act={act} acting={acting} pending={pending} auditAct={auditAct}
          auditing={auditing} progress={progress} pollStopped={pollStopped} /> : null}
        {tab === "taxonomy" ? <TaxonomyTab page={taxonomy} act={taxonomyAct} undo={taxonomyUndo} suggest={taxonomySuggest} propose={taxonomyProposal} acting={taxonomyActing} pending={pending}
          pollStopped={taxonomyStopped} /> : null}
      </div>
    </main>
  );
}

applyScheme();
webApp?.onEvent("themeChanged", applyScheme);
webApp?.ready();
webApp?.expand();
const root = document.getElementById("root");
if (root) render(<App />, root);
