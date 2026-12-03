# Telegram → Notion inbox

A private, single-user link inbox. Node.js 24 + SQLite, no external npm dependencies, no model calls. Telegram long polling requires no public endpoint. Pending writes and replies survive restarts; ambiguous Notion writes are reconciled before any manual retry.

**Status: dedicated test integration. One Notion insertion and a Telegram threaded reply have been verified. The authorized Windows login task is installed; actual startup, graceful stop and a separate-file restore check have passed. OS reboot/logon triggering has not yet been exercised. No production database switch. Remote title lookups remain disabled.**

See [Windows background operation](docs/windows-background.zh-TW.md) for safe stop and resume commands. The computer must stay awake, connected and logged in.

Read [繁體中文操作說明](README.zh-TW.md), or open [試用與驗證導覽](docs/guide.html). Run `npm run demo` for a credential-free simulation and `npm test` for automated verification. Live use requires separate authorization and local credentials.

Current additions: [safe title naming](docs/title-naming.zh-TW.md), [reply notifications](docs/reply-notifications.zh-TW.md), [offline recovery verification](docs/reliability-verification.zh-TW.md), and [operations readiness](docs/operations-readiness.zh-TW.md). Existing Notion names are not overwritten when a URL is shared again.

Reply behavior: one aggregate status message per incoming share. Fast Notion success sends only completion; delayed or failed sync uses one short local-backup status, later edited in place. SQLite schema v2 retains reply IDs. Ambiguous initial Telegram sends require local review and are not automatically replayed. See the reply notifications guide for migration limits.
