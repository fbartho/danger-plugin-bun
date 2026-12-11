import type { JSONDiff } from "danger";
import { glob } from "node:fs/promises";
import { posix, resolve, sep } from "node:path";
import {
	catalogEntryIn,
	catalogsIn,
	findWorkspaceRoot,
	isRecord,
	LOCKFILE_SECTIONS,
	readJSON,
	registryNameFor,
} from "./checks";
import type { Catalogs } from "./checks";

const isDiffValue = (
	node: unknown,
): node is { before: unknown; after: unknown } =>
	isRecord(node) && "before" in node && "after" in node;

/**
 * Rebuilds a JSON value as it was before the pull request: `head` with every changed value replaced by Danger's
 * `before`. Danger nests a change below the top level, as in `workspaces.catalog`, under its parent keys.
 */
export const restoreBefore = (head: unknown, diff: unknown): unknown => {
	if (isDiffValue(diff)) {
		return diff.before ?? undefined;
	}
	if (!isRecord(diff)) {
		return head;
	}
	const restored: Record<string, unknown> = isRecord(head) ? { ...head } : {};
	for (const [key, change] of Object.entries(diff)) {
		const value = restoreBefore(restored[key], change);
		if (value === undefined) {
			delete restored[key];
		} else {
			restored[key] = value;
		}
	}
	return restored;
};

const workspacePatterns = (packageJSON: unknown): string[] => {
	if (!isRecord(packageJSON)) {
		return [];
	}
	const { workspaces } = packageJSON;
	const patterns = Array.isArray(workspaces)
		? workspaces
		: isRecord(workspaces) && Array.isArray(workspaces.packages)
			? workspaces.packages
			: [];
	return patterns.filter(
		(pattern): pattern is string => typeof pattern === "string",
	);
};

const packageJSONPattern = (pattern: string): string =>
	posix.join(pattern.replace(/^(\.\/)+/, ""), "package.json");

const globPackageJSONs = async (
	workspaceRoot: string,
	patterns: string[],
): Promise<string[]> => {
	if (!patterns.length) {
		return [];
	}
	const matches = [];
	for await (const match of glob(patterns.map(packageJSONPattern), {
		cwd: resolve(workspaceRoot),
		exclude: (path) =>
			posix.basename(path.split(sep).join("/")) === "node_modules",
	})) {
		matches.push(posix.join(workspaceRoot, match.split(sep).join("/")));
	}
	return matches;
};

/**
 * The `package.json` paths of the workspace members `packageJSON`'s `workspaces` patterns match under
 * `workspaceRoot`, minus those its `!` patterns match. Paths are relative to the repository root.
 */
export const expandWorkspaces = async (
	workspaceRoot: string,
	packageJSON: unknown,
): Promise<string[]> => {
	const patterns = workspacePatterns(packageJSON);
	const included = await globPackageJSONs(
		workspaceRoot,
		patterns.filter((pattern) => !pattern.startsWith("!")),
	);
	const excluded = new Set(
		await globPackageJSONs(
			workspaceRoot,
			patterns
				.filter((pattern) => pattern.startsWith("!"))
				.map((pattern) => pattern.slice(1)),
		),
	);
	return included.filter((path) => !excluded.has(path)).sort();
};

const declaredRegistryName = (
	name: string,
	specifier: unknown,
	catalogs: Catalogs | undefined,
): string =>
	registryNameFor(
		name,
		typeof specifier === "string" && specifier.startsWith("catalog:")
			? catalogEntryIn(catalogs, name, specifier)
			: specifier,
	) ?? name;

const addDeclarations = (
	declared: Set<string>,
	packageJSON: unknown,
	catalogs: Catalogs | undefined,
): void => {
	if (!isRecord(packageJSON)) {
		return;
	}
	for (const section of LOCKFILE_SECTIONS) {
		const dependencies = packageJSON[section];
		if (isRecord(dependencies)) {
			for (const [name, specifier] of Object.entries(dependencies)) {
				declared.add(declaredRegistryName(name, specifier, catalogs));
			}
		}
	}
};

const addCatalogEntries = (
	declared: Set<string>,
	catalogs: Catalogs | undefined,
): void => {
	const named = isRecord(catalogs?.catalogs) ? catalogs.catalogs : {};
	for (const catalog of [catalogs?.catalog, ...Object.values(named)]) {
		if (isRecord(catalog)) {
			for (const [name, entry] of Object.entries(catalog)) {
				declared.add(registryNameFor(name, entry) ?? name);
			}
		}
	}
};

/**
 * Decides whether a dependency a pull request adds was already declared in its workspace before the pull request:
 * in any member's `dependencies`, `devDependencies`, `optionalDependencies`, or `peerDependencies`, or in the
 * root's catalogs. Names compare by registry name. A `package.json` outside any workspace is its own workspace.
 * `changedPaths` lists every `package.json` the pull request creates or modifies; `diffFor` returns its diff.
 */
export const createReuseClassifier = (
	changedPaths: readonly string[],
	diffFor: (path: string) => Promise<JSONDiff>,
): ((packageJSONPath: string, registryName: string) => Promise<boolean>) => {
	const changed = new Set(changedPaths);
	const beforeStates = new Map<string, Promise<unknown>>();
	const beforeState = (path: string): Promise<unknown> => {
		let state = beforeStates.get(path);
		if (!state) {
			state = (async () => {
				const head = await readJSON(path).catch(() => undefined);
				if (!changed.has(path)) {
					return head;
				}
				// An unreadable diff declares nothing, so its dependencies report as new rather than reused.
				const diff = await diffFor(path).catch(() => undefined);
				return diff ? restoreBefore(head, diff) : undefined;
			})();
			beforeStates.set(path, state);
		}
		return state;
	};

	const declaredInWorkspace = async (
		workspaceRoot: string,
	): Promise<Set<string>> => {
		const rootPath = posix.join(workspaceRoot, "package.json");
		const rootBefore = await beforeState(rootPath);
		const rootHead = await readJSON(rootPath).catch(() => undefined);
		const members = new Set([
			rootPath,
			...(await expandWorkspaces(workspaceRoot, rootHead)),
			...(await expandWorkspaces(workspaceRoot, rootBefore)),
		]);
		const catalogs = catalogsIn(rootBefore);
		const declared = new Set<string>();
		for (const member of members) {
			addDeclarations(declared, await beforeState(member), catalogs);
		}
		addCatalogEntries(declared, catalogs);
		return declared;
	};

	const declaredSets = new Map<string, Promise<Set<string>>>();
	return async (packageJSONPath, registryName) => {
		const workspaceRoot = await findWorkspaceRoot(packageJSONPath);
		const key = workspaceRoot ?? `standalone:${packageJSONPath}`;
		let declared = declaredSets.get(key);
		if (!declared) {
			declared =
				workspaceRoot === undefined
					? beforeState(packageJSONPath).then((packageJSON) => {
							const names = new Set<string>();
							addDeclarations(names, packageJSON, undefined);
							return names;
						})
					: declaredInWorkspace(workspaceRoot);
			declaredSets.set(key, declared);
		}
		return (await declared).has(registryName);
	};
};
