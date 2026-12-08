// 管理畫面（Telegram Mini App，#52 第一版：唯讀）的進入點。
import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import type { DashboardResponse } from "../types.ts";
import { Tabs } from "./components.tsx";
import { type Dashboard, ListsView, SettingsView, StatusView, UsageView } from "./views.tsx";

type TabId = "status" | "usage" | "settings" | "lists";
const TABS: Array<{ id: TabId; label: string }> = [
  { id: "status", label: "狀態" },
  { id: "usage", label: "用量" },
  { id: "settings", label: "設定" },
  { id: "lists", label: "名單與稽核" },
];

const ERROR_TEXT: Record<string, string> = {
  unauthorized: "只有 Gleaner 的擁有者能看這個畫面。請從 Bot 的選單按鈕打開。",
  expired: "這次開啟已經太久，請關掉畫面再從 Bot 打開一次。",
  outside: "請在 Telegram 裡從 Bot 的選單按鈕打開這個畫面。",
};
const fallbackError = "暫時讀不到資料，請稍後再按「重新整理」。";

const webApp = window.Telegram?.WebApp;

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

function App() {
  const [tab, setTab] = useState<TabId>("status");
  const [data, setData] = useState<Dashboard | null>(null);
  const [error, setError] = useState<string>("");
  const [busy, setBusy] = useState(true);

  // 手動重新整理：按鈕顯示「更新中…」；失敗時保留上一次的資料，只在保留的位置顯示錯誤。
  const refresh = async () => {
    setBusy(true);
    const result = await load();
    if ("data" in result) {
      setData(result.data);
      setError("");
    } else {
      setError(result.error);
    }
    setBusy(false);
  };

  useEffect(() => {
    void refresh();
  }, []);

  return (
    <main>
      <header class="top">
        <div>
          <h1>Gleaner</h1>
          <p class="muted">{data ? `更新於 ${data.at}` : "--"}</p>
        </div>
        <button type="button" class="refresh" onClick={() => void refresh()} disabled={busy}>
          {busy ? "更新中…" : "重新整理"}
        </button>
      </header>
      <p class="error" role="alert">{error}</p>
      <Tabs tabs={TABS} current={tab} onSelect={setTab} />
      <div class="content" role="tabpanel">
        {tab === "status" ? <StatusView data={data} /> : null}
        {tab === "usage" ? <UsageView data={data} /> : null}
        {tab === "settings" ? <SettingsView data={data} /> : null}
        {tab === "lists" ? <ListsView data={data} /> : null}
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
