# ICYOA Template

A browser-based player and visual editor for building interactive Choose Your Own Adventure games. Build choices with points, prerequisites, and conditional pricing. Preview your changes locally, publish versioned adventures, and share player builds.

## Quick start

From the repository root, run these commands with Node.js 22 or newer and npm.

```sh
npm ci
node server.js
```

| Open | Use it to |
| --- | --- |
| [Player](http://localhost:3000/) | Play an adventure and import or export a build |
| [Visual editor](http://localhost:3000/editor.html) | Create a draft, edit choices, preview changes, and publish a release |
| [Manual image updates](http://localhost:3000/image-dashboard.html) | Review image issues and verify replacement URLs |

## Documentation

Start with the [project wiki](https://github.com/intrisym/icyoa-template/wiki) for guides on the editor, gameplay rules, formatting, versioning, deployment, testing, and image maintenance. For container setup, see the [Docker guide](README.Docker.md).

## Contributing

Run `npm run verify` for local code and data checks. Enable the repository’s Git hooks with `git config --local core.hooksPath .githooks` if your clone does not already use a custom hook setup. Branch names use lowercase `<type>/<description>`, and commits follow [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/).

## License

[MIT](LICENSE)
