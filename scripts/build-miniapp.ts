// 打包管理畫面（Telegram Mini App，#52）的前端：src/miniapp/ui → src/miniapp/bundle.generated.ts（提交進 repo）。
// 產物提交進 repo，Worker 直接 import：部署（npm run deploy、部署按鈕的 Workers Builds）不需要另外的建置步驟。
// 改了 src/miniapp/ui 之後執行 `npm run build:miniapp`；`npm run build:miniapp -- --check` 檢查產物是不是最新的（CI 會跑）。
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { build, transform } from "esbuild";

const root = join(dirname(import.meta.filename), "..");
const ui = join(root, "src", "miniapp", "ui");
const output = join(root, "src", "miniapp", "bundle.generated.ts");

async function bundle(): Promise<string> {
  const js = await build({
    entryPoints: [join(ui, "main.tsx")],
    bundle: true,
    write: false,
    format: "esm",
    target: "es2022",
    minify: true,
    legalComments: "none",
    jsx: "automatic",
    jsxImportSource: "preact",
    tsconfig: join(ui, "tsconfig.json"),
    charset: "utf8",
  });
  // Windows 的 checkout 可能是 CRLF：先換成 LF，兩種系統產生的結果才會一樣。
  const css = await transform((await readFile(join(ui, "style.css"), "utf8")).replace(/\r\n/gu, "\n"),
    { loader: "css", minify: true, charset: "utf8" });
  return [
    "// 由 scripts/build-miniapp.ts 產生，不要手動修改（改 src/miniapp/ui 後執行 npm run build:miniapp）。",
    `export const APP_JS = ${JSON.stringify(js.outputFiles[0].text.trim())};`,
    `export const APP_CSS = ${JSON.stringify(css.code.trim())};`,
    "",
  ].join("\n");
}

const next = await bundle();
if (process.argv.includes("--check")) {
  const current = await readFile(output, "utf8").catch(() => "");
  if (current.replace(/\r\n/gu, "\n") !== next) {
    console.error("src/miniapp/bundle.generated.ts 不是最新的：請執行 npm run build:miniapp 後提交。");
    process.exit(1);
  }
  console.log("管理畫面的前端產物是最新的。");
} else {
  await writeFile(output, next);
  console.log(`已產生 ${output}（${Math.round(next.length / 1024)} KiB）`);
}
