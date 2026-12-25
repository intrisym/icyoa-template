# Testing and contributing

## Choose a check

| Command | What it checks |
| --- | --- |
| `npm run test:cyoas` | CYOA JSON, option IDs and references, point maps, prerequisites, costs, and theme settings across all fixtures, including drafts |
| `npm run test:functional` | Selecting and removing options, points and refunds, limits, prerequisites, conditional pricing, automatic grants, and other gameplay behaviour |
| `npm run test:versions` | Draft and published-version operations |
| `npm run test:ids` | Option IDs and references across editor operations |
| `npm run check:image-links` | Saved image connections, without contacting external hosts |
| `npm run verify` or `npm test` | Full offline verification suite, stopping at the first failed command |
| `sh scripts/check.sh` | Full offline suite with a compact result for each check, continuing long enough to report multiple failures |
| `npm run test:images` | Live image loading from localhost and the production origin |

Read data errors by filename, option ID, and field. Warnings are advisory. Test complete builds to check gameplay balance and reachability. The automated coverage also includes repeatable pricing, nested requirements and layouts, text input persistence, Markdown, and build export/import.

## Git workflow

Use a lowercase `<type>/<description>` branch name such as `fix/editor-preview`. Keep `main` and `master` as permanent exceptions, and avoid `codex` in branch names. Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/). Use a type, optional scope and breaking marker, and a short description. Examples include `fix(versioning): archive completed drafts` and `feat(editor): add a version picker`. For a breaking-change footer, use `BREAKING CHANGE:` or `BREAKING-CHANGE:`. Merge commits are exempt. The repository does not enforce a PR-title format.

In each clone, configure the hooks with the following command. If your clone already has a custom hook path, integrate the repository hooks there.

```sh
git config --local core.hooksPath .githooks
```

The commit hook checks commit message syntax. The pre-push hook validates branch names and contributed commits, runs the offline checks against the working copy, and checks images against each pushed snapshot tip. Commit image fixes and manual confirmations before pushing so the hook can see them. Use `npm run lint:branch`, `npm run lint:commits`, or `npm run test:commits` for focused checks. Commit validation excludes published destination history and history through the configured baseline.

## GitHub Actions and protected branches

CI provides **Verify**, **Conventional Commits**, **Branch naming**, and **Image loading**. Check failures by opening the job summary, where validation errors point to the CYOA file, option, ID, and field. The image job attaches a downloadable report. Workflow definitions are in [the repository](https://github.com/intrisym/icyoa-template/tree/main/.github/workflows).

To enforce review, configure branch protection or a ruleset for `main` in GitHub. Require a PR and the checks your repository relies on. For protection equivalent to local verification, consider requiring all four CI checks. Configure up-to-date and bypass rules in GitHub to match your contribution policy. Local hooks apply only to the clones that enable them.

Image workflows are read-only. Any future CI workflow that calls authenticated external service APIs needs explicit `intrisym` approval for each run. Keep service credentials away from contributor code. See [Image loading and repairs](Image-Loading-and-Repairs.md) for setup and troubleshooting.
