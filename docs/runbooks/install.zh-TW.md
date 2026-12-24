# 安裝與第一次部署

[English](install.md) | **繁體中文**

> 這是中文翻譯；英文版是主要維護版本，兩版內容不同時以英文版為準。

把 Gleaner 部署到自己的 Cloudflare 帳號。部署完成後，在 Telegram 轉傳給自己的 Bot 的連結與檔案，
會存進自己的 Notion 收件匣。升級到新版本見 [發版與升級](release.zh-TW.md)。

部署與設定腳本在 Windows、macOS、Linux 都能執行，只需要 Node.js；下面的命令在 repo 資料夾裡用任何終端機執行
（PowerShell、Terminal、bash 或 zsh）。只能部署到 Cloudflare（本地部署見 issue #1）。

## 1. 準備帳號與工具

| 項目 | 用途 | 必要 |
|---|---|---|
| [Cloudflare](https://dash.cloudflare.com) 帳號 | 執行 Worker；Workers Free 方案即可 | 必要 |
| Telegram Bot（向 [@BotFather](https://t.me/BotFather) 建立） | 收分享；同一個 Bot token 不能同時給別的程式輪詢 | 必要 |
| 自己的 Telegram 使用者 ID | 只接受這個人傳的訊息 | 必要 |
| Notion 內部 integration（[My integrations](https://www.notion.so/profile/integrations)） | 寫入收件匣。權限只開「讀取內容」（**Read content**）、「更新內容」（**Update content**）與「插入內容」（**Insert content**）；使用者資訊選 **No user information**（不讀使用者資訊），留言權限不要開 | 必要 |
| YouTube Data API v3 key（Google Cloud Console） | 讀 YouTube 影片的標題、說明與章節；沒有時只讀得到標題與作者 | 選用 |
| Anthropic API key（[platform.claude.com](https://platform.claude.com)） | Claude 分類、自動整理與 `/audit`；花 API 額度。沒有時分類只用免費的 Workers AI | 開啟自動整理時必要 |
| Exa API key（[dashboard.exa.ai](https://dashboard.exa.ai)） | 網站擋掉讀取時改向 Exa 拿內容，也補讀 YouTube 字幕與 Threads 全文 | 選用 |
| Gemini API key（[aistudio.google.com](https://aistudio.google.com)） | 沒有字幕的公開 YouTube 影片請 Gemini 看影片，寫出帶時間點的重點。免費層就夠用；免費層的輸入與輸出可能被 Google 用來改進產品，只送影片網址與固定提示詞 | 選用 |
| Node.js 24、Git | 部署工具 | 必要 |

## 2. 取得程式

建議的資料夾結構：憑證放在 repo 外，不會被提交。

```
Gleaner/
  repo/      ← git clone 到這裡
  secrets/   ← 憑證檔 gleaner.env 與 Wrangler 登入資料
```

```sh
git clone https://github.com/Command1264/Gleaner.git repo
cd repo
git checkout v1.0.0
npm ci
```

`v1.0.0` 換成 [Releases](https://github.com/Command1264/Gleaner/releases) 上最新的版本。

## 3. 建立 Notion 資料庫

可以跳過這一步，讓設定精靈建立資料庫（見下面的「捷徑：設定精靈」）。要自己建立的話：

1. 建立收件匣資料庫，至少要有下表的欄位（名稱與型別要完全相同）。
2. 讓 integration 能存取資料庫：在 integration 設定的「**Content access**」分頁按「Edit access」，勾選資料庫或它所在的頁面。
   也可以在資料庫右上角的「⋯」→「Connections」加入。權限只往下繼承：資料庫要在勾選的頁面**底下**，放在別處的資料庫
   integration 讀不到（2026-12-07 按鈕實測）。只勾 Gleaner 用到的頁面，不要開放整個工作區。
3. 在資料庫的設定裡複製收件匣的 data source ID（Notion 介面的位置可能改版，找不到時查 Notion 說明的「data source」），
   之後填進設定檔的 `notionDataSource`。

| 欄位 | 型別 | 何時需要 |
|---|---|---|
| `Name` | Title | 一定要 |
| `Key`、`OriginalURL` | Text | 一定要 |
| `URL` | URL | 一定要 |
| `ReceivedAt` | Date | 一定要 |
| `Status` | Select，選項「待整理」「待人工補充」「不自動整理」 | 一定要 |
| `分類`、`建議` | Select | 開啟自動分類 |
| `摘要`、`閱讀範圍`、`分類模型` | Text | 開啟自動分類 |
| `標籤` | Multi-select | 開啟自動分類 |
| `信心` | Number | 開啟自動分類 |
| `分類時間` | Date | 開啟自動分類 |
| `實際網址` | URL | 開啟自動分類 |
| `人工補充（工具／Skill）` | Text | 選用：自己補充內容給模型讀 |

缺少分類欄位時，分類會停下來（`/status` 會說明缺哪些），收件照常。分類與標籤的選項見 [分類樹](../TAXONOMY.md)。

開啟自動整理或 Obsidian 同步時，另外建立卡片資料庫，同樣連到 integration，data source ID 填進 `cardsDataSource`：

| 欄位 | 型別 |
|---|---|
| `Name` | Title |
| `分類`、`建議`、`連結狀態` | Select |
| `標籤` | Multi-select |
| `來源網址`、`來源Key`、`Obsidian路徑` | Text |
| `建立日期`、`更新日期` | Date |
| `可能同主題` | Relation（連到卡片資料庫自己），選用 |
| `分類信心` | Number，選用 |

## 捷徑：設定精靈

可以用設定精靈代替手動做第 3、4、5、6、8 步：

```sh
npm run setup
```

精靈先問語言（English 或繁體中文），再一項一項問，並當場用唯讀的呼叫檢查：Telegram Bot token（`getMe`）、
Notion 資料庫與欄位、Anthropic API key（列出模型，不花費）、YouTube API key（查一部影片，用免費額度）。Exa 沒有免費的檢查方式：
精靈會先問，妳同意才讀一頁內容（約花 US$0.001 的 Exa 額度）。key 被拒絕時可以重新輸入，或按 Enter 略過。最後寫入憑證檔與 `gleaner.config.json`。
重跑時直接按 Enter 保留原本的值。憑證的值不會顯示在畫面上。

問到 Notion 資料庫時，輸入 `new` 讓精靈建立。事先在 https://www.notion.so/profile/integrations 打開 integration 的
「插入內容」（**Insert content**）與「更新內容」（**Update content**）權限。精靈會先問資料庫名稱（按 Enter 用預設名稱；
Notion 允許同名，Worker 用 ID 找資料庫）。接著選建在哪裡：工作區最上層，或某個頁面底下（先在 integration 的「**Content access**」分頁勾選那個頁面，
或在頁面「⋯」→「Connections」加入 integration，再貼頁面網址）。精靈會列出要建立的欄位與選項，妳同意後才建立。

Notion 不讓內部 integration 建在最上層，所以選最上層時精靈會請妳貼一個短期的**個人存取權杖**（PAT）：在
https://www.notion.so/profile/integrations 打開「個人存取權杖」，建立一個失效日期 **7 天**、功能只勾 **Notion API**（取消 **Workers**）的權杖。
PAT 的權限等於妳本人，所以精靈只在建立資料庫時使用，不會存檔，也不會交給 Worker。資料庫會出現在側邊欄「**私人**」區塊的最上層；
接著在 integration 的「**內容存取權限**」（Content access）分頁勾選它（私人 → 頂層頁面），資料庫都建好後撤銷 PAT（2026-12-14 實測）。已經有資料庫但缺少欄位時，輸入 `a` 讓精靈補上。精靈不會修改或刪除既有的
欄位與選項；型別不對的欄位要自己改。

最後會問要不要現在部署並設定 webhook。回答要的話，它執行和第 6、8 步相同的指令。設定 webhook 後，
還在輪詢這個 Bot 的舊程式會收不到訊息，請先停止它。Obsidian 同步（第 7 步）仍要自己建立 R2 bucket，
加密密碼可以執行 `node scripts/vault-key.ts`，或在管理畫面輸入。

## 另一種方式：Deploy to Cloudflare 按鈕

這個按鈕不需要 Node.js、Git 或終端機就能部署 Gleaner。憑證只輸入在 Cloudflare 自己的頁面，存成 Worker 的 secret，
不會存在妳的電腦上。

按鈕有三個版本（README 的「安裝與升級」有表格）。三個版本的程式相同，只差按鈕頁會問哪些欄位與綁定：

- 基本版：收件與自動分類。`https://deploy.workers.cloudflare.com/?url=https://github.com/Command1264/Gleaner/tree/deploy/basic`
- 完整版：再加自動整理成卡片，多問卡片資料庫與選用的 key。`https://deploy.workers.cloudflare.com/?url=https://github.com/Command1264/Gleaner/tree/deploy/full`
- Obsidian 版：完整版再加同步到 Obsidian，綁定 R2、多問 vault 資料夾與自動稽核。Cloudflare 帳戶要先開通 R2（開通時可能要填付款方式）。
  `https://deploy.workers.cloudflare.com/?url=https://github.com/Command1264/Gleaner/tree/deploy/obsidian`

複本記得自己是哪個版本，之後可以在「更新 Gleaner」換版本（見[升級](release.zh-TW.md#升級使用者)）。

流程：

1. 選擇 Cloudflare 帳戶並連結 GitHub。Cloudflare 會在妳的 GitHub 建立一份 Gleaner 的複本（可以設成私人），
   用 Workers Builds 建置並部署。之後每次推送到這份複本都會重新部署。
2. 填寫欄位，每個欄位都有一句說明，細節見下面的「按鈕頁的欄位」。需要第 1 步表格裡標「必要」的項目，以及第 3 步建立的
   Notion 收件匣（貼資料庫網址即可）。設定值（`GLEANER_*`）不確定就保留預設值。
3. 按 **部署**。
4. 建置完成後打開 Worker 的網址（例如 `https://gleaner.<妳的子網域>.workers.dev`）。首頁會顯示哪些設定已經填了
   （不顯示值）；Bot 還沒有 webhook 時，首頁會把它設成這個 Worker。接著在 Telegram 傳 `/status` 給 Bot。
   如果首頁說 webhook 指向其他網址，它不會更改：先移除舊的 webhook，再重新整理首頁。

用按鈕部署時不需要 `TELEGRAM_WEBHOOK_SECRET`：Worker 會由 Bot token 推導一個。

目前的限制：

- 基本版與完整版不開 Obsidian 同步（不綁 R2，所以不需要開通 R2）。
- 複本不會自己跟上新版本：有新版本時 Bot 會提醒，到複本的 **Actions** 分頁執行「更新 Gleaner」。複本不含 `.github` 資料夾，第一次升級前要先加入這個 workflow（見[升級](release.zh-TW.md#升級使用者)）。

基本版不問選用的 key（Anthropic、YouTube、Exa、Gemini）；完整版會問，用不到就填 `-`。之後要加或換 key 的話，在 Cloudflare 後台打開這個 Worker，到
**設定** → **變數和秘密** → **新增**，類型選 **秘密**，名稱填 `ANTHROPIC_API_KEY`、`YOUTUBE_API_KEY`、`EXA_API_KEY` 或 `GEMINI_API_KEY`。
在 Telegram 傳 `/status` 可以看到還缺哪些 key。

Obsidian 版部署完成後，還要做這幾步，卡片才會匯出到 Obsidian：

1. 照[第 9 步](#9-加上管理畫面選用)加上管理畫面，在「設定」分頁的「Obsidian 加密密碼」輸入兩次密碼（之後 Remotely Save 也用同一個密碼）。
   按鈕頁不問密碼：Worker 由密碼算出金鑰，只存金鑰。
2. 在 Cloudflare 後台的 R2 建立 R2 API token 給 Remotely Save 使用。
3. 照[第 7 步](#7-開啟-obsidian-同步選用)的第 4 點設定電腦與手機的 Remotely Save，Remote Base Directory 填 `GLEANER_VAULT_BASE`。

### 按鈕頁的欄位

按鈕頁的每個欄位都有一句說明，按「詳細步驟」會連到這裡。欄位不能留空：用不到的設定填 `-`，Gleaner 會當成沒設定。

#### TELEGRAM_BOT_TOKEN

在 Telegram 打開 [@BotFather](https://t.me/BotFather)，傳 `/newbot`，照指示取名，最後收到的那串 token 就是。
同一個 Bot 不能同時給其他程式輪詢（例如舊的 Bot 程式），否則 Gleaner 收不到訊息。

#### TELEGRAM_ALLOWED_USER_ID

妳自己的 Telegram 使用者 ID，是一串數字，不是 `@` 開頭的帳號名稱。Bot 只處理這個帳號傳來的訊息。
可以在 Telegram 傳任意訊息給 [@userinfobot](https://t.me/userinfobot) 這類查詢 ID 的 Bot，它回覆的 `Id` 就是。

#### NOTION_TOKEN

1. 打開 [My integrations](https://www.notion.so/profile/integrations)，建立一個內部 integration。
2. 權限只開「讀取內容」（**Read content**）、「更新內容」（**Update content**）與「插入內容」（**Insert content**）；
   使用者資訊選 **No user information**，留言權限不要開。
3. 複製 **Internal Integration Secret**，填進這個欄位。
4. 到 integration 的「**Content access**」分頁按「Edit access」，勾選收件匣，或收件匣所在的頁面。權限只往下繼承。

#### NOTION_INBOX_DATA_SOURCE_ID

<a id="notion_data_source_id"></a>
1.4.0 以前叫 `NOTION_DATA_SOURCE_ID`；已經部署的不用改名，舊名稱照樣能用。

用瀏覽器打開第 3 步建立的收件匣資料庫，從網址列複製整個網址貼上。網址後面的 `?v=…` 留著也沒關係。
也可以填 data source ID（資料庫設定的 **Manage data sources** → **Copy data source ID**）。
填錯時，在 Telegram 傳 `/status` 會看到「找不到收件匣」。

#### NOTION_CARDS_DATA_SOURCE_ID

<a id="gleaner_cards_data_source_id"></a>
只有完整版與 Obsidian 版的按鈕會問，排在收件匣下面。用瀏覽器打開卡片資料庫（第 3 步的第二張表），從網址列複製整個網址貼上；
也可以填 data source ID。integration 也要能存取這個資料庫。這一欄一定要填，自動整理才會執行。
1.4.0 開發中的版本叫 `GLEANER_CARDS_DATA_SOURCE_ID`，舊名稱照樣能用。

#### GLEANER_CLASSIFY

`1` 開啟自動分類：收到的連結會自動填「分類」「建議」「摘要」與「標籤」。收件匣要先有第 3 步表格裡「開啟自動分類」的欄位，
缺欄位時 `/status` 會列出來。沒有 Anthropic API key 也能用，會改用免費的 Workers AI。

#### GLEANER_AUTO_ORGANIZE

`1` 開啟自動整理：分類好的頁面由 Claude 寫成卡片資料庫裡的卡片，再刪除收件匣頁面。
需要 Anthropic API key、`GLEANER_CLASSIFY` 是 `1`，以及卡片資料庫。完整版預設 `1`；基本版沒有這個欄位。

#### GLEANER_AUTO_AUDIT

`1` 開啟自動稽核：定期檢查所有卡片的標籤與分類並直接套用 Claude 的建議，有卡片被改時靜音通知，附「全部復原」。
需要 Anthropic API key 與 Obsidian 同步，會花 API 費用。只有 Obsidian 版的按鈕會問，預設 `0`（關閉）。

#### GLEANER_AUTO_AUDIT_DAYS

自動稽核每幾天跑一次，`1` 到 `90`，預設 `7`。

#### GLEANER_CLASSIFY_MODELS

分類模型的嘗試順序，用逗號分隔的「供應者:模型」，前一個失敗就換下一個。`anthropic:` 開頭的要 Anthropic API key，
沒有 key 時自動略過，只用 `workers-ai:` 開頭的免費模型。保持預設即可。

#### GLEANER_MONTHLY_BUDGET_USD

每月 Claude 花費上限（美元，分類與自動整理合計）。到上限後分類只用免費模型，自動整理暫停，下個月自動恢復。

#### GLEANER_BUDGET_RESET_DAY

每月哪一天重新計算 Claude 預算（`1` 到 `28`，UTC 00:00）。設成 API 額度入帳的日子，預算週期就和實際能用的額度一致。

#### GLEANER_TIMEZONE

Bot 顯示時間（例如額度重置時間、媒體頁面的名稱）用的時區，填 IANA 名稱，例如 `Asia/Taipei`、`Asia/Tokyo`。

#### GLEANER_LANES

同時分類與整理幾則分享，`0` 到 `3`。`0` 是一則一則處理。保持預設即可。

#### GLEANER_AUTO_WEBHOOK

`1`：打開 Worker 首頁時，如果 Bot 還沒有 webhook，就自動設成這個 Worker。保持 `1`，部署完打開首頁就能用。

#### GLEANER_UPDATE_CHECK

`1`：每天查一次 GitHub 上有沒有新的正式版本，有就在 Telegram 提醒妳更新。`0` 關掉提醒。

以下欄位只有完整版的按鈕會問。

#### ANTHROPIC_API_KEY

在 [platform.claude.com](https://platform.claude.com) 的 **API Keys** 頁面建立。用來以 Claude 分類、自動整理成卡片與 `/audit`，會花 API 費用，
每月上限見 `GLEANER_MONTHLY_BUDGET_USD`。填 `-` 時分類改用免費的 Workers AI，自動整理不會執行。

#### YOUTUBE_API_KEY

在 Google Cloud Console 啟用 YouTube Data API v3 後建立 API key。用來讀影片的說明與章節。填 `-` 時只讀得到標題與作者。

#### EXA_API_KEY

在 [dashboard.exa.ai](https://dashboard.exa.ai) 建立。網站擋掉讀取時改向 Exa 拿內容，也補讀 YouTube 字幕與 Threads 全文，會花 Exa 額度。
填 `-` 時讀不到的網站標「待人工補充」。

#### GEMINI_API_KEY

在 [aistudio.google.com](https://aistudio.google.com) 建立。沒有字幕的公開 YouTube 影片請 Gemini 看影片，寫出帶時間點的重點。
免費層就夠用；免費層的輸入與輸出可能被 Google 用來改進產品，Gleaner 只送影片網址與固定提示詞。填 `-` 就不用。

以下欄位只有 Obsidian 版的按鈕會問。

#### GLEANER_VAULT_BASE

R2 上放 Obsidian 卡片的資料夾名稱，也是電腦與手機的 Remotely Save 要填的 Remote Base Directory。保持預設 `Gleaner` 即可。

#### VAULT_BUCKET

放 Obsidian 卡片的 R2 bucket，部署時建立。請保持預設 `gleaner-vault`，先不要改名：改了名稱之後重新部署會不會綁回同一個 bucket，
還沒有實測（升級時會保留複本 `wrangler.jsonc` 裡的名稱）。Cloudflare 帳戶要先開通 R2。

## 4. 填寫憑證檔

1. 把 [.env.example](../../.env.example) 複製成 `Gleaner/secrets/gleaner.env`，填入各項的值。
   `NOTION_INBOX_DATA_SOURCE_ID` 不用填（部署時用設定檔的值，卡片資料庫也是）。選用的 key 不在檔案裡，要用哪一個就自己加一行：`ANTHROPIC_API_KEY=`、`YOUTUBE_API_KEY=`、`EXA_API_KEY=`、`GEMINI_API_KEY=`（見第 1 步），以及[其他 AI 服務](#改用其他-ai-服務選用)的 `OPENAI_API_KEY=`。
2. 產生 webhook secret（自己產生的隨機字串，直接寫進憑證檔，畫面上不顯示）：

   ```sh
   node scripts/new-webhook-secret.ts
   ```

憑證檔不要提交、不要貼進聊天或 Issue。

**更換 key**（例如換新的 `ANTHROPIC_API_KEY`）：在憑證檔把那一行改成新的值，存檔後重新部署（第 6 步的 `npm run deploy`，
平常加的參數照舊）。每次部署都會把憑證檔的值寫進 Worker，所以只改 Cloudflare 後台的話，下次部署會被憑證檔的舊值蓋回去。
部署後在 Telegram 傳一個連結給 Bot，分類與回覆正常就代表新的 key 可用，再到原服務（例如 Anthropic Console）停用舊的 key。
用 Deploy to Cloudflare 按鈕部署的人沒有憑證檔：在 Cloudflare 後台這個 Worker 的 **設定** → **變數和秘密** 編輯那個秘密。

## 5. 填寫設定檔

把 [gleaner.config.example.json](../../gleaner.config.example.json) 複製成 repo 根目錄的 `gleaner.config.json`
（不會提交進 git），改成自己的值：

| 項目 | 說明 | 預設 |
|---|---|---|
| `notionDataSource` | 收件匣的 data source ID | 必填 |
| `classify` | 自動分類（先用 Claude，失敗時改用 Workers AI 的免費額度） | `false` |
| `autoOrganize` | 分類後自動整理成卡片並刪除收件匣頁面；要 `classify` 與 `cardsDataSource`，花 Claude API 額度 | `false` |
| `autoAudit` | 自動稽核：定期檢查所有卡片的標籤與分類，直接套用 Claude 的建議；有卡片被改時靜音通知，附「全部復原」。要 `obsidianSync`（卡片向量在匯出時計算），花 Claude API 額度 | `false` |
| `autoAuditDays` | 自動稽核每幾天一次（1～90，最短每天一次） | `7` |
| `cardsDataSource` | 卡片資料庫的 data source ID | 空白 |
| `obsidianSync` | 把卡片加密匯出到 Cloudflare R2，再由 Obsidian 的 Remotely Save 同步；要 `cardsDataSource` 與 `vaultBase` | `false` |
| `vaultBase` | R2 上的 vault 資料夾（Remotely Save 的 Remote Base Directory） | `Gleaner` |
| `r2Bucket` | R2 bucket 名稱（要先建立） | `gleaner-vault` |
| `budgetResetDay` | 每月 Claude 預算的換月日（1～28，UTC 00:00）；設成 API 額度的入帳日 | `1` |
| `monthlyBudgetUsd` | 每月花費上限（美元），Claude 與 OpenAI 相容服務合計；到上限後分類只用免費模型、自動整理暫停 | `100` |
| `openaiBaseUrl` | OpenAI 相容服務的位址，例如 `https://api.example.com/v1`；見[改用其他 AI 服務](#改用其他-ai-服務選用) | 空白 |
| `openaiPrices` | 那個服務每個模型的價格，每百萬 token 幾美元：`{"model-a": [輸入, 輸出, 快取命中]}`，第三個數字可以省略 | `{}` |
| `timezone` | 顯示時間用的時區（IANA 名稱） | `Asia/Taipei` |
| `lanes` | 同時處理幾則分享（0～3） | `3` |
| `updateCheck` | 每天查一次 GitHub 上有沒有更新的正式版本，有就在 Telegram 提醒 | `true` |
| `workerUrl` | Worker 網址；部署後立刻發部署通知。空白時由排程 15 分鐘內補送 | 空白 |
| `secretsFile` | 憑證檔路徑；相對路徑以設定檔所在資料夾為準 | `../secrets/gleaner.env` |

`obsidianSync` 是 `false` 時不綁定 R2，不必建立 bucket；但「Cloudflare 額度用完時先把分享加密暫存在 R2」的保護也一起關閉。

`secretsFile` 只有部署腳本（`npm run deploy`）會讀；其他腳本（`new-webhook-secret.ts`、`telegram-webhook.ts`、`vault-key.ts`、`npm run dev`）
預設使用 repo 上一層的 `secrets/gleaner.env`，所以建議照第 2 步的資料夾結構，不要改 `secretsFile`。

### 改用其他 AI 服務（選用）

凡是照 OpenAI Chat Completions API 規格的服務，都能拿來取代 Claude 或 Workers AI。分類、整理、稽核、看圖、聯想詞可以各選各的模型；
沒有設定時一切照舊。

1. 在憑證檔加一行 `OPENAI_API_KEY=`，填那個服務的 key。
2. 設定檔的 `openaiBaseUrl` 填服務文件寫的位址，不含 `/chat/completions`；只收 `https`。
3. 把要用的模型寫進 `openaiPrices`，例如 `{"model-a": [0.5, 1.5, 0.05], "free-model": [0, 0]}`。沒填價格的模型不能選，
   因為每月上限算不到它的花費；免費的模型填 `0`。
4. 重新部署（第 6 步）。再到 Telegram 打開管理畫面的設定分頁，把要改的用途選成 `openai:<模型>`，按「測試」，可以用再按「儲存」。

換之前要知道：

- **分享的內容會送到那個服務**：文字、連結與備註；看圖也選它時，圖片與影片畫面也會送過去。請先看它的隱私條款。
- Gleaner 的提示詞是照 Claude 與 Gemma 4 調的，其他模型的品質不保證。
- 服務不支援固定輸出格式（JSON Schema）時，自動改用 JSON 模式，由 Gleaner 自己檢查；格式不對當成失敗，不寫進 Notion。
- 花費和 Claude 合計，一起受 `monthlyBudgetUsd` 限制。金額是照價格表估的，實際以那個服務的帳單為準。
- 服務失敗時，分類改用清單裡的下一個模型，看圖與聯想詞改用 Gemma 4；整理與稽核不換模型：整理稍後再試，稽核那一批只列候選。
- 用 Deploy to Cloudflare 按鈕部署的頁面不會問這些設定，請改用 `npm run deploy`。
- 自己電腦上的模型（例如 Ollama）目前不支援。

### 讀 Cloudflare 官方用量（選用）

Gleaner 會自己估算用了多少免費額度，到 95% 就暫停背景工作。加上這個設定後，也會看 Cloudflare 官方的數字（包含同帳號的其他 Worker），
任一邊到 95% 就暫停，並且每天核對兩邊的數字，差太多時在 Telegram 通知妳。不設定也能正常使用。

1. 在 Cloudflare 的 **My Profile** → **API Tokens** 建立自訂權杖，權限只選 **Account**、**Account Analytics**、**Read**，帳號只選部署 Gleaner 的那一個。
2. 在憑證檔加兩行：`GLEANER_USAGE_TOKEN=`（剛建立的權杖）與 `GLEANER_USAGE_ACCOUNT_ID=`（帳號 ID，32 個字元，在後台網址 `dash.cloudflare.com/` 後面）。
3. 檢查權杖能不能用：

   ```sh
   node scripts/check-usage-token.ts
   ```

4. 部署（第 6 步）。管理畫面「設定」分頁的「Cloudflare 官方用量」會顯示「已設定」。

官方數字會晚十幾分鐘，所以最慢約 30 分鐘才會暫停。用 Deploy to Cloudflare 按鈕部署的話，在 Worker 的 **設定** → **變數和秘密** 加同名的兩個秘密。

## 6. 登入 Cloudflare 並部署

```sh
node scripts/deploy.ts --login
node scripts/deploy.ts --dry-run
npm run deploy
```

要加參數時直接執行 `node scripts/deploy.ts`：PowerShell 會吃掉 `npm run deploy -- …` 裡的 `--`，參數傳不到部署腳本。
`--login` 會開瀏覽器登入 Cloudflare；沒有瀏覽器的電腦加 `--browser=false`，自己打開印出的網址。`--dry-run` 只檢查設定與打包，不上傳。第一次部署時若帳號還沒有 `workers.dev` 子網域，Wrangler 會提示到
Cloudflare Dashboard 的 Workers & Pages 設定。部署完成後把顯示的網址填進設定檔的 `workerUrl`。

## 7. 開啟 Obsidian 同步（選用）

1. 在 Cloudflare Dashboard 的 R2 建立 bucket（名稱同 `r2Bucket`），並建立 R2 API token 給 Remotely Save 使用。
2. 設定匯出的加密金鑰（密碼要和 Remotely Save 的加密密碼相同，畫面上不顯示）：

   ```sh
   node scripts/vault-key.ts
   ```

   也可以先跳過這一步：做完第 3 步與[第 9 步](#9-加上管理畫面選用)後，在管理畫面「設定」分頁的「Obsidian 加密密碼」輸入兩次密碼，
   由 Worker 算出金鑰，只存金鑰、不存密碼。R2 上已經有檔案時，密碼對不上就不會設定。
   推導約需 60 ms CPU，超過 Workers 免費方案的 10 ms 上限，偶爾可能被 Cloudflare 中止；一直失敗就改用上面的腳本。
   R2 的 vault 資料夾是空的時（還沒匯出過，或清空之後）可以在同一個地方重新設定。部署設定的金鑰（腳本設定的）優先使用。用管理畫面設定時，Cloudflare 資料庫額度用完那段期間，分享不能先暫存在 R2，
   會改由 Telegram 稍後重送。

3. 設定檔改成 `"obsidianSync": true`，重新部署。
4. 在電腦與手機的 Obsidian 安裝 Remotely Save，選 S3 相容儲存、填 R2 的端點與 token，Remote Base Directory 填 `vaultBase`，
   開啟加密並填同一個密碼。細節見 [ADR 0003](../adr/0003-obsidian-sync-via-remotely-save-r2.md) 與 [ADR 0004](../adr/0004-worker-exports-cards-to-r2.md)。

## 8. 設定 Telegram webhook

```sh
node scripts/telegram-webhook.ts --set --url https://gleaner.<子網域>.workers.dev/telegram/webhook
```

設定後在 Telegram 傳 `/help` 給 Bot，會列出所有指令；傳 `/status` 確認 Notion 與分類的狀態。
轉傳一個連結，Bot 回覆「已存入」，Notion 收件匣就會多一頁。

## 9. 加上管理畫面（選用）

管理畫面是 Telegram 裡的一個頁面（Mini App），可以看狀態、用量圖表、目前設定、讀不到的網站與白名單，以及 `/audit` 的稽核紀錄。
在「設定」分頁可以輸入 Obsidian 加密密碼。只有妳看得到資料：Worker 會檢查 Telegram 的簽章與妳的使用者 ID。

1. 在 Telegram 打開 @BotFather，傳 `/mybots`，選妳的 Bot，再選 **Bot Settings** → **Menu Button**。
2. 傳網址 `https://gleaner.<子網域>.workers.dev/app`，再傳按鈕名稱，例如 `管理`。
3. 打開和 Bot 的聊天，按左下角的按鈕，就會打開管理畫面。
4. 要確認按鈕打開的是哪一個 Worker，看「設定」分頁的「版本」：「Worker 網址」是 Worker 的網址，「Worker 版本」是版本與建立時間。
   `/status` 也有同樣的一行。

這個按鈕會取代原本列出指令的選單。要看指令，在輸入框打 `/`。

## 10. 連接 Claude Code（選用）

Gleaner 有自己的遠端 MCP：`https://gleaner.<子網域>.workers.dev/mcp`。連上之後，妳電腦上的 Claude Code 可以用一句話找卡片、
讀卡片內容、查看 Gleaner 的狀態（和 `/find`、`/status` 相同，不經過 Notion），讀分類樹（分類、標籤、各用了幾張卡片）、
列出某個分類或標籤的卡片，也可以提出修改。提出的修改要妳在 Telegram 或管理畫面的
「分類」分頁按「同意」才會套用。第一次部署時會建立一個 Workers KV（`OAUTH_KV`），存登入用的資料。

**建議：新增成自訂連接器（不用開終端機）。** 2026-12-13 用 Claude 桌面 App 實測過。

1. 在 Claude App（桌面版或 claude.ai）打開 **Settings**（設定）→ **Connectors**（連接器），選 **Add custom connector**（新增自訂連接器）。
2. 名稱填 `Gleaner`，網址填 `https://gleaner.<子網域>.workers.dev/mcp`，按 **Add**（新增）。
3. 在連接器清單找到 Gleaner，按 **Connect**（連線）。瀏覽器會打開一個頁面，顯示 4 位數的代碼。
4. Bot 會在 Telegram 傳一則訊息，附上同樣的代碼。代碼一樣就按「允許」，瀏覽器頁面會完成登入並回到 Claude。

妳電腦上的 Claude Code 用同一個 claude.ai 帳號登入時，也能直接用這個連接器。
限制：Free 方案只能加 1 個自訂連接器；Team 或 Enterprise 方案只有 Owner 能加。
有開這個連接器的每一段對話都能呼叫 Gleaner 的工具；提出的修改仍然要妳同意才會套用。

**進階：只加到 Claude Code（要開終端機）。** 登入資料存在妳的電腦上，只有 Claude Code 會用。

1. 在終端機執行：

   ```sh
   claude mcp add --transport http --scope user gleaner https://gleaner.<子網域>.workers.dev/mcp
   ```

2. 在 Claude Code 執行 `/mcp`，選 **gleaner**，再選 **Authenticate**。瀏覽器會打開一個頁面，顯示 4 位數的代碼。
3. Bot 會在 Telegram 傳一則訊息，附上同樣的代碼。代碼一樣就按「允許」，瀏覽器頁面會自動完成登入。

存取權會自動更新；連續 30 天沒有使用就要重新登入。登入約 2 分鐘後 Gleaner 會檢查登入有沒有存好，沒存好時 Bot 會請妳重新登入。要中斷某個程式的連線：打開管理畫面的「設定」分頁，
在「已連線的 Agent」按它旁邊的「撤銷」。從多台電腦連線時，每一列的程式名稱都一樣：按那一列的「改名」，
輸入例如「桌機」的名稱，再按「儲存」。最新的登入排在最上面，登入時間顯示到分鐘。

## 更換 Telegram Bot

Bot 的帳號名稱（`@xxx_bot`）建立後不能改（2026-12-14 查證）。只想改聊天列表裡看到的樣子：在 @BotFather 傳 `/mybots`，
選妳的 Bot，按 **Edit Bot**，就能隨時改名稱、簡介、說明與頭像，不會動到 token 與 webhook。

要把 Gleaner 換到新的 Bot（例如想要好一點的帳號名稱）：

1. 在 @BotFather 傳 `/newbot`，複製新的 token。
2. 先讓舊 Bot 不再傳給 Worker，趁憑證檔裡還是舊 token 時做：用 `npm run deploy` 部署的，執行
   `node scripts/telegram-webhook.ts --remove`。用 Deploy to Cloudflare 按鈕部署的不用做這一步：webhook 驗證字串由 token 推導，
   換了 token 之後 Worker 會拒收舊 Bot 的訊息。
3. 換上新 token：
   - 用 `npm run deploy` 部署的：執行 `npm run setup`，貼上新 token，其他項目按 Enter 沿用，最後讓它部署並設定 webhook。
   - 用按鈕部署的：在 Cloudflare 後台打開這個 Worker，到 **設定** → **變數和秘密** 編輯 `TELEGRAM_BOT_TOKEN`，
     再打開 Worker 首頁，首頁會把新 Bot 的 webhook 設好。
4. 傳 `/status` 給新的 Bot。`TELEGRAM_ALLOWED_USER_ID`、Notion 與其他設定都不用改。
5. 有用管理畫面的話，在新 Bot 重新設定選單按鈕（第 9 步）。

換完之後，舊 Bot 訊息裡的按鈕（例如「復原」）不能再用。想把舊的帳號名稱留給之後用，用 `/deletebot` 刪掉舊 Bot。
