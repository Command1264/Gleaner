// 測試用：讀回卡片 frontmatter（只支援 frontmatterLines 寫出的子集：字串與字串清單）。
export function parseFrontmatter(md: unknown): Record<string, string | string[]> | null {
  const m = String(md).match(/^---\n([\s\S]*?)\n---\n/u);
  if (!m) return null;
  const out: Record<string, string | string[]> = {};
  let list: string[] | null = null;
  for (const line of m[1].split("\n")) {
    const item = line.match(/^ {2}- (".*")$/u);
    if (item && list) { list.push(JSON.parse(item[1])); continue; }
    const kv = line.match(/^([^:\s][^:]*):(?: (.*))?$/u);
    if (!kv) return null;
    list = null;
    if (kv[2] === undefined) { list = out[kv[1]] = []; continue; }
    out[kv[1]] = kv[2] === "[]" ? [] : JSON.parse(kv[2]);
  }
  return out;
}
