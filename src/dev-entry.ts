// 本機驗收模式專用的進入點（wrangler dev src/dev-entry.ts）：與 src/index.ts 完全相同，只多注入測試影片。
// 正式部署的 main 是 src/index.ts，不會 import 這支檔案，所以 mp4 不會進到正式 Worker 的 bundle（#52）。
import probeVideo from "../fixtures/probe.mp4";
import { setFixtureVideo } from "./dev-fixtures.ts";

setFixtureVideo(new Uint8Array(probeVideo));

export * from "./index.ts";
export { default } from "./index.ts";
