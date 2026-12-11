import type { DangerDSLType, JSONDiff, JSONDiffValue } from "danger";
import { access, readFile } from "node:fs/promises";
import { posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { lt, valid } from "semver";
import { renderBunWhy, runBunWhy } from "./bunWhy";
import {
	escapePackageName,
	fetchPackument,
	fetchRegistrySummary,
	packageLink,
} from "./registry";
import type { AddedIn, Packument, RegistrySummary } from "./registry";

declare const danger: DangerDSLType;
declare function message(message: string): void;
declare function warn(message: string): void;
declare function fail(message: string): void;

export interface Options {
	/** Checks only this `package.json`; by default every created or modified `package.json` is checked. */
	pathToPackageJSON?: string;
	/** Sent as a bearer token to the registry, for private packages. */
	npmAuthToken?: string;
	/** Registry base URL; `https://registry.npmjs.org` when unset. */
	npmRegistryUrl?: string;

	disableCheckForRelease?: boolean;
	disableCheckForNewDependencies?: boolean;
	disableCheckForLockfileDiff?: boolean;
	disableCheckForTypesInDeps?: boolean;

	/**
	 * Reports a dependency new to the workspace with a short table and a Danger call at `newDependencyLevel`,
	 * and lists dependencies the workspace already declared on one line.
	 */
	compact?: boolean;
	/** The Danger call naming each new dependency in compact mode; `"warn"` when unset. */
	newDependencyLevel?: "message" | "warn" | "fail";
}

/** The `package.json` sections that `bun.lock` records. */
export const LOCKFILE_SECTIONS = [
	"dependencies",
	"devDependencies",
	"optionalDependencies",
	"peerDependencies",
];
/** The `package.json` sections whose additions get a registry table. */
const NEW_DEPENDENCY_SECTIONS = ["dependencies", "devDependencies"];

export const readJSON = async (path: string): Promise<unknown> =>
	JSON.parse(await readFile(path, "utf8"));

export const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const fileExists = async (path: string): Promise<boolean> => {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
};

const declaresWorkspaces = async (
	packageJSONPath: string,
): Promise<boolean> => {
	try {
		const packageJSON = await readJSON(packageJSONPath);
		return isRecord(packageJSON) && packageJSON.workspaces != null;
	} catch {
		return false;
	}
};

const ancestorDirectories = (packageJSONPath: string): string[] => {
	const directories = [];
	let directory = posix.dirname(posix.normalize(packageJSONPath));
	for (;;) {
		directories.push(directory);
		const parent = posix.dirname(directory);
		if (parent === directory) {
			return directories;
		}
		directory = parent;
	}
};

/** The directory of the nearest ancestor `package.json` that declares `workspaces`. */
export const findWorkspaceRoot = async (
	packageJSONPath: string,
): Promise<string | undefined> => {
	for (const directory of ancestorDirectories(packageJSONPath)) {
		if (await declaresWorkspaces(posix.join(directory, "package.json"))) {
			return directory;
		}
	}
	return undefined;
};

/**
 * Finds the `bun.lock` that `bun install` writes for a `package.json`, relative to the repository root:
 * beside the nearest ancestor `package.json` that declares `workspaces`, else the nearest existing `bun.lock`,
 * else the repository root.
 */
export const findLockfilePath = async (
	packageJSONPath: string,
): Promise<string> => {
	const workspaceRoot = await findWorkspaceRoot(packageJSONPath);
	if (workspaceRoot) {
		return posix.join(workspaceRoot, "bun.lock");
	}
	for (const directory of ancestorDirectories(packageJSONPath)) {
		const lockfile = posix.join(directory, "bun.lock");
		if (await fileExists(lockfile)) {
			return lockfile;
		}
	}
	return "bun.lock";
};

/**
 * Danger's `JSONDiffForFile` returns `{}` for a created file, so a created `package.json` is read from the checkout
 * and every value in it is treated as added.
 */
export const packageDiffForCreatedFile = async (
	packageJSONPath: string,
): Promise<JSONDiff> => {
	const packageJSON = await readJSON(packageJSONPath);
	const diff: JSONDiff = {};
	if (!isRecord(packageJSON)) {
		return diff;
	}
	for (const [key, after] of Object.entries(packageJSON)) {
		const value: JSONDiffValue = { before: null, after };
		if (Array.isArray(after)) {
			value.added = after;
			value.removed = [];
		} else if (isRecord(after)) {
			value.added = Object.keys(after);
			value.removed = [];
		}
		diff[key] = value;
	}
	return diff;
};

/** Celebrates a version bump. */
export const checkForRelease = (packageJSONDiff: JSONDiff): void => {
	const before: unknown = packageJSONDiff.version?.before;
	const after: unknown = packageJSONDiff.version?.after;
	if (
		typeof before === "string" &&
		typeof after === "string" &&
		valid(before) &&
		valid(after) &&
		lt(before, after)
	) {
		message(":tada: - congrats on your new release");
	}
};

/** Fails when an `@types/*` package is added to `dependencies`, which installs it for consumers. */
export const checkForTypesInDeps = (packageJSONDiff: JSONDiff): void => {
	const added = (packageJSONDiff.dependencies?.added ?? []) as string[];
	const typePackages = added
		.filter((name) => name.startsWith("@types/"))
		.map(escapePackageName);
	if (typePackages.length) {
		const problem =
			"@types dependencies were added to package.json, as a dependency for others.";
		const suggestion = `You need to move ${danger.utils.sentence(typePackages)} into "devDependencies"?`;
		fail(`${problem}<br/><i>${suggestion}</i>`);
	}
};

/** The `package.json` keys that can hold the catalogs Bun reads. */
const CATALOG_KEYS = ["workspaces", "catalog", "catalogs"];

export interface Catalogs {
	catalog: unknown;
	catalogs: unknown;
}

/**
 * The catalogs Bun reads from a workspace root `package.json`: from `workspaces` when it is an object holding
 * `catalog` or `catalogs`, else from the top level. Bun reads no catalogs without `workspaces`.
 */
export const catalogsIn = (packageJSON: unknown): Catalogs | undefined => {
	if (!isRecord(packageJSON) || packageJSON.workspaces == null) {
		return undefined;
	}
	const { workspaces } = packageJSON;
	const source =
		isRecord(workspaces) &&
		("catalog" in workspaces || "catalogs" in workspaces)
			? workspaces
			: packageJSON;
	return { catalog: source.catalog, catalogs: source.catalogs };
};

/** Whether the diff changes the catalogs Bun reads from this `package.json`. */
const changesCatalogs = async (
	packageJSONPath: string,
	packageJSONDiff: JSONDiff,
): Promise<boolean> => {
	if (!CATALOG_KEYS.some((key) => packageJSONDiff[key])) {
		return false;
	}
	// Keys missing from the diff are unchanged, so the checkout holds both sides.
	const checkout = await readJSON(packageJSONPath).catch(() => undefined);
	const unchanged = isRecord(checkout) ? checkout : {};
	const before: Record<string, unknown> = {};
	const after: Record<string, unknown> = {};
	for (const key of CATALOG_KEYS) {
		const change = packageJSONDiff[key];
		before[key] = change ? change.before : unchanged[key];
		after[key] = change ? change.after : unchanged[key];
	}
	return !isDeepStrictEqual(catalogsIn(before), catalogsIn(after));
};

/** Warns when dependencies change but the workspace's `bun.lock` does not. */
export const checkForLockfileDiff = async (
	packageJSONPath: string,
	packageJSONDiff: JSONDiff,
): Promise<void> => {
	if (
		!LOCKFILE_SECTIONS.some((section) => packageJSONDiff[section]) &&
		!(await changesCatalogs(packageJSONPath, packageJSONDiff))
	) {
		return;
	}
	const lockfilePath = await findLockfilePath(packageJSONPath);
	const { modified_files, created_files } = danger.git;
	if (
		!modified_files.includes(lockfilePath) &&
		!created_files.includes(lockfilePath)
	) {
		const problem = `Changes were made to ${packageJSONPath}, but not to ${lockfilePath}.`;
		const suggestion = "Perhaps you need to run `bun install`?";
		warn(`${problem}<br/><i>${suggestion}</i>`);
	}
};

/** Names added to `dependencies` or `devDependencies`. */
export const findNewDependencies = (packageJSONDiff: JSONDiff): string[] =>
	NEW_DEPENDENCY_SECTIONS.flatMap(
		(section) => (packageJSONDiff[section]?.added ?? []) as string[],
	);

const specifierFor = (packageJSONDiff: JSONDiff, name: string): unknown => {
	for (const section of NEW_DEPENDENCY_SECTIONS) {
		const after: unknown = packageJSONDiff[section]?.after;
		if (isRecord(after) && name in after) {
			return after[name];
		}
	}
	return undefined;
};

/**
 * The entry a `catalog:` or `catalog:<name>` specifier refers to in `catalogs`,
 * or `undefined` when the catalog or the entry is missing.
 * `catalog:` and `catalog:default` refer to both `catalog` and `catalogs.default`.
 */
export const catalogEntryIn = (
	catalogs: Catalogs | undefined,
	name: string,
	specifier: string,
): unknown => {
	const named = isRecord(catalogs?.catalogs) ? catalogs.catalogs : {};
	const catalogName = specifier.slice("catalog:".length) || "default";
	const candidates =
		catalogName === "default"
			? [catalogs?.catalog, named.default]
			: [named[catalogName]];
	for (const catalog of candidates) {
		if (isRecord(catalog) && name in catalog) {
			return catalog[name];
		}
	}
	return undefined;
};

/** The entry a `catalog:` specifier refers to in the workspace root's catalogs; see {@link catalogEntryIn}. */
const catalogEntryFor = async (
	packageJSONPath: string,
	name: string,
	specifier: string,
): Promise<unknown> => {
	const workspaceRoot = await findWorkspaceRoot(packageJSONPath);
	if (!workspaceRoot) {
		return undefined;
	}
	const rootPackageJSON = await readJSON(
		posix.join(workspaceRoot, "package.json"),
	).catch(() => undefined);
	return catalogEntryIn(catalogsIn(rootPackageJSON), name, specifier);
};

/**
 * The registry name to look up for a dependency, or `undefined` for specifiers that don't resolve from the registry:
 * `workspace:`, `file:`, `link:`, git and URL specifiers, and paths.
 * An `npm:` alias resolves to its target package; a missing specifier resolves to `name`.
 * A `catalog:` specifier is passed in as its {@link catalogEntryFor catalog entry}.
 */
export const registryNameFor = (
	name: string,
	specifier: unknown,
): string | undefined => {
	if (typeof specifier !== "string") {
		return name;
	}
	if (specifier.startsWith("npm:")) {
		const target = specifier.slice("npm:".length);
		const versionSeparator = target.lastIndexOf("@");
		return versionSeparator > 0 ? target.slice(0, versionSeparator) : target;
	}
	if (
		/^[a-z][a-z0-9+.-]*:/i.test(specifier) ||
		/^[./~]/.test(specifier) ||
		specifier.includes("/")
	) {
		return undefined;
	}
	return name;
};

/** What the new-dependency report shows for one package. */
export interface NewDependencyReport {
	usedIn: string[];
	registrySummary: RegistrySummary;
	bunWhySection?: string;
}

/** New-dependency reports keyed by package name, shared across every checked `package.json`. */
export type NewDependencyReports = Record<string, NewDependencyReport>;

/** What compact mode shows for a dependency new to its workspace. */
export interface CompactReport {
	registryName: string;
	addedIn: AddedIn[];
	/** Missing when the registry lookup failed. */
	packument?: Packument;
	/** `bun why --top` output, with the directory it ran in. */
	bunWhy?: { directory: string; output: string };
}

/** Compact mode's reports, shared across every checked `package.json`. */
export interface CompactCollector {
	/** Whether the workspace holding `packageJSONPath` declared `registryName` before the pull request. */
	isReused: (packageJSONPath: string, registryName: string) => Promise<boolean>;
	/** Keyed by dependency name. */
	reports: Record<string, CompactReport>;
	/** The `package.json` paths that add each reused dependency, keyed by dependency name. */
	reused: Record<string, { registryName: string; usedIn: string[] }>;
}

interface Registry {
	url?: string;
	authToken?: string;
}

const collectCompact = async (
	packageJSONPath: string,
	name: string,
	registryName: string,
	addedIn: AddedIn,
	collector: CompactCollector,
	registry: Registry,
): Promise<void> => {
	if (await collector.isReused(packageJSONPath, registryName)) {
		const reused = (collector.reused[name] ??= { registryName, usedIn: [] });
		reused.usedIn.push(packageJSONPath);
		return;
	}
	const existing = collector.reports[name];
	if (existing) {
		existing.addedIn.push(addedIn);
		return;
	}
	const report: CompactReport = { registryName, addedIn: [addedIn] };
	collector.reports[name] = report;

	report.packument = await fetchPackument(registryName, registry);
	if (!report.packument) {
		warn(`Could not get info from npm on ${packageLink(registryName)}`);
	}

	const directory = posix.dirname(await findLockfilePath(packageJSONPath));
	const bunWhy = await runBunWhy(registryName, directory);
	if (bunWhy.status === "ok") {
		report.bunWhy = { directory, output: bunWhy.output };
	} else if (bunWhy.status === "failed") {
		warn(
			`Could not get info from <code>bun why</code> on ${packageLink(registryName)}`,
		);
	}
};

/**
 * Collects registry and `bun why` details for each new dependency into `reports`,
 * or into `compact` in compact mode.
 */
export const checkForNewDependencies = async (
	packageJSONPath: string,
	packageJSONDiff: JSONDiff,
	reports: NewDependencyReports,
	registryURL?: string,
	registryAuthToken?: string,
	compact?: CompactCollector,
): Promise<void> => {
	for (const name of findNewDependencies(packageJSONDiff)) {
		const specifier = specifierFor(packageJSONDiff, name);
		const isCatalog =
			typeof specifier === "string" && specifier.startsWith("catalog:");
		const catalogEntry = isCatalog
			? await catalogEntryFor(packageJSONPath, name, specifier)
			: undefined;
		// A catalog entry that can't be found falls back to the dependency's own name.
		const registryName = registryNameFor(
			name,
			isCatalog ? catalogEntry : specifier,
		);
		if (!registryName) {
			continue;
		}
		if (compact) {
			await collectCompact(
				packageJSONPath,
				name,
				registryName,
				{
					path: packageJSONPath,
					specifier: typeof specifier === "string" ? specifier : undefined,
					catalogEntry:
						typeof catalogEntry === "string" ? catalogEntry : undefined,
				},
				compact,
				{ url: registryURL, authToken: registryAuthToken },
			);
			continue;
		}
		const existing = reports[name];
		if (existing) {
			existing.usedIn.push(packageJSONPath);
			continue;
		}
		const report: NewDependencyReport = {
			usedIn: [packageJSONPath],
			// Posted as-is when the registry lookup fails.
			registrySummary: { rows: [[]], readmeSection: "`[no-data-present]`" },
		};
		reports[name] = report;

		const summary = await fetchRegistrySummary(name, registryName, {
			url: registryURL,
			authToken: registryAuthToken,
		});
		if (summary) {
			report.registrySummary = summary;
		} else {
			warn(`Could not get info from npm on ${packageLink(registryName)}`);
		}

		const lockfileDirectory = posix.dirname(
			await findLockfilePath(packageJSONPath),
		);
		// `bun why` matches lockfile package names, so an alias is queried by its target.
		const bunWhy = await runBunWhy(registryName, lockfileDirectory);
		if (bunWhy.status === "ok") {
			report.bunWhySection = renderBunWhy(registryName, bunWhy.output);
		} else if (bunWhy.status === "failed") {
			warn(
				`Could not get info from <code>bun why</code> on ${packageLink(registryName)}`,
			);
		}
	}
};

/** Runs the checks `options` leaves enabled against one `package.json` diff. */
export async function checkPackageDiff(
	packageJSONPath: string,
	packageJSONDiff: JSONDiff,
	reports: NewDependencyReports,
	options: Options,
	compact?: CompactCollector,
): Promise<void> {
	if (!options.disableCheckForRelease) {
		checkForRelease(packageJSONDiff);
	}
	if (!options.disableCheckForLockfileDiff) {
		await checkForLockfileDiff(packageJSONPath, packageJSONDiff);
	}
	if (!options.disableCheckForTypesInDeps) {
		checkForTypesInDeps(packageJSONDiff);
	}
	if (!options.disableCheckForNewDependencies) {
		await checkForNewDependencies(
			packageJSONPath,
			packageJSONDiff,
			reports,
			options.npmRegistryUrl,
			options.npmAuthToken,
			compact,
		);
	}
}
