# Getting started

## Run locally

Install Node.js 22 or newer and npm. Fork and clone the repository if you plan to publish your own adventure. Run these commands from the checkout.

```sh
npm ci
node server.js
```

- [Player](http://localhost:3000/) opens the playable adventures.
- [Visual editor](http://localhost:3000/editor.html) opens the authoring tools.
- [Manual image updates](http://localhost:3000/image-dashboard.html) opens the image maintenance queue.

Use the local Node server for creating, saving, publishing, and repairing files. Static hosting serves the player and its adventure data. For containers, see the [Docker guide](https://github.com/intrisym/icyoa-template/blob/main/README.Docker.md).

## Build your first adventure

1. Open the visual editor and use **Create New** to start a draft. Use **Select CYOA** to switch adventures or **Create Draft From This Version** to update a release.
2. Set the adventure title and starting point balances. Create categories such as Background, Powers, and Equipment. Use nested subcategories to group related choices.
3. Add options with labels, descriptions, image URLs, and costs. Set prerequisites, conflicts, and repeat limits where needed.
4. Use the live preview to play through a few builds. Check that choices unlock and refund correctly and that the mobile layout is readable.
5. Publish a version when you are ready to share. The editor autosaves to the selected editable file. The trash control moves eligible drafts to `CYOAs/.trash/`.

## Project map

| File or directory | Role |
| --- | --- |
| `CYOAs/` | Adventures, drafts, released versions, and the player manifest |
| `index.html`, `script.js`, `style.css` | Player and its build logic |
| `editor.html`, `editor.js`, `editor.css` | Visual editor and preview |
| `server.js`, `cyoaVersions.js` | Local HTTP server and file/version management |
| `logicExpr.js`, `optionIds.js` | Requirement expressions and option IDs |
| `image-dashboard.html`, `imageDashboard.js`, `imageMaintenance.js` | Manual image queue, replacement and repair |
| `generate-manifest.js` | Generates `CYOAs/manifest.json` for static hosting |
| `scripts/`, `.githooks/`, `.github/workflows/` | Validation, Git checks, and maintenance commands |

## Local configuration

Copy `.env.example` to `.env` for settings you need. Exported values take precedence, including an exported empty value. For the album map, saved `.env` entries override exported defaults. Restart the server after changing its port.

| Variable | Purpose |
| --- | --- |
| `PORT` | Local HTTP port, default `3000` |
| `IMAGE_CHECK_PRODUCTION_URL` | Public HTTPS player directory with a trailing slash, required for image checking, repairs, and verification links |
| `IMAGE_TEST_URL`, `IMAGE_TEST_URL_FILE` | Optional URL or file containing a single URL to test |
| `IMGCHEST_POST_IDS` | JSON mapping of CYOA series keys to distinct upload albums |
| `IMGCHEST_API_TOKEN` | Local upload credential |

Keep credentials in the local environment or ignored `.env`. The server blocks requests to dotfiles and private reports. Supply container settings at runtime, for example with `--env-file .env`. Shared policy lives in version control, including the image rules, publication data, and CI authorization settings.

Continue with [Choices and gameplay rules](Choices-and-Gameplay-Rules.md) or [Drafts, publishing, and saves](Drafts-Publishing-and-Saves.md).
