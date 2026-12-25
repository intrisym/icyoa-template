# ImgChest migration and dashboard

## Choose a workflow

| Need | Use |
| --- | --- |
| Upload a batch and update CYOA links | Local `npm run images:export` |
| Paste in a replacement you already have | **Manual Image Updates** in the visual editor |
| Reuse working artwork from another version | [Repair Images Across Versions](Image-Loading-and-Repairs.md#repair-across-versions) |

GitHub Actions checks images and publishes reports. Uploads run locally and require `IMGCHEST_API_TOKEN` from your local environment. Keep the token out of files tracked by Git and terminal logs.

## Configure destinations

Keep one album per CYOA series. Find the keys with `npm run --silent images:export -- --list-series`. Use an album ID or album URL in the ignored `.env` file. Releases and drafts in that series share its album.

```dotenv
IMGCHEST_POST_IDS='{"naruto.json":"YOUR_NARUTO_ALBUM_ID"}'
```

An empty map is valid. In an apply run, the first upload creates a hidden album for a series with no saved destination. A confirmed HTTP 404 for a saved album also triggers replacement. The tool saves the ID to `.env` and records it in the report so interrupted writes can be resumed. Authorization errors or temporary lookup failures stop the upload. If album creation times out after sending the request, check ImgChest for the album before retrying.

## Preview, then apply

Install dependencies and Chromium if needed. Preview first. Scope the operation by series, file, host, or report.

```sh
npm run --silent images:export -- --series naruto.json
npm run images:export -- --file CYOAs/necromancer.json
npm run images:export -- --host rare-gallery.com
npm run images:export -- --report reports/image-check-report.json
npm run --silent images:export -- --all --exclude-host imgchest.com --exclude-host pinimg.com --exclude-host pinterest.com --exclude-host pin.it
```

The preview prints sorted, distinct source URLs. Add `--apply` to the same scoped command once the local token is available. The exporter skips existing ImgChest CDN and local repository images. Host exclusions include subdomains and can be repeated. A file filter selects the source images, and verified replacements can also update matching references in other versions. Series routing keeps different series in separate albums even when they use the same source URL.

### Resume and troubleshoot

- Keep `reports/image-export-report.json` to resume. Use `--output` for a custom report location. The report distinguishes source download, upload, verification, and pending entries. Earlier repair reports and the CI image-check artifact can also be used as input.
- Uploads are deduplicated by source and downloaded bytes within each album. Completed uploads can be reused after checking their URL. Replacement fields are written only after the new image passes both browser origins. Verified successes can be applied while other entries remain unresolved.
- If a host blocks the direct download, use the browser opened by the exporter. Complete any access check there, then press Enter in the terminal when the image is visible. The exporter captures that browser session’s response. The browser does not receive the API token. Use `--no-browser` to disable fallback.
- If a source still fails in that browser, save the actual image locally outside the repository. Create an ignored mapping from the original URL to its saved file and preview with `npm run images:export -- --local-files local-images.json`. Paths can be absolute or relative to the mapping file. Combine with `--report` if other entries can still be downloaded normally.
- The uploader accepts JPEG, PNG, GIF, and WebP. Batches are limited to 20 images, 20,000,000 bytes per image, and 40,000,000 bytes total. Requests are spaced conservatively and server cooldown headers take precedence. Keep `reports/imgchest-quota.json` between runs. For a timed-out upload marked `requiresReview`, inspect the destination before using `--retry-uncertain`.
- Only one exporter should run in a checkout at a time. After a crash, stop any remaining exporter before clearing a stale `.image-export.lock`. Review the JSON diff and run [image checks](Image-Loading-and-Repairs.md) before committing.

## Manual Image Updates dashboard

1. Start the local server, open the editor, and select **Manual Image Updates**. The queue groups outstanding report entries by series. Use **Refresh** to reread reports, or choose a series to see unresolved and resolved items.
2. Use **Copy URL** to copy the original link. **Open album** uses the optional per-series album map.
3. Paste the new direct ImgChest URL. Use **Compare images** to inspect previews and check for identical bytes. Identical bytes confirm the same file. Re-encoding or metadata can change bytes while leaving the artwork visually the same.
4. Click **Verify and save**. The server checks loading from both origins, updates matching references across versions of that series, and records the operation under **Resolved** in `reports/manual-image-replacements.json`.

The dashboard and exporter write local files. Review and commit those changes through Git.
