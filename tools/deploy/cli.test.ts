// tools/deploy/cli.ts 的測試：跨平台部署與工具腳本（#2）共用的純邏輯。
// 執行：npm run test:tools
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  checkDeploySecrets, configSets, deployedVersionId, formatLocalTime, hiddenInputStep, isInside, noticeText, parseDeployArgs,
  parseDevArgs, parseWebhookArgs, readEnvValues, replaceEnvLine, scanEnvFile, workersBuildArgs,
} from "./cli.ts";

const UUID = "11111111-2222-3333-4444-555555555555";

test("在 Cloudflare Workers Builds 裡（部署按鈕，#54）直接執行 wrangler deploy；本機照常走部署腳本", () => {
  assert.deepEqual(workersBuildArgs({ WORKERS_CI: "1" }, []), ["deploy"]);
  assert.deepEqual(workersBuildArgs({ WORKERS_CI: "1" }, ["--dry-run"]), ["deploy", "--dry-run"]);
  assert.equal(workersBuildArgs({}, []), null);
  assert.equal(workersBuildArgs({ WORKERS_CI: "0", CI: "true" }, []), null);
});

test("部署參數：開關、數值與 -- 之後原樣交給 wrangler", () => {
  const a = parseDeployArgs(["--dry-run", "--budget-reset-day", "20", "--lanes=0", "--classify", "--", "--x", "y"]);
  assert.equal(a.dryRun, true);
  assert.equal(a.budgetResetDay, 20);
  assert.equal(a.lanes, 0);
  assert.equal(a.classify, true);
  assert.deepEqual(a.passthrough, ["--x", "y"]);
});

test("部署參數：範圍外或不是整數就拒絕，訊息說明範圍", () => {
  assert.throws(() => parseDeployArgs(["--lanes", "5"]), /--lanes 要是 0～3 的整數/u);
  assert.throws(() => parseDeployArgs(["--budget-reset-day", "29"]), /--budget-reset-day 要是 1～28 的整數/u);
  assert.throws(() => parseDeployArgs(["--budget-reset-day", "1.5"]), /1～28/u);
  assert.throws(() => parseDeployArgs(["--lanes"]), /--lanes 後面要有值/u);
  assert.throws(() => parseDeployArgs(["--bogus"]), /不認得的參數：--bogus/u);
});

test("回退：一定要完整版本 ID，不接受 --notion-data-source；--message 交給 wrangler", () => {
  assert.throws(() => parseDeployArgs(["--rollback"]), /--rollback 需要 --version <完整版本 ID>/u);
  assert.throws(() => parseDeployArgs(["--rollback", "--version", "bad"]), /完整版本 ID/u);
  assert.throws(() => parseDeployArgs(["--rollback", "--version", UUID, "--notion-data-source", "x"]), /不接受 --notion-data-source/u);
  const a = parseDeployArgs(["--rollback", "--version", UUID, "--message", "回退 測試", "--dry-run"]);
  assert.deepEqual(a.passthrough, ["--message", "回退 測試"]);
});

test("--login 與 --versions 之後的參數原樣交給 wrangler", () => {
  assert.deepEqual(parseDeployArgs(["--login", "--browser=false"]).passthrough, ["--browser=false"]);
  assert.equal(parseDeployArgs(["--versions"]).versions, true);
});

test("命令列參數轉成 tools/deploy/config.ts 的覆寫值，只放有給的項目", () => {
  assert.deepEqual(configSets(parseDeployArgs(["--dry-run"])), {});
  assert.deepEqual(configSets(parseDeployArgs([
    "--notion-data-source", "n", "--classify", "--auto-organize", "--lanes", "2", "--budget-reset-day", "20",
    "--cards-data-source", "c", "--vault-base", "v", "--worker-url", "https://w",
  ])), {
    notionDataSource: "n", classify: "true", autoOrganize: "true", lanes: "2", budgetResetDay: "20",
    cardsDataSource: "c", vaultBase: "v", workerUrl: "https://w",
  });
});

test("憑證檔：只取指定名稱，去掉成對引號與 export，其他行不讀", () => {
  const text = "# 註解\nexport A=\"1 2\"\r\nB='x'\nC = y \nD=z\nbad line\n";
  assert.deepEqual(readEnvValues(text, ["A", "B", "C"]), { A: "1 2", B: "x", C: "y" });
});

test("憑證檔格式檢查：列出已填寫的名稱，格式錯只說行號", () => {
  assert.deepEqual(scanEnvFile("A=1\n\n# x\nB=\nC=''\nexport D=2\n"), { filled: ["A", "D"] });
  assert.throws(() => scanEnvFile("A=1\nnot-a-pair secret\n"), (e: Error) => /第 2 行格式不對/u.test(e.message) && !e.message.includes("secret"));
});

test("部署 secret 檢查：缺少的名稱、webhook secret 與擁有者 ID 的格式", () => {
  const ok = { TELEGRAM_BOT_TOKEN: "t", TELEGRAM_ALLOWED_USER_ID: "42", TELEGRAM_WEBHOOK_SECRET: "a_b-C", NOTION_TOKEN: "n" };
  // 新手模式（#54）：Anthropic 與 YouTube 的 key 也是選用的。
  assert.deepEqual(checkDeploySecrets(ok),
    { optionalSent: [], optionalMissing: ["ANTHROPIC_API_KEY", "YOUTUBE_API_KEY", "EXA_API_KEY", "GEMINI_API_KEY", "OPENAI_API_KEY",
      "GLEANER_USAGE_TOKEN", "GLEANER_USAGE_ACCOUNT_ID"] });
  assert.deepEqual(checkDeploySecrets({ ...ok, ANTHROPIC_API_KEY: "k", YOUTUBE_API_KEY: "y", EXA_API_KEY: "e", GEMINI_API_KEY: "g", OPENAI_API_KEY: "o" })
    .optionalSent, ["ANTHROPIC_API_KEY", "YOUTUBE_API_KEY", "EXA_API_KEY", "GEMINI_API_KEY", "OPENAI_API_KEY"]);
  assert.throws(() => checkDeploySecrets({ ...ok, NOTION_TOKEN: "", TELEGRAM_BOT_TOKEN: "" }), /憑證檔缺少：TELEGRAM_BOT_TOKEN, NOTION_TOKEN/u);
  assert.throws(() => checkDeploySecrets({ ...ok, TELEGRAM_WEBHOOK_SECRET: "a b" }), /格式不符 Telegram 規格/u);
  assert.throws(() => checkDeploySecrets({ ...ok, TELEGRAM_ALLOWED_USER_ID: "0" }), /不是正整數/u);
});

test("官方用量的權杖與帳號 ID 有寫才上傳（#332）", () => {
  assert.deepEqual(checkDeploySecrets({ TELEGRAM_BOT_TOKEN: "t", TELEGRAM_ALLOWED_USER_ID: "42", TELEGRAM_WEBHOOK_SECRET: "a", NOTION_TOKEN: "n",
    GLEANER_USAGE_TOKEN: "u", GLEANER_USAGE_ACCOUNT_ID: "a" }).optionalSent, ["GLEANER_USAGE_TOKEN", "GLEANER_USAGE_ACCOUNT_ID"]);
});

test("從 wrangler deploy 的輸出找剛部署的版本 ID；沒有就是空字串", () => {
  assert.equal(deployedVersionId(`Uploaded\nCurrent Version ID: ${UUID}\n`), UUID);
  assert.equal(deployedVersionId("--dry-run: exiting now."), "");
});

test("部署通知的結果文字", () => {
  assert.equal(noticeText("sent"), "Bot 已送出部署通知");
  assert.equal(noticeText("weird"), "結果：weird");
});

test("路徑是否在資料夾內：不被相同開頭的兄弟資料夾騙到", () => {
  assert.equal(isInside("/a/b/c.env", "/a/b"), true);
  assert.equal(isInside("/a/bc/c.env", "/a/b"), false);
  assert.equal(isInside("/a/b", "/a/b"), true);
});

test("本機開發參數：認得的自己處理，其他（例如 --port 8788）交給 wrangler dev", () => {
  const a = parseDevArgs(["--check-only", "--port", "8788", "--acceptance", "--acceptance-data-source", "x", "--", "--ip", "0"]);
  assert.equal(a.checkOnly, true);
  assert.equal(a.acceptance, true);
  assert.equal(a.acceptanceDataSource, "x");
  assert.deepEqual(a.passthrough, ["--port", "8788", "--ip", "0"]);
});

test("webhook 參數：-info、-set、-remove 只能選一個", () => {
  assert.equal(parseWebhookArgs(["--info"]).action, "info");
  assert.equal(parseWebhookArgs(["--set", "--url", "https://h/telegram/webhook", "--allow-pending"]).allowPending, true);
  assert.throws(() => parseWebhookArgs(["--info", "--remove"]), /--info、--set 或 --remove 其中一個/u);
  assert.throws(() => parseWebhookArgs([]), /其中一個/u);
});

test("換掉憑證檔的某一行：其他行與換行符號照舊，沒有就加在最後", () => {
  assert.equal(replaceEnvLine("A=1\r\nS=old\r\nB=2\r\n", "S", "new"), "A=1\r\nB=2\r\nS=new\r\n");
  assert.equal(replaceEnvLine("A=1\n", "S", "new"), "A=1\nS=new\n");
  assert.equal(replaceEnvLine("A=1", "S", "new"), "A=1\nS=new\n");
});

test("時間格式 yyyy-MM-dd HH:mm:ss（本機時區）", () => {
  assert.match(formatLocalTime(0), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/u);
});

test("隱藏輸入：Enter 結束、Backspace 刪一個字（含中文與 emoji）、Ctrl+C 取消、貼上整段", () => {
  assert.deepEqual(hiddenInputStep("", "ab"), { typed: "ab", done: false, cancelled: false });
  assert.deepEqual(hiddenInputStep("密碼😀", "\u007f"), { typed: "密碼", done: false, cancelled: false });
  assert.deepEqual(hiddenInputStep("a", "b c\rlater"), { typed: "ab c", done: true, cancelled: false });
  assert.deepEqual(hiddenInputStep("abc", "\u0003"), { typed: "", done: true, cancelled: true });
});
