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
  switches to cheaper behavior; `/pause` stops background work by hand and `/resume` starts it again. When the Cloudflare quota runs out, shares are stashed and saved after the quota resets.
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
| Threads | Author and the start of the post (~200 characters in a test); with an Exa key, the full text (up to 3,000 characters), also for share links; the author's own follow-up posts in the thread (up to 25) | Images, videos, other people's comments | Official Threads API: reading other people's posts needs `threads_basic` advanced access (Meta App Review). Not supported yet; whether an individual developer can pass the review is not confirmed |
| Instagram | Caption, author, Reels video (transcript, or 3 frames when there is no speech; up to 10 minutes and 20 MB) | Carousel images, comments | No official way to read more. Forward the images or the video file to the bot |
| Facebook | Nothing from Cloudflare: the official oEmbed returns only an empty embed box (tested 2026-11-30), so links are saved as bookmarks | Post and video text | No official way. Forward a screenshot, or write in the supplement field |
| YouTube | Title, channel, description, chapters, up to 3 comments by the channel owner, 5 top comments, length (with a YouTube API key; without it, title and author only); with an Exa key, captions when Exa has them (up to 3,000 characters; 2 of 8 videos in a test) | Speech and frames of videos without captions | Captions through the official API need edit permission on the video, so this is not possible for other people's videos |
| Bluesky | Author, full text, link card, the author's own follow-up posts in the thread (up to 25) | Images, quoted posts, other people's replies | — |
| Web pages | Title, description, main text (up to 3,000 characters) | Content that needs JavaScript, paywalled or login-only pages | When a site blocks Gleaner, it can ask Exa for the page: US$0.001 per page, free plan US$10 per month (checked 2026-12-03) |

**Incomplete source text** (X long posts and X Articles cut off at the beginning, or a social post that looks unfinished, such as one ending in 👇 or saying "link in the comments"): Gleaner keeps what it can read, writes the card as usual,
but does not delete the inbox page. It sets the page `Status` to "待人工補充" (needs info), and the bot reply asks you to paste
the original text or the rest of the post into the "人工補充" (supplement) field. If you do not want to add anything to an unfinished post, delete that inbox page. After you paste it, either run `/gleaner-organize` in Claude Code,
or share the same link again: the text is merged into the same card (same source key), and then the inbox page is deleted.
With automatic organizing off, no card is written; the page is marked and the reply asks for the text in the same way.

## Install and upgrade

| Version | Features | You need | Deploy |
|---|---|---|---|
| Basic | Shares go into Notion; automatic classification (free Workers AI) | Telegram bot, Notion integration, inbox | [![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Command1264/Gleaner/tree/deploy/basic) |
| Full | Basic plus automatic organizing into cards; Claude classification with a Claude API key | Also a cards database; Claude, YouTube, Exa and Gemini keys are optional (type `-`) | [![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Command1264/Gleaner/tree/deploy/full) |
| Full with Obsidian | Full plus encrypted sync to Obsidian; optional automatic audits | Also R2 turned on in your Cloudflare account (it may ask for a payment method); after deploying, enter the encryption password on the management screen | [![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Command1264/Gleaner/tree/deploy/obsidian) |

- No terminal: a button in the table deploys Gleaner from your browser; you can switch versions later with 「更新 Gleaner」. Create the Notion inbox first and read
  [the button section](docs/runbooks/install.md#other-way-the-deploy-to-cloudflare-button) before you press it.
  You upgrade from the Actions tab of your copy.
- Button copies only, once before the first upgrade: open this README **in your copy on GitHub** and click
  [Add the 「更新 Gleaner」 update workflow](../../new/main?filename=.github/workflows/update.yml&value=%23%20%E6%9B%B4%E6%96%B0%20Gleaner%EF%BC%88%2354%EF%BC%89%EF%BC%9A%E7%B5%A6%E7%94%A8%20Deploy%20to%20Cloudflare%20%E6%8C%89%E9%88%95%E9%83%A8%E7%BD%B2%E7%9A%84%E4%BA%BA%E3%80%82%E5%88%B0%E8%87%AA%E5%B7%B1%20repo%20%E7%9A%84%20Actions%20%E5%88%86%E9%A0%81%E6%8C%89%E3%80%8CRun%20workflow%E3%80%8D%EF%BC%8C%0A%23%20%E5%B0%B1%E6%8A%8A%E6%AA%94%E6%A1%88%E6%8F%9B%E6%88%90%20Command1264%2FGleaner%20%E6%9C%80%E6%96%B0%E7%9A%84%E6%AD%A3%E5%BC%8F%E7%89%88%E6%9C%AC%E4%B8%A6%E6%8E%A8%E9%80%81%EF%BC%9BCloudflare%20Workers%20Builds%20%E6%94%B6%E5%88%B0%E6%8E%A8%E9%80%81%E5%BE%8C%E8%87%AA%E5%8B%95%E9%87%8D%E6%96%B0%E9%83%A8%E7%BD%B2%E3%80%82%0A%23%20Worker%20%E5%90%8D%E7%A8%B1%E8%88%87%20wrangler.jsonc%20%E7%9A%84%E8%A8%AD%E5%AE%9A%E5%80%BC%E6%9C%83%E4%BF%9D%E7%95%99%EF%BC%88scripts%2Fupgrade.ts%EF%BC%89%EF%BC%9B.github%20%E8%B3%87%E6%96%99%E5%A4%BE%E4%B8%8D%E6%9C%83%E6%9B%B4%E6%96%B0%EF%BC%88GITHUB_TOKEN%20%E4%B8%8D%E8%83%BD%E6%94%B9%20workflow%20%E6%AA%94%EF%BC%89%E3%80%82%0A%23%20%E6%8C%89%E9%88%95%E5%BB%BA%E7%AB%8B%E8%A4%87%E6%9C%AC%E6%99%82%E4%B8%8D%E6%9C%83%E8%A4%87%E8%A3%BD%20.github%EF%BC%8C%E4%BD%BF%E7%94%A8%E8%80%85%E7%AC%AC%E4%B8%80%E6%AC%A1%E5%8D%87%E7%B4%9A%E5%89%8D%E8%A6%81%E8%87%AA%E5%B7%B1%E6%8A%8A%E9%80%99%E5%80%8B%E6%AA%94%E6%A1%88%E5%8A%A0%E9%80%B2%E8%A4%87%E6%9C%AC%EF%BC%9AREADME%20%E7%9A%84%E9%80%A3%E7%B5%90%E5%B7%B2%E9%A0%90%E5%A1%AB%E5%85%A7%E5%AE%B9%EF%BC%88docs%2Frunbooks%2Frelease.zh-TW.md%E3%80%8C%E5%8D%87%E7%B4%9A%E3%80%8D%EF%BC%89%E3%80%82%0A%23%20%E6%94%B9%E4%BA%86%E9%80%99%E5%80%8B%E6%AA%94%E6%A1%88%E4%B9%8B%E5%BE%8C%E5%9F%B7%E8%A1%8C%20node%20scripts%2Freadme-link.ts%20%E6%9B%B4%E6%96%B0%20README%20%E7%9A%84%E9%80%A3%E7%B5%90%E3%80%82%0Aname%3A%20%E6%9B%B4%E6%96%B0%20Gleaner%0A%0Aon%3A%0A%20%20workflow_dispatch%3A%0A%20%20%20%20inputs%3A%0A%20%20%20%20%20%20variant%3A%0A%20%20%20%20%20%20%20%20%23%20%E9%83%A8%E7%BD%B2%E6%8C%89%E9%88%95%E7%9A%84%E7%89%88%E6%9C%AC%EF%BC%88%23194%EF%BC%89%E3%80%82%E7%95%99%E7%A9%BA%EF%BC%9D%E4%BF%9D%E7%95%99%E7%9B%AE%E5%89%8D%E7%9A%84%E7%89%88%E6%9C%AC%E3%80%82%E6%8F%9B%E7%89%88%E6%9C%AC%E5%89%8D%E5%85%88%E5%9C%A8%20Cloudflare%20%E5%BE%8C%E5%8F%B0%E5%8A%A0%E5%A5%BD%E6%96%B0%E7%89%88%E6%9C%AC%E8%A6%81%E7%9A%84%E7%A7%98%E5%AF%86%E3%80%82%0A%20%20%20%20%20%20%20%20description%3A%20%22%E6%8F%9B%E6%88%90%E5%93%AA%E5%80%8B%E7%89%88%E6%9C%AC%EF%BC%88%E4%B8%8D%E6%8F%9B%E5%B0%B1%E7%95%99%E7%A9%BA%EF%BC%89%EF%BC%9Abasic%EF%BC%9D%E5%9F%BA%E6%9C%AC%E7%89%88%E3%80%81full%EF%BC%9D%E5%AE%8C%E6%95%B4%E7%89%88%E3%80%81obsidian%EF%BC%9D%E5%AE%8C%E6%95%B4%E7%89%88%EF%BC%8BObsidian%22%0A%20%20%20%20%20%20%20%20type%3A%20choice%0A%20%20%20%20%20%20%20%20options%3A%20%5B%22%22%2C%20%22basic%22%2C%20%22full%22%2C%20%22obsidian%22%5D%0A%20%20%20%20%20%20%20%20default%3A%20%22%22%0A%0Apermissions%3A%0A%20%20contents%3A%20write%0A%0Aconcurrency%3A%0A%20%20group%3A%20update-gleaner%0A%0Ajobs%3A%0A%20%20update%3A%0A%20%20%20%20%23%20%E4%B8%8A%E6%B8%B8%20repo%20%E8%87%AA%E5%B7%B1%E4%B8%8D%E9%9C%80%E8%A6%81%E6%9B%B4%E6%96%B0%E3%80%82%0A%20%20%20%20if%3A%20github.repository%20%21%3D%20%27Command1264%2FGleaner%27%0A%20%20%20%20runs-on%3A%20ubuntu-latest%0A%20%20%20%20steps%3A%0A%20%20%20%20%20%20%23%20%E7%89%88%E6%9C%AC%E7%94%A8%20commit%20SHA%20%E9%8E%96%E5%AE%9A%EF%BC%88%E8%88%87%20ci.yml%20%E7%9B%B8%E5%90%8C%EF%BC%89%E3%80%82%0A%20%20%20%20%20%20-%20uses%3A%20actions%2Fcheckout%403d3c42e5aac5ba805825da76410c181273ba90b1%20%23%20v7.0.1%0A%20%20%20%20%20%20-%20uses%3A%20actions%2Fsetup-node%408fccf151e3ba8038c300f83b40c8fd1e94f9c5ce%20%23%20v7.2.0%0A%20%20%20%20%20%20%20%20with%3A%0A%20%20%20%20%20%20%20%20%20%20node-version%3A%2024%0A%20%20%20%20%20%20-%20name%3A%20%E4%B8%8B%E8%BC%89%E6%9C%80%E6%96%B0%E7%9A%84%E6%AD%A3%E5%BC%8F%E7%89%88%E6%9C%AC%0A%20%20%20%20%20%20%20%20env%3A%0A%20%20%20%20%20%20%20%20%20%20GH_TOKEN%3A%20%24%7B%7B%20github.token%20%7D%7D%0A%20%20%20%20%20%20%20%20run%3A%20%7C%0A%20%20%20%20%20%20%20%20%20%20tag%3D%24%28gh%20api%20repos%2FCommand1264%2FGleaner%2Freleases%2Flatest%20--jq%20.tag_name%29%0A%20%20%20%20%20%20%20%20%20%20if%20%21%20%5B%5B%20%22%24tag%22%20%3D%7E%20%5Ev%3F%5B0-9%5D%2B%5C.%5B0-9%5D%2B%5C.%5B0-9%5D%2B%24%20%5D%5D%3B%20then%20echo%20%22%3A%3Aerror%3A%3A%E6%9C%80%E6%96%B0%E7%89%88%E6%9C%AC%E7%9A%84%E5%90%8D%E7%A8%B1%E7%9C%8B%E4%B8%8D%E6%87%82%EF%BC%9A%24tag%22%3B%20exit%201%3B%20fi%0A%20%20%20%20%20%20%20%20%20%20mkdir%20-p%20%22%24RUNNER_TEMP%2Fgleaner%22%0A%20%20%20%20%20%20%20%20%20%20gh%20api%20%22repos%2FCommand1264%2FGleaner%2Ftarball%2F%24tag%22%20%3E%20%22%24RUNNER_TEMP%2Fgleaner.tar.gz%22%0A%20%20%20%20%20%20%20%20%20%20tar%20-xzf%20%22%24RUNNER_TEMP%2Fgleaner.tar.gz%22%20--strip-components%3D1%20-C%20%22%24RUNNER_TEMP%2Fgleaner%22%0A%20%20%20%20%20%20%20%20%20%20if%20%5B%20%21%20-f%20%22%24RUNNER_TEMP%2Fgleaner%2Fscripts%2Fupgrade.ts%22%20%5D%3B%20then%20echo%20%22%3A%3Aerror%3A%3A%24tag%20%E9%82%84%E4%B8%8D%E6%94%AF%E6%8F%B4%E8%87%AA%E5%8B%95%E6%9B%B4%E6%96%B0%E3%80%82%22%3B%20exit%201%3B%20fi%0A%20%20%20%20%20%20%20%20%20%20echo%20%22GLEANER_TAG%3D%24tag%22%20%3E%3E%20%22%24GITHUB_ENV%22%0A%20%20%20%20%20%20-%20name%3A%20%E6%8F%9B%E6%88%90%E6%96%B0%E7%89%88%E7%9A%84%E6%AA%94%E6%A1%88%0A%20%20%20%20%20%20%20%20env%3A%0A%20%20%20%20%20%20%20%20%20%20VARIANT%3A%20%24%7B%7B%20inputs.variant%20%7D%7D%0A%20%20%20%20%20%20%20%20run%3A%20node%20%22%24RUNNER_TEMP%2Fgleaner%2Fscripts%2Fupgrade.ts%22%20--to%20%22%24GITHUB_WORKSPACE%22%20%24%7BVARIANT%3A%2B--variant%20%22%24VARIANT%22%7D%0A%20%20%20%20%20%20-%20name%3A%20%E6%8E%A8%E9%80%81%EF%BC%88Cloudflare%20%E6%9C%83%E8%87%AA%E5%8B%95%E9%87%8D%E6%96%B0%E9%83%A8%E7%BD%B2%EF%BC%89%0A%20%20%20%20%20%20%20%20run%3A%20%7C%0A%20%20%20%20%20%20%20%20%20%20git%20add%20-A%0A%20%20%20%20%20%20%20%20%20%20if%20git%20diff%20--cached%20--quiet%3B%20then%0A%20%20%20%20%20%20%20%20%20%20%20%20echo%20%22%E5%B7%B2%E7%B6%93%E6%98%AF%E6%9C%80%E6%96%B0%E7%9A%84%20%24GLEANER_TAG%EF%BC%8C%E4%B8%8D%E9%9C%80%E8%A6%81%E6%9B%B4%E6%96%B0%E3%80%82%22%20%7C%20tee%20-a%20%22%24GITHUB_STEP_SUMMARY%22%0A%20%20%20%20%20%20%20%20%20%20%20%20exit%200%0A%20%20%20%20%20%20%20%20%20%20fi%0A%20%20%20%20%20%20%20%20%20%20git%20config%20user.name%20%22github-actions%5Bbot%5D%22%0A%20%20%20%20%20%20%20%20%20%20git%20config%20user.email%20%2241898282%2Bgithub-actions%5Bbot%5D%40users.noreply.github.com%22%0A%20%20%20%20%20%20%20%20%20%20git%20commit%20-q%20-m%20%22chore%3A%20%E6%9B%B4%E6%96%B0%E5%88%B0%20Gleaner%20%24GLEANER_TAG%22%0A%20%20%20%20%20%20%20%20%20%20git%20push%0A%20%20%20%20%20%20%20%20%20%20%7B%0A%20%20%20%20%20%20%20%20%20%20%20%20echo%20%22%E5%B7%B2%E6%9B%B4%E6%96%B0%E5%88%B0%20Gleaner%20%24GLEANER_TAG%E3%80%82Cloudflare%20%E6%9C%83%E5%9C%A8%E5%B9%BE%E5%88%86%E9%90%98%E5%85%A7%E9%87%8D%E6%96%B0%E9%83%A8%E7%BD%B2%EF%BC%8C%E4%B9%8B%E5%BE%8C%2015%20%E5%88%86%E9%90%98%E5%85%A7%20Bot%20%E6%9C%83%E5%9C%A8%20Telegram%20%E9%80%9A%E7%9F%A5%E6%96%B0%E7%89%88%E6%9C%AC%E7%9A%84%E5%85%A7%E5%AE%B9%E3%80%82%22%0A%20%20%20%20%20%20%20%20%20%20%20%20echo%20%22%22%0A%20%20%20%20%20%20%20%20%20%20%20%20echo%20%22%E6%9B%B4%E6%96%B0%E5%85%A7%E5%AE%B9%EF%BC%9Ahttps%3A%2F%2Fgithub.com%2FCommand1264%2FGleaner%2Freleases%2Ftag%2F%24GLEANER_TAG%22%0A%20%20%20%20%20%20%20%20%20%20%7D%20%3E%3E%20%22%24GITHUB_STEP_SUMMARY%22%0A). The file name and content are already filled in;
  click **Commit changes...**, then **Commit changes**. The button does not copy the `.github` folder, so your copy starts without it.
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
| [src/](src/) | Cloudflare Worker and Durable Objects: `InboxDO` (inbox, classification, organizing, replies), `VaultDO` (export to R2), `LaneDO` (parallel lanes); `src/mcp/` is the remote MCP server for Claude (a custom connector in the Claude App, or Claude Code; [install step 10](docs/runbooks/install.md#10-connect-claude-code-optional)) |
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
node scripts/dev.ts --check-only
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
