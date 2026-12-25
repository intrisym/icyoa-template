# Drafts, publishing, and saves

## Edit a draft

1. Select an adventure in the visual editor. From a release, click **Create Draft From This Version** to make an editable copy. For an unversioned adventure, the first draft preserves the existing file as published v0.1 at the same player URL.
2. Edit and preview the draft. Changes autosave to the draft file. Use **Choose Version** to move among releases and drafts of the current adventure, or **Select CYOA** to switch adventures.
3. Rename in the editor if you want affected option IDs and supported internal references updated together. Opening a file or creating a draft preserves IDs. Renames can still affect previously exported builds, so plan changes to IDs accordingly.

The editor and API protect published releases from ordinary edits or deletion. Image repairs are a separate operation that can update their image fields. Git and direct filesystem edits can still change published files. Drafts can be previewed by direct link and should be treated as public once deployed.

## Publish and deploy

1. Click **Publish Version** in the editor. Review the suggested number and optional release notes. New adventures default to v0.1. The editor rejects equivalent existing versions such as 1 and 1.0.
2. Publication validates the data, creates a separate release file, and moves the completed draft into `CYOAs/.trash/`. Run `node generate-manifest.js` to update the static player list. The manifest includes published and eligible unversioned files. Drafts and Git-ignored files are excluded.
3. Stage the release and `CYOAs/manifest.json` together. Stage the deletion of the completed draft if it was tracked. Commit and push through the repository’s usual PR process.
4. If you host with GitHub Pages, configure the publishing source in **Settings → Pages** for your repository. Deploy the branch containing the release and manifest. Local publication creates files on your machine, and deployment makes them available online.

The player shows the newest release for each adventure by default. **Choose Version** lets players open older published versions. The editor’s version picker also lists drafts and supports keyboard navigation.

| Link | Example |
| --- | --- |
| Permanent release | `index.html?cyoa=adventure_v1_2.json` |
| Latest published release | `index.html?latest=adventure.json` |

## Share player builds

Use the player’s **Export** and **Import** controls to copy or restore a build code. It stores selections, balances, and supported custom inputs. The importer checks the saved CYOA filename. Open the matching release first. Older exports without a filename ask for confirmation.

A draft can change while it keeps the same filename. Save codes from a draft are safest when reopened against the revision that created them, especially after options have been renamed or removed. Use published versions for long-lived share links and build codes.
