// 本機驗收模式（node scripts/dev.ts --acceptance）用的附件來源：驗收時 Telegram 是關掉的，
// 合成更新裡的 file_id 改由這裡提供內建的測試檔，再真的上傳到測試收件匣。部署的 Worker 不會用到。
// 測試影片（fixtures/probe.mp4，16.6 秒、110 KB：Windows zh-TW 語音合成的旁白加 ffmpeg 測試畫面，測影片轉逐字稿）
// 不在這裡 import：那會讓 mp4 進到正式 Worker 的 bundle。本機驗收改由 src/dev-entry.ts 注入（setFixtureVideo）。
import { ApiError } from "./http.ts";

export const FIXTURE_FILES = Object.freeze({ png: "fixture:png", pdf: "fixture:pdf", mp4: "fixture:mp4" });

// 32×32 的漸層 PNG（1,996 bytes）與一頁空白 PDF，由 Python zlib 產生。
const PNG = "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";
const PDF = "JVBERi0xLjQKMSAwIG9iajw8L1R5cGUvQ2F0YWxvZy9QYWdlcyAyIDAgUj4+ZW5kb2JqCjIgMCBvYmo8PC9UeXBlL1BhZ2VzL0tpZHNbMyAwIFJdL0NvdW50IDE+PmVuZG9iagozIDAgb2JqPDwvVHlwZS9QYWdlL1BhcmVudCAyIDAgUi9NZWRpYUJveFswIDAgMjAwIDEwMF0+PmVuZG9iagp0cmFpbGVyPDwvUm9vdCAxIDAgUj4+CiUlRU9GCg==";

let probeVideo: Uint8Array | null = null;
/** 注入測試影片的位元組（只有 src/dev-entry.ts 會呼叫）；沒注入時 fixture:mp4 視同不存在。 */
export function setFixtureVideo(bytes: Uint8Array | null): void { probeVideo = bytes; }

const decode = (base64: string): Uint8Array => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
/** file_id → 內容；不認得（或沒注入影片）時回 undefined。 */
function fixtureBytes(fileId: string): Uint8Array | undefined {
  if (fileId === FIXTURE_FILES.png) return decode(PNG);
  if (fileId === FIXTURE_FILES.pdf) return decode(PDF);
  if (fileId === FIXTURE_FILES.mp4) return probeVideo ?? undefined;
  return undefined;
}

/** 與 Telegram 類別相同的 getFile／download 介面；不認得的 file_id 視同 Telegram 拒絕（400）。 */
export function fixtureFiles(): {
  getFile(fileId: string): Promise<{ path: string; size: number | null }>;
  download(path: string, maxBytes: number): Promise<Uint8Array>;
} {
  return {
    async getFile(fileId: string) {
      const bytes = fixtureBytes(fileId);
      if (!bytes) throw new ApiError("remote_error", 400);
      return { path: fileId, size: bytes.byteLength };
    },
    async download(path: string, maxBytes: number) {
      const bytes = fixtureBytes(path);
      if (!bytes) throw new ApiError("remote_error", 400);
      if (bytes.byteLength > maxBytes) throw new ApiError("file_too_large", 413);
      return bytes;
    },
  };
}
