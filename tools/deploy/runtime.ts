// scripts/*.ts 共用的執行環境：專案與憑證資料夾的位置、Node 與 Wrangler 的路徑、Wrangler 的環境變數。
// 只用 Node 內建模組與 node:path，Windows、macOS、Linux 都一樣（#2）。
import { execFileSync, spawn, type SpawnOptions } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** 專案根目錄（這個檔案在 tools/deploy/ 底下）。 */
export const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** 主要 checkout 的根目錄（<專案資料夾>/repo）；所有 worktree 共用的設定檔放在這裡。 */
export function mainCheckoutRoot(): string {
  let commonDir = "";
  try {
    commonDir = execFileSync("git", ["-C", projectRoot, "rev-parse", "--path-format=absolute", "--git-common-dir"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch { /* 下面一起說明 */ }
  if (!commonDir) throw new Error("找不到 Git repository。");
  return dirname(commonDir);
}

/** 預設的憑證檔：<專案資料夾>/secrets/gleaner.env（專案資料夾 = 主要 checkout 的上一層）。 */
export function defaultSecretsFile(): string {
  return join(dirname(mainCheckoutRoot()), "secrets", "gleaner.env");
}

/** Wrangler 的進入點；沒有 node_modules 時說明要先安裝。 */
export function wranglerJs(): string {
  const path = join(projectRoot, "node_modules", "wrangler", "bin", "wrangler.js");
  if (!existsSync(path)) throw new Error("找不到 Wrangler。請先在專案根目錄執行 npm ci。");
  return path;
}

/**
 * Wrangler 子程序用的環境變數：只設定在子程序，不改使用者或系統環境變數。
 * 登入資料與設定放在 configHome（repo 外的 wrangler-config），log 與 dev registry 放在專案內被 Git 忽略的 .wrangler/。
 */
export function wranglerEnv(configHome: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    XDG_CONFIG_HOME: configHome,
    WRANGLER_SEND_METRICS: "false",
    WRANGLER_LOG_PATH: join(projectRoot, ".wrangler", "logs"),
    WRANGLER_REGISTRY_PATH: join(projectRoot, ".wrangler", "registry"),
  };
}

/**
 * 執行 Wrangler（用這個 Node 的執行檔，不經過 mise 等版本管理工具的 shim：shim 也讀 XDG_CONFIG_HOME）。
 * capture 為 true 時輸出照常顯示，同時收集起來回傳（stdout 與 stderr 合在一起）。
 */
export function runWrangler(args: string[], env: NodeJS.ProcessEnv, options: { capture?: boolean; input?: string } = {}):
  Promise<{ code: number; output: string }> {
  const spawnOptions: SpawnOptions = {
    cwd: projectRoot, env,
    stdio: [options.input !== undefined ? "pipe" : "inherit", options.capture ? "pipe" : "inherit", options.capture ? "pipe" : "inherit"],
  };
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [wranglerJs(), ...args], spawnOptions);
    let output = "";
    if (options.capture) {
      const collect = (target: NodeJS.WriteStream) => (chunk: Buffer) => { output += chunk.toString("utf8"); target.write(chunk); };
      child.stdout?.on("data", collect(process.stdout));
      child.stderr?.on("data", collect(process.stderr));
    }
    if (options.input !== undefined) child.stdin?.end(options.input);
    child.on("error", reject);
    child.on("close", (code, signal) => resolvePromise({ code: code ?? (signal ? 1 : 0), output }));
  });
}

/** 警告：印到標準錯誤，不影響結束代碼。 */
export function warn(message: string): void {
  process.stderr.write(`警告：${message}\n`);
}

/** 進入點共用：執行 main；錯誤只印訊息、以代碼 1 結束（不印堆疊）。 */
export function runMain(main: () => Promise<number>): void {
  main().then((code) => { process.exitCode = code; }, (error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
