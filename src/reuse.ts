import type { JSONDiff } from "danger";
import { glob } from "node:fs/promises";
import { posix, resolve, sep } from "node:path";
import {
	catalogEntryIn,
	catalogsIn,
	findWorkspaceRoot,
	LOCKFILE_SECTIONS,
	registryNameFor,
} from "./checks";
import type { Catalogs } from "./checks";
import { isRecord, readJSON, restoreSide } from "./json";

export const workspacePatterns = (packageJSON: unknown): string[] => {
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

const normalizePattern = (pattern: string): string =>
	pattern.replace(/^(\.\/)+/, "").replace(/\/+$/, "");

const expandBraces = (pattern: string): string[] => {
	const brace = /\{([^{}]*)\}/.exec(pattern);
	if (!brace) {
		return [pattern];
	}
	const before = pattern.slice(0, brace.index);
	const after = pattern.slice(brace.index + brace[0].length);
	return (brace[1] ?? "")
		.split(",")
		.flatMap((option) => expandBraces(`${before}${option}${after}`));
};

const segmentMatches = (pattern: string, segment: string): boolean =>
	new RegExp(
		`^${pattern
			.replace(/[.+^$()|\\]/g, "\\$&")
			.replace(/\[!/g, "[^")
			.replace(/\*/g, "[^/]*")
			.replace(/\?/g, "[^/]")}$`,
	).test(segment);

const segmentsMatch = (pattern: string[], path: string[]): boolean => {
	const [first, ...rest] = pattern;
	if (first === undefined) {
		return !path.length;
	}
	if (first === "**") {
		return (
			path.some((_, index) => segmentsMatch(rest, path.slice(index))) ||
			segmentsMatch(rest, [])
		);
	}
	const [segment, ...remaining] = path;
	return (
		segment !== undefined &&
		segmentMatches(first, segment) &&
		segmentsMatch(rest, remaining)
	);
};

const matchesAny = (directory: string, patterns: string[]): boolean =>
	patterns.some((pattern) =>
		expandBraces(normalizePattern(pattern)).some((expanded) =>
			segmentsMatch(expanded.split("/"), directory.split("/")),
		),
	);

/**
 * Whether `directory`, relative to the workspace root, is a member under `patterns`: a pattern matches it and no `!`
 * pattern does. The root itself (`""`) is always a member.
 */
export const isWorkspaceMember = (
	directory: string,
	patterns: readonly string[],
): boolean =>
	directory === "" ||
	(matchesAny(
		directory,
		patterns.filter((pattern) => !pattern.startsWith("!")),
	) &&
		!matchesAny(
			directory,
			patterns
				.filter((pattern) => pattern.startsWith("!"))
				.map((pattern) => pattern.slice(1)),
		));

const memberDirectory = (workspaceRoot: string, packageJSONPath: string) =>
	posix.relative(workspaceRoot, posix.dirname(packageJSONPath));

/** The `package.json` files in the checkout that `patterns` can match; {@link isWorkspaceMember} decides membership. */
const candidatePackageJSONs = async (
	workspaceRoot: string,
	patterns: string[],
): Promise<string[]> => {
	const included = patterns.filter((pattern) => !pattern.startsWith("!"));
	if (!included.length) {
		return [];
	}
	const matches = [];
	for await (const match of glob(
		included.map((pattern) =>
			posix.join(normalizePattern(pattern), "package.json"),
		),
		{
			cwd: resolve(workspaceRoot),
			exclude: (path) =>
				posix.basename(path.split(sep).join("/")) === "node_modules",
		},
	)) {
		matches.push(posix.join(workspaceRoot, match.split(sep).join("/")));
	}
	return matches;
};

/**
 * The `package.json` paths of the workspace members `packageJSON`'s `workspaces` patterns select under
 * `workspaceRoot`, among the checkout's files and `extraPaths`. Paths are relative to the repository root.
 */
export const expandWorkspaces = async (
	workspaceRoot: string,
	packageJSON: unknown,
	extraPaths: Iterable<string> = [],
): Promise<string[]> => {
	const patterns = workspacePatterns(packageJSON);
	const candidates = new Set([
		...(await candidatePackageJSONs(workspaceRoot, patterns)),
		...extraPaths,
	]);
	return [...candidates]
		.filter((path) => {
			const directory = memberDirectory(workspaceRoot, path);
			return (
				directory !== "" &&
				!directory.startsWith("..") &&
				isWorkspaceMember(directory, patterns)
			);
		})
		.sort();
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

/** The pull request's `package.json` changes that the before-state reads. */
export interface ManifestChanges {
	/** Every `package.json` the pull request creates or modifies. */
	changedPaths: readonly string[];
	diffFor: (path: string) => Promise<JSONDiff>;
	/** The base contents of `package.json` paths missing from the checkout: deleted, or renamed away. */
	baseOnlyManifests: () => Promise<ReadonlyMap<string, unknown>>;
}

/**
 * Decides whether a dependency a pull request adds was already declared in its workspace before the pull request:
 * in any member's `dependencies`, `devDependencies`, `optionalDependencies`, or `peerDependencies`, or in the
 * root's catalogs. Members are those the root's `workspaces` patterns select before the pull request. Names compare
 * by registry name. A `package.json` outside a workspace, or one the patterns exclude, is its own workspace.
 */
export const createReuseClassifier = ({
	changedPaths,
	diffFor,
	baseOnlyManifests,
}: ManifestChanges): ((
	packageJSONPath: string,
	registryName: string,
) => Promise<boolean>) => {
	const changed = new Set(changedPaths);
	const beforeStates = new Map<string, Promise<unknown>>();
	const beforeState = (path: string): Promise<unknown> => {
		let state = beforeStates.get(path);
		if (!state) {
			state = (async () => {
				const baseOnly = await baseOnlyManifests();
				if (baseOnly.has(path)) {
					return baseOnly.get(path);
				}
				const head = await readJSON(path).catch(() => undefined);
				if (!changed.has(path)) {
					return head;
				}
				// An unreadable diff declares nothing, so its dependencies report as new rather than reused.
				const diff = await diffFor(path).catch(() => undefined);
				return diff ? restoreSide(head, diff, "before") : undefined;
			})();
			beforeStates.set(path, state);
		}
		return state;
	};

	const declaredIn = async (
		packageJSONPaths: string[],
		catalogs?: Catalogs,
	) => {
		const declared = new Set<string>();
		for (const path of packageJSONPaths) {
			addDeclarations(declared, await beforeState(path), catalogs);
		}
		addCatalogEntries(declared, catalogs);
		return declared;
	};

	const declaredInWorkspace = async (
		workspaceRoot: string,
	): Promise<Set<string>> => {
		const rootPath = posix.join(workspaceRoot, "package.json");
		const rootBefore = await beforeState(rootPath);
		const members = await expandWorkspaces(
			workspaceRoot,
			rootBefore,
			(await baseOnlyManifests()).keys(),
		);
		return declaredIn([rootPath, ...members], catalogsIn(rootBefore));
	};

	/** The workspace root whose members include `packageJSONPath`, or `undefined` when none does. */
	const memberOf = async (
		packageJSONPath: string,
	): Promise<string | undefined> => {
		const workspaceRoot = await findWorkspaceRoot(packageJSONPath);
		if (workspaceRoot === undefined) {
			return undefined;
		}
		const rootHead = await readJSON(
			posix.join(workspaceRoot, "package.json"),
		).catch(() => undefined);
		return isWorkspaceMember(
			memberDirectory(workspaceRoot, packageJSONPath),
			workspacePatterns(rootHead),
		)
			? workspaceRoot
			: undefined;
	};

	const declaredSets = new Map<string, Promise<Set<string>>>();
	return async (packageJSONPath, registryName) => {
		const workspaceRoot = await memberOf(packageJSONPath);
		const key = workspaceRoot ?? `standalone:${packageJSONPath}`;
		let declared = declaredSets.get(key);
		if (!declared) {
			declared =
				workspaceRoot === undefined
					? declaredIn([packageJSONPath])
					: declaredInWorkspace(workspaceRoot);
			declaredSets.set(key, declared);
		}
		return (await declared).has(registryName);
	};
};
