// R2 上的 vault 檔案加密（ADR 0004）：RClone Crypt，檔名 base64，與 Remotely Save 的 RClone Crypt 模式相同（平台能力 F6a）。
// Worker 只拿推導好的金鑰（GLEANER_VAULT_KEY），不拿密碼，也不在 Worker 上跑 scrypt（Workers 上約 58 ms CPU）。
import { Cipher } from "@fyears/rclone-crypt";

// dataKey 32 bytes + nameKey 32 bytes + nameTweak 16 bytes，base64。
const KEY_BYTES = 80;

/** 用 GLEANER_VAULT_KEY 建立的加解密工具。 */
export interface VaultCipher {
  name(path: string): string | Promise<string>;
  data(input: Uint8Array): ReturnType<Cipher["encryptData"]>;
  decryptName(name: string): ReturnType<Cipher["decryptFileName"]>;
  decryptData(input: Uint8Array): ReturnType<Cipher["decryptData"]>;
}

const toBase64 = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes));
function fromBase64(text: unknown): Uint8Array {
  const raw = atob(String(text).trim());
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

/**
 * 設定腳本經標準輸入傳來的密碼：PowerShell 傳給外部程式時會在最後加一個換行，只去掉這一個換行，
 * 其他空白照原樣保留（密碼本身可能含空白；多去或少去都會推導出和 Remotely Save 不同的金鑰）。
 */
export function passwordFromStdin(text: unknown): string {
  return String(text ?? "").replace(/\r?\n$/u, "");
}

/** 由密碼推導 GLEANER_VAULT_KEY（只在使用者電腦上的設定腳本執行）。salt 留空＝rclone 的預設 salt，與 Remotely Save 相同。 */
export async function deriveVaultKey(password: unknown): Promise<string> {
  if (typeof password !== "string" || password.length === 0) throw new Error("empty_password");
  const cipher = await new Cipher("base64").key(password, "");
  const { dataKey, nameKey, nameTweak } = cipher.getInternalKey();
  return toBase64(new Uint8Array([...dataKey, ...nameKey, ...nameTweak]));
}

/**
 * 用 GLEANER_VAULT_KEY 建立加解密工具；金鑰格式不對時回 null（匯出停用，不改用明文）。
 * name(path)：vault 內的相對路徑（例如 Gleaner/卡片/x.md）→ 加密後的路徑，每一層資料夾各自加密。
 */
export function vaultCipher(secret: unknown): VaultCipher | null {
  let bytes: Uint8Array;
  try {
    bytes = fromBase64(secret ?? "");
  } catch {
    return null;
  }
  if (bytes.length !== KEY_BYTES) return null;
  const cipher = new Cipher("base64").updateInternalKey(bytes.slice(0, 32), bytes.slice(32, 64), bytes.slice(64, 80));
  return {
    name: (path) => cipher.encryptFileName(path),
    data: (input) => cipher.encryptData(input, undefined),
    decryptName: (name) => cipher.decryptFileName(name),
    decryptData: (input) => cipher.decryptData(input),
  };
}
