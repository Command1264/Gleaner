// Obsidian 同步（ADR 0004）與自動整理用的設定：repo 的 wrangler.jsonc 不列這幾項（部署按鈕會把列出的每一項當成必填，#54），
// 由 npm run deploy 依 gleaner.config.json 在需要時加上（tools/deploy/config.ts），所以 Worker 裡都可能沒有。
// worker-configuration.d.ts 由 wrangler types 產生，這裡補上它看不到的部分。
interface __BaseEnv_Env {
  VAULT_BUCKET?: R2Bucket;
  GLEANER_VAULT_KEY?: string;
  NOTION_CARDS_DATA_SOURCE_ID?: string;
  // 舊名稱（#223）：config.ts 的 LEGACY_NAMES 在新名稱沒有值時改用它們。
  NOTION_DATA_SOURCE_ID?: string;
  GLEANER_CARDS_DATA_SOURCE_ID?: string;
  GLEANER_VAULT_BASE?: string;
  // 新手模式（#54）：沒有 Anthropic key 時分類只用 Workers AI、不自動整理；沒有 YouTube key 時只讀 oEmbed。
  ANTHROPIC_API_KEY?: string;
  YOUTUBE_API_KEY?: string;
  // OpenAI 相容服務（#21，ADR 0012）：位址與價格由 npm run deploy 依 gleaner.config.json 傳入，金鑰是 secret。
  OPENAI_BASE_URL?: string;
  OPENAI_API_KEY?: string;
  OPENAI_PRICES?: string;
  // 各用途的模型：平常在管理畫面改，沒設定時用預設值。
  GLEANER_ORGANIZE_MODEL?: string;
  GLEANER_AUDIT_MODEL?: string;
  GLEANER_VISION_MODEL?: string;
  GLEANER_TERMS_MODEL?: string;
  // 沒設定時由 Bot token 推導（config.ts 的 webhookSecret，#54）。
  TELEGRAM_WEBHOOK_SECRET?: string;
}
