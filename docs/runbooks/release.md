# Releases and upgrades

**English** | [繁體中文](release.zh-TW.md)

Version numbers follow [Semantic Versioning](https://semver.org/): `MAJOR.MINOR.PATCH`.

| Part that changes | When |
|---|---|
| MAJOR | You must change something yourself to upgrade, for example the config file format or Notion columns |
| MINOR | New features; your existing settings keep working |
| PATCH | Fixes only |

## Upgrade (users)

When a new release is out, the bot tells you once, silently, in Telegram (the Worker checks GitHub once a day; set
`updateCheck: false` in the config file to turn this off). 
### If you deployed with the Deploy to Cloudflare button

You do not need any tools; everything happens on the GitHub website.

**Before your first upgrade, add 「更新 Gleaner」 (Update Gleaner) once.** The button does not copy the `.github`
folder, so your copy does not have this workflow (tested 2026-12-07).

1. Open the copy of Gleaner that the button created in your GitHub account. In its README, under "Install and upgrade",
   select the link **Add the 「更新 Gleaner」 update workflow**. GitHub opens a new file with the name and content already
   filled in. Use the link in your copy's README: the same link in the upstream repo opens a page you cannot edit.
2. Select **Commit changes...**, then **Commit changes**. Cloudflare deploys once more because of this push; nothing changes.
3. If the content field is empty (the link relies on GitHub behavior that is not documented), add the file by hand:
   on the **Code** tab select **Add file** → **Create new file**, type the file name `.github/workflows/update.yml`,
   open https://raw.githubusercontent.com/Command1264/Gleaner/main/.github/workflows/update.yml, copy all of it,
   paste it into the content field, and commit as in step 2.
4. Open the **Actions** tab. When 「更新 Gleaner」 shows on the left, you are done. It stays for later upgrades.

**Each upgrade:**

1. Read every version after your current one in the [CHANGELOG](../../CHANGELOG.md) (Chinese) or on
   [Releases](https://github.com/Command1264/Gleaner/releases).
2. Open the copy of Gleaner that the button created in your GitHub account. Select the **Actions** tab, select
   「更新 Gleaner」 (Update Gleaner) on the left, select **Run workflow** on the right, then the green **Run workflow**.
3. The page says "Workflow run was successfully requested.", but the run shows in the list only after a few seconds:
   reload the page. After about half a minute a green check mark (completed successfully) means it worked; a red cross
   means it failed (open it to see which step). Open the successful run: the summary says 「已更新到 Gleaner X.Y.Z」
   (updated to X.Y.Z) or 「已經是最新的」 (already up to date). Cloudflare deploys again when it receives the push,
   and within 15 minutes the bot tells you in Telegram what is new.

The update replaces the files in your copy with the latest release. It keeps only the Worker name and the settings in
`wrangler.jsonc` (`GLEANER_*`; the Obsidian version also keeps its R2 bucket name). Other files that you changed are replaced (the old content stays in the git history),
and the `.github` folder is not updated (when 「更新 Gleaner」 itself changes, open `update.yml` in your copy, select edit,
and paste the new content as above). Secrets (API keys) that you set in the Cloudflare dashboard do not change.

Your copy remembers its version (basic, full or obsidian, in `gleaner.variant` in `package.json`) and stays on it when you upgrade.
Copies made before 1.4.0 have no such mark; they upgrade as the basic version and keep all their settings.

**Change a feature setting**: open `wrangler.jsonc` in your copy, select the pencil icon, change the value in `vars` (for example
`"GLEANER_AUTO_ORGANIZE": "1"`), and select **Commit changes**. Cloudflare deploys again after the push. Do not change variables in
the Cloudflare dashboard: the next deploy replaces them with the values in `wrangler.jsonc` (Cloudflare's Wrangler configuration
docs, version of 2026-12-11). Change secrets (API keys) in the dashboard as before.

**Switch versions** (for example from basic to full):

1. In the Cloudflare dashboard, open the Worker, go to **Settings** → **Variables and Secrets** → **Add**, choose the type **Secret**,
   and add the secrets the new version needs. The full version needs `NOTION_CARDS_DATA_SOURCE_ID` (the address of your cards
   database), `ANTHROPIC_API_KEY`, `YOUTUBE_API_KEY`, `EXA_API_KEY` and `GEMINI_API_KEY`; type `-` for the keys you do not use.
   Without them, the deploy in the next step fails.
   To switch to the Obsidian version, also create an R2 bucket named `gleaner-vault` first: the config names the bucket, so Wrangler does not create it, and the deploy may fail without it (not tested yet).
2. Run 「更新 Gleaner」 as in "Each upgrade". After **Run workflow**, choose `obsidian`, `full` or `basic` under the version field, then select the
   green **Run workflow**. This field is new in 1.4.0: if your `update.yml` is older, replace its content as described above first.
3. After switching to obsidian, set the password and Remotely Save as in "After you deploy the Obsidian version" in the
   [install guide](install.md#other-way-the-deploy-to-cloudflare-button).
   Switching sets automatic classification and organizing to the new version's defaults and keeps your other settings.

### If you deploy with npm run deploy

1. Read every version after your current one in the [CHANGELOG](../../CHANGELOG.md) (Chinese) or on
   [Releases](https://github.com/Command1264/Gleaner/releases). If the MAJOR version changed, change your settings
   as that version describes first.
2. Get the new version and deploy again:

   ```sh
   git fetch --tags
   git checkout v1.1.0
   npm ci
   npm run deploy
   ```

   Replace `v1.1.0` with the version you upgrade to. The config file and the credentials file are not in git,
   so upgrading does not change them. Before 1.1.0 the deploy command was `pwsh -NoProfile -File scripts/deploy.ps1`;
   it still works in 1.1.0 (it passes its parameters to `npm run deploy`) and will be removed in the next version.
3. After the deploy, the bot silently sends one Telegram message with the new features and fixes of every version
   since the last notice. A long message is cut short and ends with a link to Releases.

The Worker's database schema upgrades itself the first time the new version runs, and migrations only add things.
So you can upgrade across several versions at once. If the new version has problems, find the earlier version ID with
`node scripts/deploy.ts --versions` and go back with `--rollback` (see [Rollback](rollback.md)). If you deployed with the button,
go back to an earlier version on the **Deployments** page of the Worker in the Cloudflare dashboard.

## Release (maintainers)

Development happens on `develop`. Every PR that changes bot behavior adds one or two lines under 「未發布」 (unreleased)
in the CHANGELOG. To release:

1. Open a PR to `develop`:
   - Rename 「## 未發布」 in the CHANGELOG to 「## X.Y.Z（YYYY-MM-DD）」, and add a new empty 「## 未發布」 section above it
     (with 「### 重點」, 「### 新功能」 and 「### 修正」). Trim 「重點」 (highlights) of the new version to at most 5 lines,
     most important first: the deploy notice lists only the highlights and links to GitHub for the rest (#80).
   - Set the version in `package.json` and `package-lock.json` to X.Y.Z (`npm version X.Y.Z --no-git-tag-version`).
   - If the deploy settings (`wrangler.jsonc`, `.env.example`, `cloudflare` in `package.json`) or `tools/variants/` changed
     since the last release, first run the button for the Obsidian version on a test account (#194: only the version with the
     most fields is tested by hand; tests check the others):
     1. From `develop`, create a temporary branch `agent/release-test-obsidian`, run `node scripts/variant.ts --variant obsidian --to .`,
        commit and push.
     2. Deploy with `https://deploy.workers.cloudflare.com/?url=https://github.com/Command1264/Gleaner/tree/agent/release-test-obsidian`
        on the test account: every field shows its description, the deploy succeeds, the Worker home page sets the webhook,
        and `/status` answers. Use the existing test bot. Then enter the encryption password on the management screen, select
        「匯出」 (Export), and check that the vault folder in R2 has encrypted files.
     3. Afterwards, delete the test Worker, the copy that the button created, and the temporary branch.
   - To try a new version in the test account without the button, deploy with a local credentials file. This does not
     replace the button test above: `npm run deploy:test -- --account <test account ID>`. The first time, run
     `npm run deploy:test -- --login` and select only the test account on the authorization page. The credentials go in
     `<project folder>/secrets/gleaner.test.env`. The script stops if the bot, a database, or the account is the production one.
     Add `--delete` afterwards to delete the test Worker.
2. After it is merged, open a PR that merges `develop` into `main`.
3. Tag the merge commit on `main` and create a GitHub Release with that CHANGELOG section as the notes:

   ```powershell
   git tag -a vX.Y.Z -m "Gleaner X.Y.Z"
   git push origin vX.Y.Z
   gh release create vX.Y.Z --title "Gleaner X.Y.Z" --notes-file <file with that CHANGELOG section>
   ```

4. In the **Actions** tab, check that 「更新部署按鈕分支」 (update the deploy button branches) succeeded: `deploy/basic`,
   `deploy/full` and `deploy/obsidian` each have a new commit 「Gleaner vX.Y.Z（version）」. If it failed, fix it and select **Run workflow** on that
   workflow with the same tag.
5. Deploy to your own environment and check that the bot's notice title says 「已更新到 X.Y.Z」 (updated to X.Y.Z).
6. If you have the button test copy from step 1, add 「更新 Gleaner」 as in "Upgrade (users)" and run it: the push
   succeeds, Workers Builds deploys again, and the Worker name and settings do not change (tested from 1.1.0, #54).

Updating `main`, tagging and creating a Release are L4 actions: an AI agent must get the owner's approval
for each step (global rules, "autonomy levels and authorization").
