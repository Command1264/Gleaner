-- For Notion connector create_database(schema=...), NOT SQLite execution.
-- Put the database title in the tool's title argument: Telegram 素材收件匣（測試）.
-- Notion API version used by the application: 2026-03-11.
-- Do not attach the future dedicated connection to an existing materials database.
CREATE TABLE (
  "Name" TITLE,
  "URL" URL,
  "OriginalURL" RICH_TEXT,
  "Key" RICH_TEXT,
  "ReceivedAt" DATE,
  "Status" SELECT('待整理':yellow)
)
