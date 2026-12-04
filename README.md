# Gleaner

**English** | [繁體中文](README.zh-TW.md)

**Gleaner** is a self-hosted Telegram bot that saves the links and files you forward to it into a Notion inbox,
reads the content (articles, YouTube, X, Threads, Instagram Reels, Bluesky, videos and images),
classifies it, and can turn it into Notion cards that sync to Obsidian. It runs on Cloudflare Workers
(the free plan is enough) and does not need your computer to stay on.

- **Status**: 1.0.0, used daily by its author. Licensed under [Apache-2.0](LICENSE).
- **Language**: the bot replies and the code comments are in Traditional Chinese. This README and the install,
  upgrade and rollback guides are in English and Traditional Chinese; the other docs are in Traditional Chinese only.
- **Platform**: deploys to Cloudflare only (local deployment: issue #1). The deploy and setup scripts need only
  Node.js and run on Windows, macOS and Linux.

## Features (1.0.0)

- **Inbox**: forward a link, text, image or video to the bot. It writes the item to your Notion inbox, reads it back,
  and only then replies that it is saved. Sharing the same source again adds to the same page.
- **Content reading**: article text, YouTube (title, description, chapters, comments), X, Threads,
  Instagram (including Reels videos), Bluesky, Reddit, Vimeo, and forwarded videos and images
  (transcripts and frame descriptions). When a site blocks reading, Gleaner can get the content from Exa instead.
- **Automatic classification** (optional): Claude or Workers AI writes the category, recommendation, summary and tags,
  following the [taxonomy](docs/TAXONOMY.md) (Chinese).
- **Automatic organizing** (optional): after classification, Claude writes a Notion card. Shares on the same topic
  go into the same card. The reply has an undo button.
- **Obsidian sync** (optional): cards are exported encrypted to Cloudflare R2, and Remotely Save syncs them
  to your computer and phone.
- **Usage and budget**: `/usage` shows the Cloudflare free-plan usage and the Claude spend. Near a limit, Gleaner
  switches to cheaper behavior. When the Cloudflare quota runs out, shares are stashed and saved after the quota resets.
- **Deploy notices**: after each deploy, the bot silently sends the new features and fixes. If you skip versions,
  the notice lists every version in between.

The development history and the done criteria for each stage are in the [ROADMAP](docs/ROADMAP.md) (Chinese).
Changes are in the [CHANGELOG](CHANGELOG.md) (Chinese).
Issue and PR numbers such as #124 or PR #167 in docs and changelog entries written before 1.0.0 point to the private
development repository, not to this one.

## Install and upgrade

- First deployment: [Install and first deployment](docs/runbooks/install.md).
- Upgrade to a new version: [Releases and upgrades](docs/runbooks/release.md).
- Go back to an earlier version: [Rollback](docs/runbooks/rollback.md).
- Deploy settings go in `gleaner.config.json` (template: [gleaner.config.example.json](gleaner.config.example.json)).
  Credentials go in a file outside the repository.

## Repository layout

| Path | Contents |
|---|---|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Architecture, non-negotiable behavior, design trade-offs (Chinese) |
| [docs/ROADMAP.md](docs/ROADMAP.md) | Staged plan and done criteria (Chinese) |
| [GLOSSARY.md](GLOSSARY.md) | Project terms: share, source, event, inbox, card (Chinese) |
| [docs/adr/](docs/adr/) | Architecture decision records (Chinese) |
| [docs/TAXONOMY.md](docs/TAXONOMY.md) | Category tree used by classification and organizing (Chinese) |
| [docs/research/platform-capabilities.md](docs/research/platform-capabilities.md) | What Telegram, Cloudflare, Notion and each content platform allow, with sources (Chinese) |
| [src/](src/) | Cloudflare Worker and Durable Objects: `InboxDO` (inbox, classification, organizing, replies), `VaultDO` (export to R2), `LaneDO` (parallel lanes) |
| [CHANGELOG.md](CHANGELOG.md) | User-facing changes; after a deploy the bot sends the versions and items not announced yet |
| [test/](test/) | Worker tests, run locally in workerd |
| [scripts/](scripts/) | Local `wrangler dev` (`dev.ts`), deploy and rollback (`deploy.ts`), webhook and key setup; all read the credentials file outside the repository. The `.ps1` files only forward to the `.ts` scripts and will be removed in the next version |
| [tools/organize/](tools/organize/) | Local tools for organizing the inbox (link checks, proposal text, Notion card content) |
| [tools/deploy/](tools/deploy/) | Deploy config checks and shared logic of the scripts in `scripts/` |
| [.claude/skills/](.claude/skills/) | Claude Code skill `/gleaner-organize` for organizing the inbox |
| [docs/runbooks/](docs/runbooks/) | Procedures: install, releases and upgrades, rollback (English and Chinese); organizing the inbox, production bot test window (Chinese) |
| [prototype/node-inbox/](prototype/node-inbox/IMPORT.md) | Old Node.js prototype (historical baseline, not the cloud implementation) |
| [AGENTS.md](AGENTS.md) | Project rules for AI agents (Chinese) |

## Run the Worker tests

Needs Node.js 24. Tests run locally in workerd. They do not connect to Cloudflare and need no credentials:

```powershell
npm install
npm test
```

`npm run check` runs the type check (`tsc`), the Worker tests and the tool tests (`tools/organize/`, `tools/deploy/`).

Start locally (reads `secrets/gleaner.env` outside the repository and prints only the variable names):

```sh
npm run dev -- --check-only
npm run dev
```

## Run the old prototype tests

Needs Node.js 24. The tests do not use the network and need no credentials:

```powershell
cd prototype/node-inbox
npm test
```

## Credentials

Only [.env.example](.env.example) is committed, and it lists variable names only. `.env`, `.dev.vars` and `data/`
are excluded by `.gitignore`. Real values live only on your computer or in Cloudflare secrets.
Do not commit them or paste them into chats or issues.

## License

[Apache License 2.0](LICENSE). Copyright 2026 Command1264.
