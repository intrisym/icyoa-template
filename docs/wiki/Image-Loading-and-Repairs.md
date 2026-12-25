# Image loading and repairs

## Set up and run a check

Install dependencies and Chromium. Set `IMAGE_CHECK_PRODUCTION_URL` to your public HTTPS player directory with a trailing slash in local `.env`. Set the same repository variable in **Settings → Secrets and variables → Actions → Variables** for CI.

```sh
npm ci
npx playwright install chromium
sh scripts/check-images.sh
sh scripts/check-images.sh CYOAs/blue_lock___wild_card_project_v1_1.json
npm run test:image-url -- 'https://cdn.imgchest.com/files/39c64342c3e9.jpg'
```

Use a direct image URL. You can also use **Actions → Test image URL → Run workflow** and download **image-url-test-report**. The manual input form requires the workflow on the default branch. Changes to `.github/image-url-to-test.txt` can trigger the single-URL check separately. The workflow does not edit CYOA data.

The checker scans headers and options, including nested sections, drafts, and releases. Each distinct URL is checked separately from localhost and from the production origin. The production origin is simulated in Chromium with real external image requests, including normal referrer and mixed-content rules. CI serialises image runs across the repository.

## Read the results

| Result | What to do |
| --- | --- |
| Loaded and decoded | The image passed for that origin. |
| Confirmed failure | Repair or replace the URL. Invalid URLs, policy violations, and consistently verified missing or invalid responses block checks. |
| Inconclusive | Check the image on the live player before recording a manual verification. ORB, access restrictions, DNS errors, timeouts, and transient server failures are inconclusive. |
| Advisory host warning | Consider local ImgChest migration. A warning alone does not block validation or publication. |

The checker retries failed loads and confirms persistent inconclusive results in fresh browser contexts. Its JSON records attempts, timestamps, tool versions, and an image-set hash. CI summaries group the two origin results for the same image and option while preserving separate diagnostics. Find local reports in `reports/image-check-report.json`, pre-push reports in `reports/image-check-report-<commit>.json`, and CI reports in the **image-check-report** artifact.

The editor marks blocked hosts as errors and advisory hosts as warnings. Both policy lists live in [imageUrlPolicy.js](https://github.com/intrisym/icyoa-template/blob/main/imageUrlPolicy.js) and include subdomain matching. Keep reported CI host problems advisory unless there is an explicit block policy. Update the policy tests when changing the host rules.

## Repair across versions

1. Open the local visual editor, select an adventure, and choose **Repair Images Across Versions**. It checks the series and replaces failed images with verified working counterparts. Matching IDs and headers connect automatically, with priority given to the newest working version.
2. For a moved or renamed choice, choose **It moved or was renamed** and enter the matching option ID from another version. **Connect and repair** saves the connection in `image-links.json`. Connections survive publication and cannot join distinct options from the same version.
3. For an orphaned image, use **Use a new image URL** and **Verify URL and repair**. The replacement must pass both origins and the domain policy. You can skip still-pending results and revisit them later.
4. Commit the repaired image fields and any updated `image-links.json` or `image-verifications.json` before pushing.

Repairs preserve gameplay data, publication metadata, and existing working art. Editor, version, and image-maintenance writes share `CYOAs/.write-lock`. If a scan detects competing edits, rerun it with current data. After a crash, stop remaining writers before removing a stale lock. Avoid editing those files by hand during a repair. Draft deletion is refused if saved image connections would be orphaned. If a repair completes but the editor cannot reload its changes, retry the scan and wait for a successful reload before editing or publishing.

### Equivalent CLI commands

Filenames are relative to `CYOAs/`. Use `@header` for a header image. Omitting `--file` from the repair command checks all series.

```sh
npm run images:repair -- --file CYOA_FILENAME.json --dry-run
npm run images:repair -- --file CYOA_FILENAME.json
npm run images:link -- --file CYOA_FILENAME.json --id OPTION_ID --source-file OTHER_VERSION.json --source-id OTHER_OPTION_ID
npm run images:replace -- --file CYOA_FILENAME.json --id OPTION_ID --url 'https://example.com/image.png'
npm run check:image-links
```

## Manually verify an inconclusive image

Open the exact live CYOA page using the repair dialog’s **Open the live CYOA** action. Reload without cache and verify that the image actually renders on that page. Confirm in the dialog with **Save verification for 7 days**. Only confirm what you observed on the deployed page. An unpublished URL needs an approved preview or an automatically verifiable replacement.

A confirmation is tied to the URL, option ID, filename, and production page. It expires after seven days and cannot override a confirmed failure or the blocked-host policy. Commit `image-verifications.json` so the push hook can read it. CI reports accepted confirmations as **PASS WITH MANUAL VERIFICATION** and retains the inconclusive diagnostics.

```sh
npm run images:verify -- --file CYOA_FILENAME.json --id OPTION_ID --url 'https://example.com/image.png' --confirm-live-image
```

Use this flag after the live-page check. The command refuses stale URLs and confirmed failures.
