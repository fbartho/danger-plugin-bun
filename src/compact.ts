import type { DangerDSLType } from "danger";
import { posix } from "node:path";
import { parseBunWhyTop } from "./bunWhy";
import type { BunWhyDependent } from "./bunWhy";
import type { CompactCollector, CompactReport, Options } from "./checks";
import { isRecord, readJSON } from "./json";
import {
	escapeHTML,
	escapePackageName,
	packageLink,
	renderCompactTable,
} from "./registry";

declare const danger: DangerDSLType;
declare function message(message: string): void;
declare function warn(message: string): void;
declare function fail(message: string): void;
declare function markdown(message: string): void;

export type NewDependencyLevel = NonNullable<Options["newDependencyLevel"]>;

const DANGER_CALLS: Record<NewDependencyLevel, (text: string) => void> = {
	message: (text) => message(text),
	warn: (text) => warn(text),
	fail: (text) => fail(text),
};

/** The dependents `bun why` lists for the `package.json` files that add the package in this pull request. */
export interface AddingPackages {
	/** Whether the root package of the directory `bun why` ran in adds it. */
	root: boolean;
	/** The `name` of each workspace member that adds it. */
	workspaces: ReadonlySet<string>;
}

const isAddingPackage = (
	dependent: BunWhyDependent,
	adding: AddingPackages,
): boolean =>
	dependent.kind === "root"
		? adding.root
		: dependent.kind === "workspace" && adding.workspaces.has(dependent.name);

const dependentLabel = (dependent: BunWhyDependent): string => {
	switch (dependent.kind) {
		case "root":
			return "the root package";
		case "workspace":
			return `<code>${escapePackageName(`${dependent.name}@workspace`)}</code>`;
		case "package":
			return `<code>${escapePackageName(`${dependent.name}@${dependent.version}`)}</code>`;
	}
};

/**
 * Condenses `bun why` dependents into where the install tree already holds the package, ignoring the packages
 * that add it in this pull request. An optional peer does not install the package, so it is ignored too.
 */
export const installTreeText = (
	dependents: readonly BunWhyDependent[],
	adding: AddingPackages,
): string => {
	const labels = [
		...new Set(
			dependents
				.filter(
					(dependent) =>
						dependent.relation !== "optional peer" &&
						!isAddingPackage(dependent, adding),
				)
				.map(dependentLabel),
		),
	];
	if (!labels.length) {
		return "new to the install tree";
	}
	const named =
		labels.length > 2
			? [...labels.slice(0, 2), `${labels.length - 2} more`]
			: labels;
	return `already present via ${danger.utils.sentence(named)}`;
};

const packageNameAt = async (path: string): Promise<string | undefined> => {
	const packageJSON = await readJSON(path).catch(() => undefined);
	return isRecord(packageJSON) && typeof packageJSON.name === "string"
		? packageJSON.name
		: undefined;
};

const addingPackages = async (
	report: CompactReport,
	directory: string,
): Promise<AddingPackages> => {
	const adding = { root: false, workspaces: new Set<string>() };
	for (const { path } of report.addedIn) {
		if (posix.dirname(path) === directory) {
			adding.root = true;
			continue;
		}
		const name = await packageNameAt(path);
		if (name !== undefined) {
			adding.workspaces.add(name);
		}
	}
	return adding;
};

const installTreeFor = async (
	registryName: string,
	report: CompactReport,
): Promise<string | undefined> => {
	if (!report.bunWhy) {
		return undefined;
	}
	const { directory, output } = report.bunWhy;
	const dependents = parseBunWhyTop(
		registryName,
		output,
		await packageNameAt(posix.join(directory, "package.json")),
	);
	if (!dependents) {
		return undefined;
	}
	return installTreeText(dependents, await addingPackages(report, directory));
};

const byCodeUnit = (a: string, b: string): number =>
	a < b ? -1 : a > b ? 1 : 0;

const pathList = (paths: string[]): string =>
	danger.utils.sentence(
		[...paths].sort().map((path) => `<code>${escapeHTML(path)}</code>`),
	);

/**
 * Posts compact mode's output: a Danger call at `level` for each new registry package, its compact table,
 * and one line listing the reused ones.
 */
export const postCompactReports = async (
	collector: CompactCollector,
	level: NewDependencyLevel,
): Promise<void> => {
	const reports = [...collector.reports].sort(([a], [b]) => byCodeUnit(a, b));
	for (const [registryName, { addedIn }] of reports) {
		DANGER_CALLS[level](
			`${packageLink(registryName)} is new to this workspace, added to ${pathList(addedIn.map(({ path }) => path))}.`,
		);
	}

	for (const [registryName, report] of reports) {
		report.addedIn.sort((a, b) => byCodeUnit(a.path, b.path));
		markdown(
			renderCompactTable({
				registryName,
				packument: report.packument,
				addedIn: report.addedIn,
				installTree: await installTreeFor(registryName, report),
			}),
		);
	}

	const reused = [...collector.reused].sort(([a], [b]) => byCodeUnit(a, b));
	if (reused.length) {
		const entries = reused.map(([registryName, usedIn]) => {
			const paths = [...usedIn]
				.sort()
				.map((path) => `<code>${escapeHTML(path)}</code>`);
			return `${packageLink(registryName)} in ${paths.join(", ")}`;
		});
		markdown(`Reused dependencies: ${entries.join("; ")}`);
	}
};
