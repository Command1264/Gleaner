# Install and first deployment

**English** | [繁體中文](install.zh-TW.md)

This guide deploys Gleaner to your own Cloudflare account. When you are done, the links and files you forward
to your own Telegram bot are saved in your own Notion inbox. To upgrade to a new version, see
[Releases and upgrades](release.md).

The deploy and setup scripts run on Windows, macOS and Linux; they need only Node.js. Run the commands below from the
repository folder in any terminal (PowerShell, Terminal, bash or zsh).
Gleaner deploys only to Cloudflare (local deployment: issue #1).

The bot replies in Traditional Chinese, and some Notion column names and options must be in Chinese,
exactly as listed below.

## 1. Prepare accounts and tools

| Item | Used for | Required |
|---|---|---|
| [Cloudflare](https://dash.cloudflare.com) account | Runs the Worker; the Workers Free plan is enough | Yes |
| Telegram bot (create it with [@BotFather](https://t.me/BotFather)) | Receives shares; no other program may poll the same bot token | Yes |
| Your Telegram user ID | The bot accepts messages only from this user | Yes |
| Notion internal integration ([My integrations](https://www.notion.so/profile/integrations)) | Writes to the inbox. Turn on only **Read content**, **Update content** and **Insert content**; choose **No user information** and leave the comment capabilities off | Yes |
| YouTube Data API v3 key (Google Cloud Console) | Reads the title, description and chapters of YouTube videos. Without it, only the title and author are read | Optional |
| Anthropic API key ([platform.claude.com](https://platform.claude.com)) | Claude classification, automatic organizing and `/audit`; uses paid API credit. Without it, classification uses only the free Workers AI model | Yes, if automatic organizing is on |
| Exa API key ([dashboard.exa.ai](https://dashboard.exa.ai)) | Gets content from Exa when a site blocks reading, and reads YouTube captions and the full text of Threads posts | Optional |
| Gemini API key ([aistudio.google.com](https://aistudio.google.com)) | Watches public YouTube videos that have no captions and writes timestamped notes. The free tier is enough; Google may use free-tier inputs and outputs to improve its products. Only the video URL and a fixed prompt are sent | Optional |
| Node.js 24, Git | Deploy tools | Yes |

## 2. Get the code

Recommended folder layout. The credentials stay outside the repository, so they cannot be committed.

```
Gleaner/
  repo/      ← git clone here
  secrets/   ← credentials file gleaner.env and the Wrangler login data
```

```sh
git clone https://github.com/Command1264/Gleaner.git repo
cd repo
git checkout v1.0.0
npm ci
```

Replace `v1.0.0` with the latest version on [Releases](https://github.com/Command1264/Gleaner/releases).

## 3. Create the Notion databases

You can skip this step and let the setup wizard create the databases (see "Shortcut: the setup wizard" below).
To create them by hand:

1. Create an inbox database with at least the columns in the table below. Names and types must match exactly.
2. Give the integration access to the database: in the integration settings, open the **Content access** tab, choose
   "Edit access" and select the database or the page that holds it. You can also use the database menu "⋯" →
   "Connections". Access only passes down: the database must be **inside** the page you select. The integration cannot
   read a database somewhere else (button test, 2026-12-07). Select only what Gleaner uses, not your whole workspace.
3. Copy the inbox data source ID from the database settings (the Notion interface may move it; if you cannot find it,
   search the Notion help for "data source"). You put it in `notionDataSource` in the config file later.

| Column | Type | When needed |
|---|---|---|
| `Name` | Title | Always |
| `Key`, `OriginalURL` | Text | Always |
| `URL` | URL | Always |
| `ReceivedAt` | Date | Always |
| `Status` | Select, with the options `待整理` (to organize), `待人工補充` (needs your input), `不自動整理` (do not organize automatically) | Always |
| `分類` (category), `建議` (recommendation) | Select | Automatic classification |
| `摘要` (summary), `閱讀範圍` (what was read), `分類模型` (classification model) | Text | Automatic classification |
| `標籤` (tags) | Multi-select | Automatic classification |
| `信心` (confidence) | Number | Automatic classification |
| `分類時間` (classified at) | Date | Automatic classification |
| `實際網址` (resolved URL) | URL | Automatic classification |
| `人工補充（工具／Skill）` (your notes) | Text | Optional: extra content you write for the model to read |

If classification columns are missing, classification stops (`/status` tells you which ones), and saving still works.
The category and tag options are in the [taxonomy](../TAXONOMY.md) (Chinese).

For automatic organizing or Obsidian sync, also create a cards database. Connect it to the integration too,
and put its data source ID in `cardsDataSource`:

| Column | Type |
|---|---|
| `Name` | Title |
| `分類` (category), `建議` (recommendation), `連結狀態` (link status) | Select |
| `標籤` (tags) | Multi-select |
| `來源網址` (source URLs), `來源Key` (source keys), `Obsidian路徑` (Obsidian path) | Text |
| `建立日期` (created), `更新日期` (updated) | Date |
| `可能同主題` (possibly same topic) | Relation to the cards database itself, optional |
| `分類信心` (classification confidence) | Number, optional |

## Shortcut: the setup wizard

You can run the setup wizard instead of doing steps 3, 4, 5, 6 and 8 by hand:

```sh
npm run setup
```

The wizard first asks for a language (English or 繁體中文). It then asks for each value and checks it on the spot
with read-only calls: the Telegram bot token (`getMe`), the Notion databases and their columns, the Anthropic
API key (model list, no cost) and the YouTube API key (one video lookup, free quota). Exa has no free check: the
wizard asks first, and only with your yes reads one page (about US$0.001 of Exa credit). If a key is rejected, enter it
again or press Enter to skip it. It writes the credentials file and `gleaner.config.json`. If you run it again, press
Enter to keep a current value. Credential values are never shown.

When it asks for a Notion database, enter `new` to let the wizard create it. First, in
https://www.notion.so/profile/integrations, turn on the integration's **Insert content** and **Update content** capabilities. The wizard first asks for a name
(press Enter for the default; Notion allows duplicate names, and the Worker finds the database by ID). Then choose
where to create it: the top level of the workspace, or under a page (give the integration access to that page first in
its **Content access** tab or the page menu "⋯" → "Connections", then paste the page URL). It lists the columns and
options it will create, and creates the database only after you agree.

Notion does not let an internal integration create at the top level, so for the top level the wizard asks for a
short-lived **personal access token** (PAT): at https://www.notion.so/profile/integrations, open "Personal access
tokens", create one that expires in **7 days**, keep only **Notion API** and turn off **Workers**. A PAT has all of
your own access, so the wizard uses it only to create the databases; it is never saved or given to the Worker. The
database appears at the top of the **Private** section in your sidebar. Then select it in the integration's
**Content access** tab (Private → top-level pages), and revoke the PAT when all databases are created (tested 2026-12-14). For a database that
already exists but misses columns, enter `a` to add them. The wizard never changes or deletes existing columns or
options; fix a column with the wrong type yourself.

At the end it asks whether to deploy now and set the webhook. If you answer yes, it runs the same commands as steps 6
and 8. The webhook switches the bot away from any old program that still polls it, so stop that program first.
Obsidian sync (step 7) still needs the R2 bucket. For the encryption password, run `node scripts/vault-key.ts` or
enter it on the management screen.

## Other way: the Deploy to Cloudflare button

The button deploys Gleaner without Node.js, Git or a terminal. You type the credentials only on Cloudflare's own page;
they are stored as Worker secrets and are not saved on your computer.

The button comes in three versions (the README has a table under "Install and upgrade"). All run the same code; they differ
only in which fields the button page asks for and what they bind:

- Basic: shares and automatic classification. `https://deploy.workers.cloudflare.com/?url=https://github.com/Command1264/Gleaner/tree/deploy/basic`
- Full: also automatic organizing into cards; it also asks for the cards database and the optional keys. `https://deploy.workers.cloudflare.com/?url=https://github.com/Command1264/Gleaner/tree/deploy/full`
- Obsidian: the full version plus sync to Obsidian. It binds R2 and also asks for the vault folder and automatic audits. Turn on R2
  in your Cloudflare account first (it may ask for a payment method).
  `https://deploy.workers.cloudflare.com/?url=https://github.com/Command1264/Gleaner/tree/deploy/obsidian`

Your copy remembers its version, and you can switch later with 「更新 Gleaner」 (see [Upgrade](release.md#upgrade-users)).

What happens:

1. Choose your Cloudflare account and connect GitHub. Cloudflare creates a copy of Gleaner in your GitHub account
   (you can make it private) and builds it with Workers Builds. Each push to that copy deploys again.
2. Fill in the fields. Each field has a one-line description; see "Fields on the button page" below for details. You need the
   items marked "Yes" in step 1 and the Notion inbox from step 3 (its database address is enough). Leave the settings
   (`GLEANER_*`) at their defaults if you are not sure.
3. Select **Deploy**.
4. When the build finishes, open the Worker address (for example `https://gleaner.<your-subdomain>.workers.dev`).
   The home page shows which settings are filled in (never their values). If the bot has no webhook yet, the page
   points it at this Worker. Then send `/status` to the bot. If the page says the webhook points somewhere else,
   it does not change it: remove the old webhook first, then reload the page.

You do not need `TELEGRAM_WEBHOOK_SECRET` for the button: the Worker derives one from the bot token.

Limits for now:

- The basic and full versions do not sync to Obsidian (they do not bind R2, so you do not need to turn on R2).
- Your copy does not follow new versions by itself. When a new version is out, the bot tells you; run 「更新 Gleaner」
  (Update Gleaner) in the **Actions** tab of your copy. The copy has no `.github` folder, so add this workflow once before
  your first upgrade (see [Upgrade](release.md#upgrade-users)).

The basic version does not ask for the optional keys (Anthropic, YouTube, Exa, Gemini); the full version does, and you type `-` for the ones you do not use. To add or change one later, open the Worker in the
Cloudflare dashboard, go to **Settings** → **Variables and Secrets** → **Add**, choose the type **Secret**, and use the
name `ANTHROPIC_API_KEY`, `YOUTUBE_API_KEY`, `EXA_API_KEY` or `GEMINI_API_KEY`. Send `/status` to the bot to see which keys are missing.

After you deploy the Obsidian version, do these steps so that cards are exported to Obsidian:

1. Add the management screen as in [step 9](#9-add-the-management-screen-optional). In the 「設定」 (Settings) tab, enter the
   password twice in 「Obsidian 加密密碼」 (Obsidian encryption password); Remotely Save uses the same password later.
   The button page does not ask for the password: the Worker derives a key from it and stores only the key.
2. In R2 in the Cloudflare dashboard, create an R2 API token for Remotely Save.
3. Set up Remotely Save on your computer and phone as in item 4 of [step 7](#7-turn-on-obsidian-sync-optional), with
   `GLEANER_VAULT_BASE` as the Remote Base Directory.

### Fields on the button page

Each field on the button page has a one-line description in Chinese; its "English" link opens the matching part of this section.
No field can be empty: type `-` for a setting you do not use, and Gleaner treats it as not set.

#### TELEGRAM_BOT_TOKEN

In Telegram, open [@BotFather](https://t.me/BotFather), send `/newbot` and follow the steps. The token it sends at the end is the value.
No other program may poll the same bot (for example an old bot program), or Gleaner does not receive messages.

#### TELEGRAM_ALLOWED_USER_ID

Your own Telegram user ID: a number, not the `@` username. The bot handles messages only from this account.
To find it, send any message to an ID bot such as [@userinfobot](https://t.me/userinfobot); the `Id` it replies with is the value.

#### NOTION_TOKEN

1. Open [My integrations](https://www.notion.so/profile/integrations) and create an internal integration.
2. Turn on only **Read content**, **Update content** and **Insert content**. For user information choose **No user information**,
   and leave the comment permissions off.
3. Copy the **Internal Integration Secret** into this field.
4. In the integration's **Content access** tab, select **Edit access** and check the inbox, or the page that holds it. Access only passes down.

#### NOTION_INBOX_DATA_SOURCE_ID

<a id="notion_data_source_id"></a>
Before 1.4.0 this was `NOTION_DATA_SOURCE_ID`. Existing installs do not need to rename it; the old name still works.

Open the inbox database from step 3 in a browser and paste the whole address from the address bar. A `?v=…` at the end is fine.
You can also enter the data source ID (database settings → **Manage data sources** → **Copy data source ID**).
If the value is wrong, `/status` in Telegram says it cannot find the inbox.

#### NOTION_CARDS_DATA_SOURCE_ID

<a id="gleaner_cards_data_source_id"></a>
Only the buttons for the full and Obsidian versions ask for it, right below the inbox. Open the cards database (the second table
in step 3) in a browser and paste the whole address from the address bar; you can also enter the data source ID. The integration
needs access to this database too. This field is required for automatic organizing.
Development builds of 1.4.0 called it `GLEANER_CARDS_DATA_SOURCE_ID`; the old name still works.

#### GLEANER_CLASSIFY

`1` turns on automatic classification: new shares get a category, a suggestion, a summary and tags. The inbox needs the
columns marked "classification" in the step 3 table; `/status` lists any that are missing. It works without an Anthropic API key
by using the free Workers AI models.

#### GLEANER_AUTO_ORGANIZE

`1` turns on automatic organizing: Claude writes classified pages into cards in the cards database and then deletes the inbox page.
It needs an Anthropic API key, `GLEANER_CLASSIFY` set to `1` and a cards database. The full version defaults to `1`; the basic version does not have this field.

#### GLEANER_AUTO_AUDIT

`1` turns on automatic audits: the Worker regularly checks the tags and categories of all cards and applies Claude's suggestions.
When cards change, it sends a silent notice with an "undo all" button. It needs an Anthropic API key and Obsidian sync.
It costs API fees. Only the button for the Obsidian version asks for it; the default is `0` (off).

#### GLEANER_AUTO_AUDIT_DAYS

Days between automatic audits, `1` to `90`. The default is `7`.

#### GLEANER_CLASSIFY_MODELS

The classification models in the order they are tried, as comma-separated `provider:model`; if one fails, the next is used.
`anthropic:` models need an Anthropic API key and are skipped without one, so only the free `workers-ai:` models run. Keep the default.

#### GLEANER_MONTHLY_BUDGET_USD

Monthly limit for Claude spending in US dollars (classification and organizing together). At the limit, classification uses only
the free models and organizing pauses until the next month.

#### GLEANER_BUDGET_RESET_DAY

Day of the month (`1` to `28`, at 00:00 UTC) when the Claude budget starts again. Set it to the day your API credit renews.

#### GLEANER_TIMEZONE

The time zone for times the bot shows (for example the reset time and media page names), as an IANA name such as `Asia/Taipei`
or `Europe/London`.

#### GLEANER_LANES

How many shares are classified and organized at the same time, `0` to `3`. `0` handles them one at a time. Keep the default.

#### GLEANER_AUTO_WEBHOOK

`1`: when you open the Worker's home page and the bot has no webhook yet, point the webhook at this Worker. Keep `1` so the bot
works after you open the home page once.

#### GLEANER_UPDATE_CHECK

`1`: once a day, check GitHub for a newer Gleaner release and tell you in Telegram. `0` turns the reminder off.

Only the button for the full version asks for the fields below.

#### ANTHROPIC_API_KEY

Create it on the **API Keys** page of [platform.claude.com](https://platform.claude.com). Gleaner uses it for Claude classification,
automatic organizing into cards and `/audit`; it costs API credit, up to `GLEANER_MONTHLY_BUDGET_USD` a month.
With `-`, classification uses the free Workers AI models and automatic organizing does not run.

#### YOUTUBE_API_KEY

Turn on the YouTube Data API v3 in the Google Cloud Console and create an API key. Gleaner uses it to read video descriptions and chapters.
With `-`, it reads only the title and the author.

#### EXA_API_KEY

Create it at [dashboard.exa.ai](https://dashboard.exa.ai). When a site blocks reading, Gleaner gets the content from Exa; it also reads
YouTube captions and full Threads posts. It costs Exa credit. With `-`, unreadable sites are marked for manual input.

#### GEMINI_API_KEY

Create it at [aistudio.google.com](https://aistudio.google.com). For public YouTube videos without captions, Gemini watches the video and
writes key points with timestamps. The free tier is enough; Google may use free-tier input and output to improve its products, and Gleaner
sends only the video address and a fixed prompt. Type `-` if you do not use it.

Only the button for the Obsidian version asks for the fields below.

#### GLEANER_VAULT_BASE

The folder in R2 that holds the Obsidian cards. It is also the Remote Base Directory for Remotely Save on your computer and
phone. Keep the default `Gleaner`.

#### VAULT_BUCKET

The R2 bucket that holds the Obsidian cards; the deploy creates it. Keep the default `gleaner-vault` and do not rename it for now:
whether later deploys bind the same bucket after a rename is not tested yet (upgrades keep the name in your copy's `wrangler.jsonc`).
Turn on R2 in your Cloudflare account first.

## 4. Fill in the credentials file

1. Copy [.env.example](../../.env.example) to `Gleaner/secrets/gleaner.env` and fill in each value.
   Leave `NOTION_INBOX_DATA_SOURCE_ID` empty (the deploy uses the value in the config file, and so does the cards database). The optional keys are not in the
   file; add a line for each one you use: `ANTHROPIC_API_KEY=`, `YOUTUBE_API_KEY=`, `EXA_API_KEY=`, `GEMINI_API_KEY=` (see step 1), and `OPENAI_API_KEY=` for [another AI service](#use-another-ai-service-optional).
2. Generate the webhook secret. The script writes a random string into the credentials file and does not show it:

   ```sh
   node scripts/new-webhook-secret.ts
   ```

Do not commit the credentials file or paste it into chats or issues.

**Change a key** (for example, a new `ANTHROPIC_API_KEY`): change that line in the credentials file, save it, and deploy again
(`npm run deploy` from step 6, with the options you normally use). Every deployment writes the credentials file into the Worker,
so if you change only the Cloudflare dashboard, the next deployment puts the old value from the file back.
After the deployment, send a link to the bot in Telegram. When it classifies the link and replies as usual, the new key works. Then disable the old key in the
service it came from (for example, the Anthropic Console). If you deployed with the Deploy to Cloudflare button, you have no
credentials file: open this Worker in the Cloudflare dashboard and edit the secret under **Settings** → **Variables and Secrets**.

## 5. Fill in the config file

Copy [gleaner.config.example.json](../../gleaner.config.example.json) to `gleaner.config.json` in the repository root
(git ignores it) and change the values:

| Key | Meaning | Default |
|---|---|---|
| `notionDataSource` | Data source ID of the inbox | Required |
| `classify` | Automatic classification (Claude first; Workers AI free quota if Claude fails) | `false` |
| `autoOrganize` | After classification, write cards and delete the inbox pages. Needs `classify` and `cardsDataSource`; uses paid Claude API credit | `false` |
| `autoAudit` | Automatic audits: check every card's tags and category on a schedule and apply Claude's suggestions directly. When cards change, the bot sends a silent notice with an "undo all" button. Needs `obsidianSync` (card vectors are computed during export); uses paid Claude API credit | `false` |
| `autoAuditDays` | Days between automatic audits (1–90; at most once a day) | `7` |
| `cardsDataSource` | Data source ID of the cards database | Empty |
| `obsidianSync` | Export cards encrypted to Cloudflare R2 for Obsidian's Remotely Save. Needs `cardsDataSource` and `vaultBase` | `false` |
| `vaultBase` | Vault folder on R2 (Remotely Save's Remote Base Directory) | `Gleaner` |
| `r2Bucket` | R2 bucket name (create it first) | `gleaner-vault` |
| `budgetResetDay` | Day of the month when the Claude budget resets (1–28, 00:00 UTC); set it to the day your API credit renews | `1` |
| `monthlyBudgetUsd` | Monthly spending limit in US dollars for Claude and the OpenAI-compatible service together. At the limit, classification uses only free models and automatic organizing pauses | `100` |
| `openaiBaseUrl` | Address of an OpenAI-compatible service, for example `https://api.example.com/v1`; see [Use another AI service](#use-another-ai-service-optional) | Empty |
| `openaiPrices` | Price of each model of that service, in US dollars per million tokens: `{"model-a": [input, output, cached input]}`; the third number is optional | `{}` |
| `timezone` | Time zone for displayed times (IANA name) | `Asia/Taipei` |
| `lanes` | How many shares to process at the same time (0–3) | `3` |
| `updateCheck` | Once a day, check GitHub for a newer release and tell you in Telegram | `true` |
| `workerUrl` | Worker URL, used to send the deploy notice right after a deploy. If empty, the scheduled job sends it within 15 minutes | Empty |
| `secretsFile` | Path of the credentials file; a relative path is relative to the config file's folder | `../secrets/gleaner.env` |

When `obsidianSync` is `false`, no R2 bucket is bound and you do not need to create one. This also turns off
the protection that stashes shares encrypted in R2 when the Cloudflare quota runs out.

Only the deploy script (`npm run deploy`) reads `secretsFile`. The other scripts (`new-webhook-secret.ts`,
`telegram-webhook.ts`, `vault-key.ts`, `npm run dev`) use `secrets/gleaner.env` one folder above the repository. Keep the folder layout
from step 2 and do not change `secretsFile`.

### Use another AI service (optional)

Gleaner can use any service that follows the OpenAI Chat Completions API in place of Claude or Workers AI. You choose the model
separately for classification, organizing, audits, image reading and search terms. Without these settings, nothing changes.

1. Add `OPENAI_API_KEY=` with the key of that service to the credentials file.
2. Set `openaiBaseUrl` in the config file to the address in the service's documentation, without `/chat/completions`. Only `https` works.
3. Add the models you want to `openaiPrices`, for example `{"model-a": [0.5, 1.5, 0.05], "free-model": [0, 0]}`. You cannot select a
   model without a price, because the monthly limit could not count its cost. Use `0` for a free model.
4. Deploy (step 6). Then open the management page in Telegram, go to the settings tab, choose `openai:<model>` for each use, press
   **測試** (test) and then **儲存** (save).

Know before you switch:

- **Your content goes to that service**: the shared text, links and notes, and also the images and video frames if you select it for image
  reading. Read its privacy terms first.
- Gleaner's prompts are tuned for Claude and Gemma 4. Quality with other models is not guaranteed.
- If the service does not support a fixed output format (JSON Schema), Gleaner switches to JSON mode and checks the answer itself. An
  answer in the wrong format counts as a failure and is not written to Notion.
- The cost counts toward `monthlyBudgetUsd`, together with Claude. It is an estimate from your price table; the service's bill is the exact number.
- If the service fails, classification uses the next model in the list, and image reading and search terms use Gemma 4. Organizing and
  audits do not switch models: organizing tries again later, and that batch of the audit shows only the candidates.
- A Worker deployed with the Deploy to Cloudflare button does not ask for these settings; use `npm run deploy` instead.
- Models on your own computer (for example Ollama) are not supported yet.

### Read Cloudflare's own usage numbers (optional)

Gleaner estimates how much of the free quota it has used and pauses background work at 95%. With this setting it also reads Cloudflare's own
numbers, which include other Workers in the same account. Background work pauses when either number reaches 95%. Gleaner also compares the two
every day and tells you in Telegram when they differ too much. Gleaner works without this setting.

1. In Cloudflare, go to **My Profile** → **API Tokens** and create a custom token. Give it only **Account**, **Account Analytics**, **Read**,
   and select only the account where Gleaner is deployed.
2. Add two lines to the credentials file: `GLEANER_USAGE_TOKEN=` (the new token) and `GLEANER_USAGE_ACCOUNT_ID=` (the 32-character account ID,
   shown in the dashboard address after `dash.cloudflare.com/`).
3. Check that the token works:

   ```sh
   node scripts/check-usage-token.ts
   ```

4. Deploy (step 6). 「Cloudflare 官方用量」 (Cloudflare usage) in the 「設定」 (Settings) tab of the management screen then shows 「已設定」 (set).

Cloudflare's numbers arrive some minutes late, so a pause can take up to about 30 minutes to start. If you deployed with the Deploy to
Cloudflare button, add two secrets with the same names under **Settings** → **Variables and Secrets** of the Worker.

## 6. Sign in to Cloudflare and deploy

```sh
node scripts/deploy.ts --login
node scripts/deploy.ts --dry-run
npm run deploy
```

Run `node scripts/deploy.ts` directly when you pass options: PowerShell drops the `--` in `npm run deploy -- …`, so the options never reach the deploy script.
`--login` opens a browser to sign in to Cloudflare; on a machine without a browser, add `--browser=false` and open
the printed URL yourself. `--dry-run` only checks the config and builds the bundle; it uploads nothing. On the first deploy, if your account
has no `workers.dev` subdomain yet, Wrangler tells you to set one in the Cloudflare dashboard under Workers & Pages.
After the deploy, put the URL it shows in `workerUrl` in the config file.

## 7. Turn on Obsidian sync (optional)

1. In the Cloudflare dashboard, create an R2 bucket named like `r2Bucket`, and create an R2 API token for Remotely Save.
2. Set the export encryption key. It must be the same password as the Remotely Save encryption password.
   The script does not show it:

   ```sh
   node scripts/vault-key.ts
   ```

   You can also skip this step: after step 3 and [step 9](#9-add-the-management-screen-optional), open the management screen, go to the
   「設定」 (Settings) tab and enter the password twice in 「Obsidian 加密密碼」 (Obsidian encryption password).
   The Worker derives the key and stores only the key, not the password. If R2 already has files, a password that
   does not match them is refused. The derivation takes about 60 ms of CPU, more than the 10 ms limit of the Workers
   Free plan, so Cloudflare can sometimes stop it; if it keeps failing, use the script above. While the vault folder in
   R2 is empty (nothing exported yet, or after you empty it), you can set it again in the same place. A key set by the
   script (the deploy setting) takes priority. With a key set on the management screen, shares cannot be held in R2 while the
   Cloudflare database quota is used up; Telegram sends them again later instead.

3. Set `"obsidianSync": true` in the config file and deploy again.
4. Install Remotely Save in Obsidian on your computer and phone. Choose S3-compatible storage, enter the R2 endpoint
   and token, set Remote Base Directory to `vaultBase`, turn on encryption and enter the same password.
   Details: [ADR 0003](../adr/0003-obsidian-sync-via-remotely-save-r2.md) and
   [ADR 0004](../adr/0004-worker-exports-cards-to-r2.md) (Chinese).

## 8. Set the Telegram webhook

```sh
node scripts/telegram-webhook.ts --set --url https://gleaner.<subdomain>.workers.dev/telegram/webhook
```

Then send `/help` to the bot in Telegram to list all commands, and `/status` to check Notion and classification.
Forward a link: the bot replies 「已存入」 (saved), and a new page appears in your Notion inbox.

## 9. Add the management screen (optional)

The management screen is a page inside Telegram (a Mini App) that shows the status, usage charts, current settings,
the blocked and allowed sites, and the `/audit` history. You can enter the Obsidian encryption password in the 「設定」 (Settings) tab. Only you can see its data: the Worker checks
the Telegram signature and your user ID.

1. In Telegram, open @BotFather and send `/mybots`. Select your bot, then **Bot Settings** → **Menu Button**.
2. Send the URL `https://gleaner.<subdomain>.workers.dev/app`, then a title such as `管理`.
3. Open the chat with your bot and select the button at the bottom left. The screen opens.
4. To check which Worker the button opens, look at **Version** on the **設定** (Settings) tab: **Worker 網址** is the
   Worker's address and **Worker 版本** is the version and when it was built. `/status` shows the same line.

The button replaces the menu that listed the commands. To see the commands, type `/` in the message box.

## 10. Connect Claude Code (optional)

Gleaner has its own remote MCP server at `https://gleaner.<subdomain>.workers.dev/mcp`. With it, Claude Code on your
computer can find cards from a short description, read a card, and check Gleaner's status (the same as `/find` and
`/status`, without going through Notion), read the taxonomy (categories, tags and how many cards use each), list the
cards of a category or tag, and propose changes. A proposal changes nothing until you approve it in Telegram or in the management screen's
「分類」 tab. The first deployment creates a Workers KV namespace (`OAUTH_KV`) for the sign-in data.

**Recommended: add it as a custom connector (no terminal).** Tested on 2026-12-13 with the Claude desktop App.

1. In the Claude App (desktop or claude.ai), open **Settings** → **Connectors**, and select **Add custom connector**.
2. Enter the name `Gleaner` and the URL `https://gleaner.<subdomain>.workers.dev/mcp`, then select **Add**.
3. Find Gleaner in the connector list and select **Connect**. A browser page opens and shows a 4-digit code.
4. The bot sends you a Telegram message with the same code. If the codes match, select **允許** (Allow).
   The browser page finishes the sign-in and returns to Claude.

If Claude Code on your computer is signed in with the same claude.ai account, the connector is available there too.
Limits: the Free plan allows one custom connector, and on a Team or Enterprise plan only an Owner can add one.
Every conversation where the connector is turned on can call Gleaner's tools; proposals still need your approval.

**Advanced: add it to Claude Code only (terminal).** The sign-in is stored on your computer and only Claude Code uses it.

1. In a terminal, run:

   ```sh
   claude mcp add --transport http --scope user gleaner https://gleaner.<subdomain>.workers.dev/mcp
   ```

2. In Claude Code, run `/mcp`, select **gleaner**, then **Authenticate**. A browser page opens and shows a 4-digit code.
3. The bot sends you a Telegram message with the same code. If the codes match, select **允許** (Allow).
   The browser page finishes the sign-in by itself.

Access refreshes automatically. After 30 days without use, sign in again. About 2 minutes after a sign-in, Gleaner checks
that the sign-in was saved; if it was not, the bot asks you to sign in again. To disconnect a program, open the
management screen, go to the 「設定」 tab, and select **撤銷** (Revoke) next to it under 「已連線的 Agent」.
If you connect from more than one computer, every row shows the same program name. Select **改名** (Rename) next to a row,
type a name such as 「桌機」, and select **儲存** (Save). The newest sign-in is at the top, with its time to the minute.

## Change the Telegram bot

A bot's username (`@xxx_bot`) cannot be changed after it is created (checked 2026-12-14). To change only how the bot
looks in your chat list, in @BotFather send `/mybots`, choose the bot, and select **Edit Bot**: you can change its name,
about text, description and picture at any time. This does not touch the token or the webhook.

To move Gleaner to a new bot (for example, for a better username):

1. In @BotFather, send `/newbot` and copy the new token.
2. Stop the old bot from sending to the Worker. Do this first, while the old token is still in the credentials file:
   with `npm run deploy`, run `node scripts/telegram-webhook.ts --remove`. With the Deploy to Cloudflare button, skip this
   step: the webhook secret comes from the token, so the Worker rejects the old bot's messages after the change.
3. Put in the new token:
   - With `npm run deploy`: run `npm run setup`, paste the new token, press Enter to keep the other values, and let it
     deploy and set the webhook.
   - With the button: in the Cloudflare dashboard, open the Worker, go to **Settings** → **Variables and Secrets**, edit
     `TELEGRAM_BOT_TOKEN`, then open the Worker's home page. It sets the new bot's webhook.
4. Send `/status` to the new bot. `TELEGRAM_ALLOWED_USER_ID`, Notion and the other settings stay the same.
5. If you use the management screen, set the menu button on the new bot again (step 9).

Buttons in messages from the old bot (for example **復原** (Undo)) no longer work after the change. To get the old
username back for later use, delete the old bot with `/deletebot`.
