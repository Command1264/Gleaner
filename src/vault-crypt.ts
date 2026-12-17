// R2 上的 vault 檔案加密（ADR 0004）：RClone Crypt，檔名 base64，與 Remotely Save 的 RClone Crypt 模式相同（平台能力 F6a）。
// Worker 平常只拿推導好的金鑰（部署設定 GLEANER_VAULT_KEY，或管理畫面設定、存在 VaultDO 的金鑰），不存密碼。
// scrypt 在 Workers 上約 58 ms CPU，只在管理畫面設定密碼的那次請求跑一次（#194，ADR 0004 補充）。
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

/** 由密碼推導 GLEANER_VAULT_KEY（電腦上的設定腳本，或管理畫面設定密碼的請求）。salt 留空＝rclone 的預設 salt，與 Remotely Save 相同。 */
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
