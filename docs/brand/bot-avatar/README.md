# Telegram Bot 頭像

Gleaner（拾穗者）Bot 的頭像：一根寫實的麥穗，莖從左下往右上，麥穗末端稍微往下彎，底色是藍天 `#2F6690`。
2026-12-02 使用者選定。

| 檔案 | 用途 |
|---|---|
| `gleaner-avatar.png` | 上傳用，512×512 |
| `gleaner-avatar.svg` | 原始向量檔，要改顏色或尺寸時從這裡改 |
| `drafts/` | 設計過程的草稿，只做紀錄，程式不使用 |

## 換頭像

頭像由使用者在 Telegram 透過 @BotFather 設定（Agent 不操作正式 Bot）：

1. 打開與 @BotFather 的對話，傳 `/setuserpic`。
2. 選 Gleaner 的 Bot。
3. 用「照片」的方式傳 `gleaner-avatar.png`，不要用「檔案」傳。

Telegram 會把頭像裁成圓形，四個角落不要放重要內容。

## 設計過程

依序是：

1. A、B、C 三個方向：一根麥穗、麥穗＋卡片、麥穗＋收件匣（`drafts/gleaner-avatar-drafts.html`、`preview.png`）。選了 A。
2. A2：改成寫實的麥穗，麥粒左右交錯、有長芒（`gleaner-avatar-A2.*`、`preview-A2.png`）。
3. A3：斜向、整個麥穗往下垂（`gleaner-avatar-A3.*`、`preview-A3.png`）。使用者覺得下垂太多。
4. A4：照使用者給的參考圖，麥穗沿著莖斜向右上，末端只稍微下彎（`gleaner-avatar-A4.*`、`preview-A4.png`）。
5. A4 換 7 種底色比較（`gleaner-avatar-A4-bg0.svg`～`bg6.svg`、`gleaner-avatar-bg.html`、`preview-bg.png`），選了 5 藍天。

`drafts/*.py` 是產生 A2～A4 SVG 的 Python 腳本（`droop.py` 會讀同一個資料夾裡的 `gleaner-avatar-A2.svg`）。
`gleaner-avatar.png` 是用 Edge 無頭模式把 `gleaner-avatar.svg` 截成 512×512 輸出的。
