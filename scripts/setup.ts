// 設定精靈（#51）：一步一步問 Telegram、Notion、API key 與部署設定，當場驗證，寫入 repo 外的憑證檔與
// gleaner.config.json，最後問要不要部署並設定 webhook。只由使用者在自己的電腦上執行。Windows、macOS、Linux 都能執行。
//
// - 驗證只呼叫唯讀 API（Telegram getMe、Notion 讀資料庫、Anthropic 列模型、YouTube 查一部影片）；Exa 要花約 US$0.001，先問才驗證。Notion 資料庫可以讓精靈建立或補欄位（#53），
//   先列出內容、使用者同意才寫入。
// - 憑證用隱藏輸入，不顯示、不寫進 log。重跑時直接按 Enter 保留原本的值。
// - 部署與 webhook 用既有的 scripts/deploy.ts 與 scripts/telegram-webhook.ts，使用者同意才執行。
//
// 用法：npm run setup（要在終端機執行）
//   --config <路徑>         設定檔。預設 <主要 checkout>/gleaner.config.json。
//   --secrets-file <路徑>   憑證檔。預設是設定檔的 secretsFile；都沒有時用 <專案資料夾>/secrets/gleaner.env。
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { hiddenInputStep, parseSimpleArgs } from "../tools/deploy/cli.ts";
import { parseJsonc } from "../tools/deploy/config.ts";
import { defaultSecretsFile, mainCheckoutRoot, projectRoot, runMain } from "../tools/deploy/runtime.ts";
import { runWizard, type WizardIO, type WizardStep } from "../tools/setup/wizard.ts";

const readText = (path: string): string | null => (existsSync(path) ? readFileSync(path, "utf8") : null);

/** 在終端機讀一行，輸入的字元不顯示。Ctrl+C 取消。 */
function readHidden(prompt: string): Promise<string> {
  const stdin = process.stdin;
  process.stdout.write(`${prompt}: `);
  return new Promise((resolvePromise, reject) => {
    let typed = "";
    stdin.setRawMode(true);
    stdin.setEncoding("utf8");
    const onData = (chunk: string) => {
      const step = hiddenInputStep(typed, chunk);
      typed = step.typed;
      if (!step.done) return;
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write("\n");
      if (step.cancelled) reject(new Error("已取消。Cancelled."));
      else resolvePromise(typed);
    };
    stdin.on("data", onData);
    stdin.resume();
  });
}

/** 執行 node <腳本>，輸出直接顯示在終端機；回傳結束碼。 */
function runNode(script: string, args: string[]): Promise<number> {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [join(projectRoot, "scripts", script), ...args], { cwd: projectRoot, stdio: "inherit" });
    child.on("error", () => resolvePromise(1));
    child.on("exit", (code) => resolvePromise(code ?? 1));
  });
}

async function main(): Promise<number> {
  const { values } = parseSimpleArgs(process.argv.slice(2), { "--config": "value", "--secrets-file": "value" });
  if (!process.stdin.isTTY) throw new Error("要在終端機執行（憑證不能用管線傳入）。Run this in a terminal.");
  const configFile = resolve(values.get("--config") ?? join(mainCheckoutRoot(), "gleaner.config.json"));
  let secretsFile = values.get("--secrets-file") ?? "";
  if (!secretsFile) {
    try {
      const config = parseJsonc(readText(configFile) ?? "{}") as Record<string, unknown>;
      if (typeof config.secretsFile === "string" && config.secretsFile) {
        secretsFile = isAbsolute(config.secretsFile) ? config.secretsFile : resolve(dirname(configFile), config.secretsFile);
      }
    } catch { /* 精靈會說明設定檔讀不了 */ }
    if (!secretsFile) secretsFile = defaultSecretsFile();
  }
  secretsFile = resolve(secretsFile);
  const example = JSON.parse(readFileSync(join(projectRoot, "gleaner.config.example.json"), "utf8")) as Record<string, unknown>;

  // 每個問題用一個新的 readline，問完就關：隱藏輸入要自己接管終端機，不能和開著的 readline 同時讀（否則會回顯憑證）。
  const io: WizardIO = {
    async ask(question, fallback = "") {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        const answer = (await rl.question(fallback ? `${question} [${fallback}]: ` : `${question}: `)).trim();
        return answer || fallback;
      } finally {
        rl.close();
      }
    },
    secret: readHidden,
    say(text) { console.log(text); },
  };
  const scripts: Record<WizardStep, [string, string[]]> = {
    login: ["deploy.ts", ["--login", "--config", configFile, "--secrets-file", secretsFile]],
    deploy: ["deploy.ts", ["--config", configFile, "--secrets-file", secretsFile]],
    webhook: ["telegram-webhook.ts", ["--secrets-file", secretsFile]],
  };
  return runWizard(io, {
    fetch, locale: Intl.DateTimeFormat().resolvedOptions().locale,
    secretsFile, configFile,
    envTemplate: readFileSync(join(projectRoot, ".env.example"), "utf8"),
    configComment: String(example["// 說明"] ?? ""),
    readText,
    writeText(path, text) {
      mkdirSync(dirname(path), { recursive: true });
      // 新建的憑證檔只給自己讀寫（macOS、Linux；Windows 沿用資料夾權限）。
      writeFileSync(path, text, { encoding: "utf8", mode: path === secretsFile ? 0o600 : 0o644 });
    },
    randomSecret: () => randomBytes(32).toString("base64url"),
    run: (step, args = []) => runNode(scripts[step][0], [...scripts[step][1], ...args]),
  });
}

runMain(main);
