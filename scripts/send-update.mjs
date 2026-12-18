// 本機驗收用：把一則合成的 Telegram 更新送進 `node scripts/dev.ts --acceptance` 啟動的本機 Worker。
// 只連 127.0.0.1；使用 src/config.ts 的本機假擁有者與假 webhook secret，不需要也不讀取任何憑證。
// 用法：node scripts/send-update.mjs --port 8799 --update 1 [--message 1] --text "備註 https://example.com/a"
//       node scripts/send-update.mjs --port 8799 --update 2 --photo png [--album g1] [--unique 20261202] [--text "說明文字"]
//       node scripts/send-update.mjs --port 8799 --update 3 --document pdf|big
//       node scripts/send-update.mjs --port 8799 --update 4 --video mp4   # 有中文旁白的 16.6 秒影片
//   附件用 src/dev-fixtures.ts 的內建測試檔（png、pdf）；big 宣告 12 MiB，測「超過 5 MiB 不下載」。
//       node scripts/send-update.mjs --port 8799 --update 5 --callback undo:1   # 按下回覆下方的按鈕（自動整理的「復原」）
//       node scripts/send-update.mjs --port 8799 --snapshot   # 讀 /__dev/config 與 /__dev/inbox
import { parseArgs } from "node:util";
import { ACCEPTANCE_OWNER, ACCEPTANCE_WEBHOOK_SECRET } from "../src/config.ts";

const { values } = parseArgs({ options: {
  port: { type: "string", default: "8799" }, update: { type: "string" }, message: { type: "string" },
  text: { type: "string" }, snapshot: { type: "boolean", default: false },
  photo: { type: "string" }, document: { type: "string" }, video: { type: "string" }, album: { type: "string" },
  unique: { type: "string" }, callback: { type: "string" },
} });
const FIXTURES = {
  png: { file_id: "fixture:png", file_unique_id: "fixture-png", file_name: "fixture.png", mime_type: "image/png" },
  pdf: { file_id: "fixture:pdf", file_unique_id: "fixture-pdf", file_name: "fixture.pdf", mime_type: "application/pdf" },
  big: { file_id: "fixture:big", file_unique_id: "fixture-big", file_name: "big.mp4", mime_type: "video/mp4",
    file_size: 12 * 1024 * 1024 },
  mp4: { file_id: "fixture:mp4", file_unique_id: "fixture-mp4", file_name: "probe.mp4", mime_type: "video/mp4",
    duration: 17 },
};
const port = Number(values.port);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("--port 要是 1024～65535 的整數");
const base = `http://127.0.0.1:${port}`;

if (values.snapshot) {
  for (const path of ["/__dev/config", "/__dev/inbox"]) {
    const res = await fetch(base + path);
    console.log(path, res.status, JSON.stringify(await res.json(), null, 2));
  }
} else if (values.callback) {
  // 按鈕：擁有者在私人聊天按下 Bot 回覆下方的按鈕。
  const updateId = Number(values.update);
  if (!Number.isSafeInteger(updateId)) throw new Error("需要 --update");
  const owner = Number(ACCEPTANCE_OWNER);
  const update = { update_id: updateId, callback_query: { id: `cb-${updateId}`, data: values.callback, from: { id: owner },
    message: { message_id: 1, chat: { id: owner, type: "private" } } } };
  const res = await fetch(`${base}/telegram/webhook`, { method: "POST", body: JSON.stringify(update),
    headers: { "content-type": "application/json", "X-Telegram-Bot-Api-Secret-Token": ACCEPTANCE_WEBHOOK_SECRET } });
  console.log(res.status, await res.text());
} else {
  const updateId = Number(values.update);
  const messageId = Number(values.message ?? values.update);
  const attachment = values.photo ?? values.video ?? values.document;
  if (!Number.isSafeInteger(updateId) || !Number.isSafeInteger(messageId) ||
      (typeof values.text !== "string" && !attachment) || (attachment && !FIXTURES[attachment])) {
    throw new Error("需要 --update，以及 --text 或 --photo／--video／--document（png、pdf、big、mp4）；--message 預設等於 --update");
  }
  const owner = Number(ACCEPTANCE_OWNER);
  const message = { message_id: messageId, date: Math.floor(Date.now() / 1000),
    from: { id: owner }, chat: { id: owner, type: "private" } };
  if (!attachment) message.text = values.text;
  else {
    // --unique 換掉 file_unique_id：同一個測試檔當成不同的媒體分享（不會被認成重傳、併入舊卡片）。
    const fixture = values.unique ? { ...FIXTURES[attachment], file_unique_id: `${FIXTURES[attachment].file_unique_id}-${values.unique}` }
      : FIXTURES[attachment];
    // 照片是不同尺寸的陣列，Gleaner 取最大的一個。
    if (values.photo) message.photo = [{ ...fixture, width: 32, height: 32 }];
    else if (values.video) message.video = fixture;
    else message.document = fixture;
    if (values.text) message.caption = values.text;
    if (values.album) message.media_group_id = values.album;
  }
  const update = { update_id: updateId, message };
  const res = await fetch(`${base}/telegram/webhook`, { method: "POST", body: JSON.stringify(update),
    headers: { "content-type": "application/json", "X-Telegram-Bot-Api-Secret-Token": ACCEPTANCE_WEBHOOK_SECRET } });
  console.log(res.status, await res.text());
}
