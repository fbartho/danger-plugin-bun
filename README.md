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
- `checkForNewDependencies`: posts a table for each new dependency with its registry details (author, description, license, homepage, keywords, dates, release and maintainer counts, direct dependencies, and the README), followed by the output of `bun why`. A dependency added to several `package.json` files gets one table listing each of them.
- `checkForLockfileDiff`: warns when `dependencies`, `devDependencies`, `optionalDependencies`, `peerDependencies`, or the workspace root's catalogs change but `bun.lock` does not.
- `checkForTypesInDeps`: fails when an `@types/*` package is added to `dependencies` instead of `devDependencies`.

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

Four rules are also exported on their own for Dangerfiles that compose their own checks: `checkForRelease`, `checkForTypesInDeps`, `checkForLockfileDiff`, and `findNewDependencies`.

## Behavior

### Which `bun.lock` is checked

`bun install` writes one `bun.lock` at the workspace root, so a change to a workspace member's `package.json` expects a change to the root lockfile. The plugin looks for the lockfile beside the nearest ancestor `package.json` that declares `workspaces`; outside any workspace, beside the nearest existing `bun.lock`; and otherwise at the repository root. A `bun.lock` the pull request creates counts as changed. Only the text lockfile is supported; `bun.lockb` is not.

### Dependencies that skip the registry

Dependencies whose specifier does not resolve from the registry are left out of the new-dependency tables: `workspace:`, `file:`, `link:`, git and URL specifiers, and paths. An `npm:` alias is looked up under its target's name.

### Catalogs

A `catalog:` or `catalog:<name>` dependency is resolved against the catalogs in the workspace root's `package.json`, where Bun reads them: under `workspaces` when that object holds `catalog` or `catalogs`, otherwise at the top level. `catalog:` and `catalog:default` read both `catalog` and `catalogs.default`. The catalog entry then follows the rules above: a registry range is looked up, an `npm:` alias is looked up under its target, and any other specifier is skipped. When the catalog or the entry is missing, the dependency's own name is looked up.

A change to the catalogs Bun reads counts as a dependency change for `checkForLockfileDiff`.

### `bun why`

`bun why --top <name>` runs in the lockfile's directory, and its output appears under each table. When no `bun` binary is available the section is left out without a warning; when `bun why` fails the plugin warns.

### Compact mode

With `compact: true`, `checkForNewDependencies` separates the registry packages a pull request adds to `dependencies`, `devDependencies`, `optionalDependencies`, or `peerDependencies` into new and reused ones.

A package is reused when, before the pull request, a `package.json` in its workspace declared it in any of those sections, or the workspace root's catalogs held an entry for it. Otherwise it is new.

- The workspace is the root `package.json` and the members its `workspaces` patterns selected before the pull request, minus those a `!` pattern matches. A `package.json` outside any workspace, or one the patterns exclude, is compared with its own declarations.
- Patterns may use `*`, `**`, `?`, `[…]`, and `{a,b}`. Extglob syntax (`@(…)`, `!(…)`, `+(…)`, `*(…)`, `?(…)`) is not matched, so a package under such a pattern is compared with its own declarations, and a dependency it adds reports as new unless it already declared it.
- The state before the pull request is the checkout with Danger's diff of each created or modified `package.json` undone, so a dependency moved from one package to another is reused. A deleted `package.json` counts with its contents before the pull request, rebuilt from the diff.
- Packages are compared and grouped by registry name, so an `npm:` alias matches its target, and the same package added directly and through an alias gets one report.

Each new package gets a Danger call at `newDependencyLevel` (`warn` by default) naming it and each `package.json` that adds it, and a table:

| Row                                 | Shows                                                                                                                                                                                                                                                        |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Name                                | Linked to its homepage, with each `package.json` that adds it, the alias it is added under, and the specifier; a `catalog:` specifier also shows its catalog entry                                                                                           |
| Description                         |                                                                                                                                                                                                                                                              |
| Author and License                  | `NO LICENSE FOUND` when no version declares one                                                                                                                                                                                                              |
| Created and Updated                 |                                                                                                                                                                                                                                                              |
| Maintainers and Direct Dependencies | The dependency count links to the package's dependencies on npmjs.com                                                                                                                                                                                        |
| Install tree                        | From `bun why --top`: "new to the install tree", or "already present via" the first dependents, ignoring the packages this pull request adds it to and optional peers. Left out when `bun why` is unavailable or prints output the plugin does not recognize |

Text from the registry stays on one line in the table, with `@` escaped so it mentions no one. When the registry lookup fails, the table keeps only the name and install tree rows.

Reused dependencies share one line, `Reused dependencies: <name> in <path>; …`, with no table.

### New `package.json` files

Danger reports no diff for a file the pull request creates, so the plugin reads a created `package.json` from the checkout and treats every dependency in it as added.

### Renamed `package.json` files

Danger reads a renamed file at its new path in the base, which finds nothing, so the plugin rebuilds a renamed `package.json`'s diff from its diff hunks and the checkout. Only the dependencies the rename's edits add count as added.

## Running Danger with Bun

Danger's command-line tool runs on Node through its shebang, so `bunx danger ci` works in a Bun project with a `dangerfile.ts` or a `dangerfile.mjs`.

The plugin ships CommonJS for `require` and an ES module entry for `import`, so it also loads when Danger's runner runs under Bun:

```sh
bunx danger ci -p "bun --bun node_modules/danger/distribution/commands/danger-runner.js"
```

Under the Bun runner, Danger evaluates a `dangerfile.ts` only when TypeScript and a `tsconfig.json` are installed in the project; a `dangerfile.mjs` needs neither.

Requirements: Node 26 or later, Bun 1.4 or later, and Danger 14 or later.

## Development

```sh
bun install
bun run check   # build, type-check, test, lint, and check formatting
bun run fix     # apply lint autofixes and format
```

The repository's own pull requests run the plugin from `./dist` through `dangerfile.ts`.

## License

MIT. See [LICENSE.md](LICENSE.md).
