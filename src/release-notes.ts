// 打包進 Worker 的 CHANGELOG.md（wrangler.jsonc 的 rules 把 .md 當成文字模組）。部署通知（#124）用「未發布」與各正式版本段落。
import changelog from "../CHANGELOG.md";

export const CHANGELOG: string = changelog;
