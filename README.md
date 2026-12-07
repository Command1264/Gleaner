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
  (transcripts and frame descriptions). When a site blocks reading, Gleaner can get the content from Exa instead;
  with an Exa key it also gets YouTube captions and the full text of Threads posts from Exa.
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

## What each platform can read

Gleaner reads only public content, without logging in, through official endpoints or the few others the author
approved. Facts checked on 2026-12-06 unless another date is given. Details, sources and test results:
[platform capabilities](docs/research/platform-capabilities.md) (Chinese).

| Platform | Gleaner reads | Gleaner cannot read | How to get more |
|---|---|---|---|
| X | Author, post text (up to 2,000 characters), quoted post, first video (transcript) | Long posts past the first ~275 characters; X Article body (only the title and ~38 characters); images; threads and replies | Official X API v2: US$0.005 per post read, needs a developer account and prepaid credit. Gleaner does not support it yet |
| Threads | Author and the start of the post (~200 characters in a test); with an Exa key, the full text (up to 3,000 characters), also for share links | Threads, images, videos, comments | Official Threads API: reading other people's posts needs `threads_basic` advanced access (Meta App Review). Not supported yet; whether an individual developer can pass the review is not confirmed |
| Instagram | Caption, author, Reels video (transcript, or 3 frames when there is no speech; up to 10 minutes and 20 MB) | Carousel images, comments | No official way to read more. Forward the images or the video file to the bot |
| Facebook | Nothing from Cloudflare: the official oEmbed returns only an empty embed box (tested 2026-11-30), so links are saved as bookmarks | Post and video text | No official way. Forward a screenshot, or write in the supplement field |
| YouTube | Title, channel, description, chapters, 5 top comments, length (with a YouTube API key; without it, title and author only); with an Exa key, captions when Exa has them (up to 3,000 characters; 2 of 8 videos in a test) | Speech and frames of videos without captions | Captions through the official API need edit permission on the video, so this is not possible for other people's videos |
| Bluesky | Author, full text, link card | Threads, images, quoted posts | — |
| Web pages | Title, description, main text (up to 3,000 characters) | Content that needs JavaScript, paywalled or login-only pages | When a site blocks Gleaner, it can ask Exa for the page: US$0.001 per page, free plan US$10 per month (checked 2026-12-03) |

**Incomplete source text** (X long posts and X Articles only): Gleaner keeps what it can read, writes the card as usual,
but does not delete the inbox page. It sets the page `Status` to "待人工補充" (needs info), and the bot reply asks you to paste
the original text into the "人工補充" (supplement) field. After you paste it, either run `/gleaner-organize` in Claude Code,
or share the same link again: the text is merged into the same card (same source key), and then the inbox page is deleted.
With automatic organizing off, no card is written; the page is marked and the reply asks for the text in the same way.

## Install and upgrade

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Command1264/Gleaner)

- No terminal: the button above deploys Gleaner from your browser. Create the Notion inbox first and read
  [the button section](docs/runbooks/install.md#other-way-the-deploy-to-cloudflare-button) before you press it.
  Obsidian sync is off on this path, and you upgrade from the Actions tab of your copy
  (add the update workflow once first; see the upgrade guide).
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
