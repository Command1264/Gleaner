// 管理畫面的「分類」分頁（#133 第 3 步，2026-12-10 使用者同意 Q31～Q37）。由上到下：用量、Notion 不一致的事項、
// 改名合併刪除的進度、分類清單、標籤清單、最近的修改。改名、合併、刪除後卡片在背景改，進度在分頁上方自動更新。
// 「待處理的建議」（線上分類與整理自動建議的新分類或標籤，第 5 步 Q44）放在用量下面：到門檻的可以新增、合併或取消，
// 還在累積的收在「累積中」（只能看）。
import { useState } from "preact/hooks";
import { MAX_HINT, MAX_NAME, OTHER_TAG } from "../../core/taxonomy.ts";
import type { TaxonomyEdit } from "../../core/taxonomy.ts";
import type { ProposalAction, ProposalItem, SuggestionAction, SuggestionItem, TaxonomyJobItem, TaxonomyPage } from "../types.ts";
import { busyClass, Card, Meter } from "./components.tsx";
import { ProgressBox } from "./views.tsx";
import { confirmBox } from "./webapp.ts";

/** 送出一個修改：回傳有沒有改成（沒改成的原因由呼叫端用對話框說明）。等待中的按鈕是 `taxonomy:<kind>:<name>`。 */
export type TaxonomyActor = (edit: TaxonomyEdit) => Promise<boolean>;
/** 全部復原（等待中的按鈕是 `taxonomy:undo:<job>`）。 */
export type TaxonomyUndoer = (job: number) => Promise<void>;
/** 處理一個自動建議（等待中的按鈕是 `suggestion:<action>:<id>`）；新增時可以改名稱與說明。 */
/** 同意或拒絕本機 Agent 的提案（#133 第 4 步 Q48）。 */
export type ProposalActor = (id: number, action: ProposalAction) => Promise<void>;
export type SuggestionActor = (id: number, action: SuggestionAction, edits?: { name: string; hint: string }) => Promise<void>;

type Field = "category" | "tag";
type Mode = "rename" | "note" | "merge" | "delete";

/** 「主分類／子分類」的主分類（Q 已決定：Notion 裡單層選項，名稱用全形斜線分層）。 */
const mainOf = (name: string): string => name.split("／")[0].trim();

/** 卡片張數；還沒匯出過或讀不到時是「—」（Q31）。 */
const countText = (counts: TaxonomyPage["counts"], field: Field, name: string): string => {
  if (!counts) return "—";
  return `${(field === "category" ? counts.categories : counts.tags)[name] ?? 0} 張`;
};
const countOf = (counts: TaxonomyPage["counts"], field: Field, name: string): number | null =>
  counts ? (field === "category" ? counts.categories : counts.tags)[name] ?? 0 : null;
const cardsText = (n: number | null): string => (n === null ? "" : `（${n} 張卡片）`);
/** 「卡片」或「N 張卡片」（張數讀不到時不寫數字）。 */
const theCards = (n: number | null): string => (n === null ? "卡片" : `${n} 張卡片`);

const PHASE_TEXT: Record<string, string> = {
  collect: "進行中", apply: "進行中", remove: "進行中", done: "完成", incomplete: "沒有全部改完",
  undo: "復原中", "undo-apply": "復原中", "undo-remove": "復原中", undone: "已復原", "undo-incomplete": "沒有全部復原",
};

const level = (used: number, limit: number): "ok" | "warn" | "break" => (used >= limit ? "break" : used >= limit * 0.8 ? "warn" : "ok");

/** 一個分類或標籤：點名稱展開說明與按鈕；按按鈕在下面打開對應的表單。 */
function LabelRow({ field, name, note, count, others, fixed, counts, disabled, pending, act }: {
  field: Field; name: string; note: string; count: string; others: string[]; fixed: boolean;
  counts: TaxonomyPage["counts"]; disabled: boolean; pending: string | null; act: TaxonomyActor;
}) {
  const [mode, setMode] = useState<Mode | null>(null);
  const [text, setText] = useState("");
  const [target, setTarget] = useState("");
  const label = field === "category" ? "分類" : "標籤";
  const noteLabel = field === "category" ? "適用內容" : "什麼時候加";
  const open = (next: Mode) => {
    setMode(mode === next ? null : next);
    setText(next === "rename" ? name : next === "note" ? note : "");
    setTarget("");
  };
  const busy = (kind: string) => pending === `taxonomy:${kind}:${name}`;
  const done = (ok: boolean) => { if (ok) setMode(null); };
  const n = countOf(counts, field, name);
  const submit = async (e: Event) => {
    e.preventDefault();
    if (mode === "rename") {
      const to = text.trim();
      if (!to || to === name) return;
      done(await act(field === "category" ? { kind: "renameCategory", name, to } : { kind: "renameTag", name, to }));
    } else if (mode === "note") {
      done(await act(field === "category" ? { kind: "editCategory", name, hint: text.trim() } : { kind: "editTag", name, guide: text.trim() }));
    } else if (mode === "merge" || (mode === "delete" && field === "category")) {
      if (!target) return;
      // 合併與刪除先確認（只有刪除類的動作要確認，2026-12-08 使用者決定），寫出會影響幾張卡片（Q34）。
      const question = mode === "merge"
        ? `把${label}「${name}」${cardsText(n)}合併到「${target}」？卡片與收件匣會在背景改成「${target}」，之後可以全部復原。`
        : `刪除分類「${name}」？它的${theCards(n)}與收件匣頁面會在背景改成「${target}」，之後可以全部復原。`;
      if (!(await confirmBox(question))) return;
      done(await act(field === "category" ? { kind: "mergeCategory", name, into: target } : { kind: "mergeTag", name, into: target }));
    } else if (mode === "delete") {
      const question = `刪除標籤「${name}」？會從${theCards(n)}拿掉這個標籤（只剩這個標籤的卡片改成「${OTHER_TAG}」），之後可以全部復原。`;
      if (!(await confirmBox(question))) return;
      done(await act({ kind: "deleteTag", name }));
    }
  };
  const submitKind = mode === "rename" ? (field === "category" ? "renameCategory" : "renameTag")
    : mode === "note" ? (field === "category" ? "editCategory" : "editTag")
    : mode === "delete" && field === "tag" ? "deleteTag" : field === "category" ? "mergeCategory" : "mergeTag";
  return (
    <details class="label-row">
      <summary>
        <span class="label-name">{name}</span>
        <span class="muted label-count">{count}</span>
      </summary>
      <p class="label-note">{note || <span class="muted">（沒有說明）</span>}</p>
      <div class="label-actions">
        {fixed ? null : <button type="button" class="row-action plain" aria-pressed={mode === "rename"} disabled={disabled}
          onClick={() => open("rename")}>改名</button>}
        <button type="button" class="row-action plain" aria-pressed={mode === "note"} disabled={disabled}
          onClick={() => open("note")}>改說明</button>
        {fixed ? null : <button type="button" class="row-action plain" aria-pressed={mode === "merge"} disabled={disabled || !others.length}
          onClick={() => open("merge")}>合併到…</button>}
        {fixed ? null : <button type="button" class="row-action" aria-pressed={mode === "delete"}
          disabled={disabled || (field === "category" && !others.length)} onClick={() => open("delete")}>刪除</button>}
      </div>
      {mode ? (
        <form class="label-form" onSubmit={(e) => void submit(e)}>
          {mode === "rename" ? (
            <input type="text" aria-label={`${label}「${name}」的新名稱`} maxLength={MAX_NAME} value={text}
              onInput={(e) => setText((e.target as HTMLInputElement).value)} />
          ) : mode === "note" ? (
            <textarea aria-label={`${label}「${name}」的${noteLabel}`} maxLength={MAX_HINT} rows={3} value={text}
              onInput={(e) => setText((e.target as HTMLTextAreaElement).value)} />
          ) : mode === "merge" || field === "category" ? (
            <select aria-label={mode === "merge" ? `把「${name}」合併到` : `「${name}」的卡片改成`} value={target}
              onChange={(e) => setTarget((e.target as HTMLSelectElement).value)}>
              <option value="">{mode === "merge" ? "合併到…" : "卡片改成…"}</option>
              {others.map((o) => <option key={o} value={o}>{o}</option>)}
            </select>
          ) : (
            <p class="label-warn">會從{theCards(n)}拿掉這個標籤。</p>
          )}
          <button type="submit" class={busyClass(busy(submitKind), mode === "delete" ? "command danger" : "command")}
            aria-busy={busy(submitKind)}
            disabled={disabled || (mode === "rename" && (!text.trim() || text.trim() === name))
              || ((mode === "merge" || (mode === "delete" && field === "category")) && !target)}>
            {mode === "rename" ? "改名" : mode === "note" ? "儲存" : mode === "merge" ? "合併" : "刪除"}
          </button>
        </form>
      ) : null}
    </details>
  );
}

/** 新增分類或標籤：名稱、說明（標籤再選分組）。 */
function AddLabel({ field, groups, disabled, busy, act }: {
  field: Field; groups: string[]; disabled: boolean; busy: boolean; act: TaxonomyActor;
}) {
  const [name, setName] = useState("");
  const [note, setNote] = useState("");
  const [group, setGroup] = useState("");
  const label = field === "category" ? "分類" : "標籤";
  const submit = async (e: Event) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || (field === "tag" && !group)) return;
    const ok = await act(field === "category" ? { kind: "addCategory", name: trimmed, hint: note.trim() }
      : { kind: "addTag", name: trimmed, guide: note.trim(), group });
    if (ok) {
      setName("");
      setNote("");
    }
  };
  return (
    <form class="label-add" onSubmit={(e) => void submit(e)}>
      <input type="text" aria-label={`新${label}的名稱`} placeholder={`新${label}的名稱`} maxLength={MAX_NAME} value={name}
        onInput={(e) => setName((e.target as HTMLInputElement).value)} />
      <textarea aria-label={field === "category" ? "適用內容" : "什麼時候加這個標籤"} rows={2} maxLength={MAX_HINT}
        placeholder={field === "category" ? "適用內容（分類模型照這段判斷）" : "什麼時候加這個標籤（選填）"} value={note}
        onInput={(e) => setNote((e.target as HTMLTextAreaElement).value)} />
      <div class="label-add-row">
        {field === "tag" ? (
          <select aria-label="放在哪個分組" value={group} onChange={(e) => setGroup((e.target as HTMLSelectElement).value)}>
            <option value="">放在哪個分組…</option>
            {groups.map((g) => <option key={g} value={g}>{g}</option>)}
          </select>
        ) : null}
        <button type="submit" class={busyClass(busy, "command")} aria-busy={busy}
          disabled={disabled || !name.trim() || (field === "tag" && !group)}>新增{label}</button>
      </div>
    </form>
  );
}

function JobRow({ job, disabled, busy, undo }: { job: TaxonomyJobItem; disabled: boolean; busy: boolean; undo: TaxonomyUndoer }) {
  const press = async () => {
    if (await confirmBox(`把「${job.what}」全部復原？卡片與收件匣會在背景改回原來的名稱。`)) await undo(job.id);
  };
  return (
    <li class="job-row">
      <div class="job-head">
        <span><span class="muted">{job.when}</span> {job.what}</span>
        {job.undo === null && !job.notion
          ? <button type="button" class={busyClass(busy, "row-action")} aria-busy={busy} disabled={disabled}
            onClick={() => void press()}>全部復原</button>
          : <span class="result">{PHASE_TEXT[job.phase] ?? job.phase}</span>}
      </div>
      {job.notion ? <p class="note">跟著 Notion 畫面裡的改名；要改回去請在 Notion 再改一次名稱</p> : null}
    </li>
  );
}

/** 合併候選的一句話。 */
const mergeLine = (m: NonNullable<SuggestionItem["merge"]>): string => `把「${m.name}」（${m.count} 張）併入「${m.into}」（${m.intoCount} 張）`;

/**
 * 一個到門檻的建議（Q44）：名稱、說明、理由、累積的標題與三個按鈕；建議按的那個用主要樣式。
 * 用量到上限時「新增」不能按並說明原因；沒有合併候選時「合併」不能按。新增前可以改名稱與說明（Q43）。
 */
function SuggestionRow({ s, disabled, pending, onAct }: { s: SuggestionItem; disabled: boolean; pending: string | null; onAct: SuggestionActor }) {
  const [name, setName] = useState(s.name);
  const [hint, setHint] = useState(s.hint);
  const label = s.field === "category" ? "分類" : "標籤";
  const busy = (action: SuggestionAction) => pending === `suggestion:${action}:${s.id}`;
  const working = s.state === "adopting" || s.state === "merging";
  const style = (primary: boolean, action: SuggestionAction) => busyClass(busy(action), primary ? "command" : "row-action plain");
  const merge = async () => {
    if (!s.merge) return;
    const what = s.field === "category" ? "卡片與收件匣頁面" : "卡片";
    if (await confirmBox(`確定要${mergeLine(s.merge)}嗎？用到「${s.merge.name}」的 ${s.merge.count} 張${what}會在背景改成「${s.merge.into}」，`
      + `7 天內可以全部復原。「${s.name}」的建議會留著。`)) await onAct(s.id, "merge");
  };
  const cancel = async () => {
    if (await confirmBox(`取消建議新增${label}「${s.name}」？之後再有同樣的建議會從 0 開始累積。`)) await onAct(s.id, "cancel");
  };
  return (
    <li class="suggestion">
      <div class="job-head">
        <strong>{label}「{s.name}」</strong>
        <span class="result">{working ? (s.state === "adopting" ? "正在新增…" : "正在合併…") : `${s.count} ${s.field === "category" ? "筆分享" : "張卡片"}`}</span>
      </div>
      {s.reason ? <p class="note">理由：{s.reason}</p> : null}
      <details>
        <summary>累積的{s.field === "category" ? "分享" : "卡片"}（原本的分類：{s.from}）</summary>
        <ul class="lines">{s.items.map((item, i) => <li key={i}>{item.title}</li>)}</ul>
        {s.count > s.items.length ? <p class="muted">…還有 {s.count - s.items.length} 筆</p> : null}
      </details>
      <input type="text" aria-label={`新${label}的名稱`} maxLength={MAX_NAME} value={name} disabled={disabled || working}
        onInput={(e) => setName((e.target as HTMLInputElement).value)} />
      <textarea aria-label={s.field === "category" ? "適用內容" : "什麼時候加這個標籤"} rows={2} maxLength={MAX_HINT} value={hint}
        disabled={disabled || working} placeholder={s.field === "category" ? "適用內容（分類模型照這段判斷）" : "什麼時候加這個標籤（選填）"}
        onInput={(e) => setHint((e.target as HTMLTextAreaElement).value)} />
      <p class="note">{s.merge ? `合併候選：${mergeLine(s.merge)}` : "沒有合適的合併候選。"}</p>
      {s.full ? <p class="note">{label}已經到 Notion 的上限，要先合併或刪除一些才能新增。</p> : null}
      {s.message ? <p class="note">{s.message}</p> : null}
      <div class="label-add-row">
        <button type="button" class={style(s.focus === "add" && !s.full, "add")} aria-busy={busy("add")}
          disabled={disabled || working || s.full || !name.trim()} onClick={() => void onAct(s.id, "add", { name: name.trim(), hint: hint.trim() })}>
          新增{label}
        </button>
        <button type="button" class={style(s.focus === "merge" && Boolean(s.merge), "merge")} aria-busy={busy("merge")}
          disabled={disabled || working || !s.merge} onClick={() => void merge()}>合併</button>
        <button type="button" class={style(false, "cancel")} aria-busy={busy("cancel")} disabled={disabled || working}
          onClick={() => void cancel()}>取消</button>
      </div>
    </li>
  );
}

/** 本機 Agent 的一個提案（Q48）：修改內容、理由與「同意」「拒絕」；同意後在背景套用。 */
function ProposalRow({ p, disabled, pending, onAct }: { p: ProposalItem; disabled: boolean; pending: string | null; onAct: ProposalActor }) {
  const busy = (action: ProposalAction) => pending === `proposal:${action}:${p.id}`;
  const working = p.state === "approved";
  const approve = async () => {
    if (await confirmBox(`同意「${p.change}」？改名、合併、刪除會在背景改卡片，7 天內可以全部復原。`)) await onAct(p.id, "approve");
  };
  return (
    <li class="suggestion">
      <div class="job-head">
        <strong>{p.change}</strong>
        <span class="result">{working ? "正在套用…" : `來自 ${p.client || "本機 Agent"}`}</span>
      </div>
      {p.reason ? <p class="note">理由：{p.reason}</p> : null}
      <div class="label-add-row">
        <button type="button" class={busyClass(busy("approve"), "command")} aria-busy={busy("approve")} disabled={disabled || working}
          onClick={() => void approve()}>同意</button>
        <button type="button" class={busyClass(busy("reject"), "row-action plain")} aria-busy={busy("reject")} disabled={disabled || working}
          onClick={() => void onAct(p.id, "reject")}>拒絕</button>
      </div>
    </li>
  );
}

/** 待處理的建議（本機 Agent 的提案在前）與累積中的建議（Q44）。 */
function Suggestions({ page, disabled, pending, onAct, onProposal }: { page: TaxonomyPage; disabled: boolean; pending: string | null;
  onAct: SuggestionActor; onProposal: ProposalActor }) {
  const { ready, accumulating } = page.suggestions;
  const proposals = page.proposals ?? [];
  return (
    <Card title="待處理的建議">
      {proposals.length || ready.length ? (
        <ul class="rows suggestions">
          {proposals.map((p) => <ProposalRow key={`p${p.id}`} p={p} disabled={disabled} pending={pending} onAct={onProposal} />)}
          {ready.map((s) => <SuggestionRow key={s.id} s={s} disabled={disabled} pending={pending} onAct={onAct} />)}
        </ul>
      ) : <p class="muted">目前沒有建議。</p>}
      {accumulating.length ? (
        <details class="accumulating">
          <summary>累積中（{accumulating.length}）</summary>
          <ul class="lines">
            {accumulating.map((s) => (
              <li key={s.id}>{s.field === "category" ? "分類" : "標籤"}「{s.name}」：{s.count} {s.field === "category" ? "筆分享" : "張卡片"}
                {s.reason ? <span class="muted">（{s.reason}）</span> : null}</li>
            ))}
          </ul>
        </details>
      ) : null}
    </Card>
  );
}

export function TaxonomyTab({ page, act, undo, suggest, propose, acting, pending, pollStopped }: {
  page: TaxonomyPage | null; act: TaxonomyActor; undo: TaxonomyUndoer; suggest: SuggestionActor; propose: ProposalActor; acting: boolean;
  pending: string | null;
  pollStopped: boolean;
}) {
  const t = page?.view.taxonomy;
  const usage = page?.view.usage;
  const counts = page?.counts ?? null;
  // 改名、合併、刪除做完之前不接受下一個（後端也會擋，Q21）；新增與改說明照常可以。
  const ready = Boolean(page) && !acting;
  const categories = t?.categories ?? [];
  const tags = t?.tagGroups.flatMap((g) => g.tags.map((tag) => tag.name)) ?? [];
  const mains = new Set(categories.map((c) => mainOf(c.name))).size;
  return (
    <>
      <Card title="用量">
        <Meter label={usage ? `分類：${mains} 個主分類` : "分類"} detail={usage ? `Notion 選項 ${usage.categoryOptions}／${usage.limit}` : "--"}
          pct={usage ? Math.floor((usage.categoryOptions / usage.limit) * 100) : null}
          level={usage ? level(usage.categoryOptions, usage.limit) : "ok"} />
        <Meter label="標籤" detail={usage ? `${usage.tagOptions}／${usage.limit}` : "--"}
          pct={usage ? Math.floor((usage.tagOptions / usage.limit) * 100) : null}
          level={usage ? level(usage.tagOptions, usage.limit) : "ok"} />
        <p class="note">＊卡片張數用匯出到 Obsidian 的資料算，最多晚 15 分鐘</p>
      </Card>
      {page ? <Suggestions page={page} disabled={!ready} pending={pending} onAct={suggest} onProposal={propose} /> : null}
      {page?.notes.length ? (
        <Card title="Notion 選項和分類樹不一致">
          <ul class="lines">{page.notes.map((n) => <li key={n}>{n}</li>)}</ul>
        </Card>
      ) : null}
      {page?.progress ? (
        <Card title="正在修改">
          <ProgressBox id="progress-taxonomy" item={page.progress} stopped={pollStopped} />
        </Card>
      ) : null}
      <Card title="分類">
        {t ? categories.map((c) => (
          <LabelRow key={c.name} field="category" name={c.name} note={c.hint} count={countText(counts, "category", c.name)}
            others={categories.map((o) => o.name).filter((o) => o !== c.name)} fixed={false} counts={counts}
            disabled={!ready} pending={pending} act={act} />
        )) : <p class="muted">--</p>}
        <AddLabel field="category" groups={[]} disabled={!ready} busy={pending === "taxonomy:addCategory:"} act={act} />
      </Card>
      <Card title="標籤">
        {t ? t.tagGroups.map((g) => (
          <div class="label-group" key={g.name}>
            <h3>{g.name}</h3>
            {g.tags.map((tag) => (
              <LabelRow key={tag.name} field="tag" name={tag.name} note={tag.guide} count={countText(counts, "tag", tag.name)}
                others={tags.filter((o) => o !== tag.name)} fixed={tag.name === OTHER_TAG} counts={counts}
                disabled={!ready} pending={pending} act={act} />
            ))}
          </div>
        )) : <p class="muted">--</p>}
        <AddLabel field="tag" groups={t?.tagGroups.map((g) => g.name) ?? []} disabled={!ready} busy={pending === "taxonomy:addTag:"}
          act={act} />
      </Card>
      <Card title="最近的修改">
        {page?.recent.length ? (
          <ul class="rows jobs">
            {page.recent.map((job) => <JobRow key={job.id} job={job} disabled={!ready} busy={pending === `taxonomy:undo:${job.id}`}
              undo={undo} />)}
          </ul>
        ) : <p class="muted">{page ? "還沒有改名、合併或刪除。" : "--"}</p>}
      </Card>
    </>
  );
}
