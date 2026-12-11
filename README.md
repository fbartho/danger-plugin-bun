# danger-plugin-bun

> A [Danger](https://danger.systems/js/) plugin that reports on dependency changes in a pull request to a Bun project.

Inspired by [danger-plugin-yarn](https://github.com/orta/danger-plugin-yarn) by Orta Therox.

## Usage

Install:

```sh
bun add --dev danger danger-plugin-bun
```

Add it to your Dangerfile:

```ts
// dangerfile.ts
import { schedule } from "danger";
import bun from "danger-plugin-bun";

schedule(bun());
```

`bun()` returns a Promise, so a Dangerfile can also `await bun()`.

It runs four rules against every `package.json` the pull request creates or modifies:

- `checkForRelease`: celebrates a `version` bump with a 🎉 message.
- `checkForNewDependencies`: posts a table for each new registry dependency with its registry details and the output of `bun why`; a dependency added to several `package.json` files gets one table.
- `checkForLockfileDiff`: warns when dependencies or the workspace root's catalogs change but the workspace's `bun.lock` does not.
- `checkForTypesInDeps`: fails when an `@types/*` package is added to `dependencies` instead of `devDependencies`.

`checkForRelease`, `checkForTypesInDeps`, `checkForLockfileDiff`, and `findNewDependencies` are also exported for Dangerfiles that compose their own checks.

### Options

```ts
bun({
	// Check one package.json; by default every created or modified package.json is checked.
	pathToPackageJSON: "packages/app/package.json",
	// A bearer token for private packages.
	npmAuthToken: process.env.NPM_TOKEN,
	// https://registry.npmjs.org when unset.
	npmRegistryUrl: "https://registry.example.com",

	disableCheckForRelease: false,
	disableCheckForNewDependencies: false,
	disableCheckForLockfileDiff: false,
	disableCheckForTypesInDeps: false,

	// Report only dependencies new to the workspace, each with a short table; see Compact mode.
	compact: false,
	// The Danger call naming each new dependency in compact mode: "message", "warn", or "fail".
	newDependencyLevel: "warn",
});
```

### Compact mode

With `compact: true`, the plugin splits added registry dependencies into new and reused, comparing against every `package.json` and catalog in the workspace before the pull request.

- A new dependency gets a Danger call at `newDependencyLevel` naming it and each `package.json` that adds it, plus a short table with its registry details and whether `bun why` finds it already in the install tree.
- Reused dependencies share one line, `Reused dependencies: <name> in <path>; …`, with no table.

## Not supported

- `bun.lockb`: only the text `bun.lock` is checked.
- Extglob `workspaces` patterns (`@(…)`, `!(…)`, `+(…)`, `*(…)`, `?(…)`): a package under one is compared with its own declarations only.
- A deleted `package.json` whose contents Danger's diff cannot rebuild is left out of compact mode's comparison.
- Specifiers that do not resolve from the registry are skipped: `workspace:`, `file:`, `link:`, git and URL specifiers, and paths. An `npm:` alias is looked up under its target's name.
- When no `bun` binary is available, the `bun why` output is left out.

## Running Danger with Bun

`bunx danger ci` works in a Bun project with a `dangerfile.ts` or a `dangerfile.mjs`. To run Danger's runner under Bun:

```sh
bunx danger ci -p "bun --bun node_modules/danger/distribution/commands/danger-runner.js"
```

Under the Bun runner, a `dangerfile.ts` needs TypeScript and a `tsconfig.json` installed in the project; a `dangerfile.mjs` needs neither.

## Requirements

Node 26 or later, Bun 1.4 or later, and Danger 14 or later.

## Development

```sh
bun install
bun run check   # build, type-check, test, lint, and check formatting
bun run fix     # apply lint autofixes and format
```

The repository's own pull requests run the plugin from `./dist` through `dangerfile.ts`.

## License

MIT. See [LICENSE.md](LICENSE.md).
