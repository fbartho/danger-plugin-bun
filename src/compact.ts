import type { DangerDSLType } from "danger";
import { posix } from "node:path";
import { parseBunWhyTop } from "./bunWhy";
import type { BunWhyDependent } from "./bunWhy";
import { isRecord, readJSON } from "./checks";
import type { CompactCollector, CompactReport, Options } from "./checks";
import {
	aliasLink,
	escapeHTML,
	escapePackageName,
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
		const packageJSON = await readJSON(path).catch(() => undefined);
		if (isRecord(packageJSON) && typeof packageJSON.name === "string") {
			adding.workspaces.add(packageJSON.name);
		}
	}
	return adding;
};

const installTreeFor = async (
	report: CompactReport,
): Promise<string | undefined> => {
	if (!report.bunWhy) {
		return undefined;
	}
	const dependents = parseBunWhyTop(report.registryName, report.bunWhy.output);
	if (!dependents) {
		return undefined;
	}
	return installTreeText(
		dependents,
		await addingPackages(report, report.bunWhy.directory),
	);
};

const pathList = (paths: string[]): string =>
	danger.utils.sentence(
		[...paths].sort().map((path) => `<code>${escapeHTML(path)}</code>`),
	);

/**
 * Posts compact mode's output: a Danger call at `level` for each new dependency, its compact table,
 * and one line listing the reused dependencies.
 */
export const postCompactReports = async (
	collector: CompactCollector,
	level: NewDependencyLevel,
): Promise<void> => {
	const newNames = Object.keys(collector.reports).sort();
	for (const name of newNames) {
		const { registryName, addedIn } = collector.reports[name]!;
		DANGER_CALLS[level](
			`${aliasLink(name, registryName)} is new to this workspace, added to ${pathList(addedIn.map(({ path }) => path))}.`,
		);
	}

	for (const name of newNames) {
		const report = collector.reports[name]!;
		report.addedIn.sort((a, b) =>
			a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
		);
		markdown(
			renderCompactTable({
				displayName: name,
				registryName: report.registryName,
				packument: report.packument,
				addedIn: report.addedIn,
				installTree: await installTreeFor(report),
			}),
		);
	}

	const reusedNames = Object.keys(collector.reused).sort();
	if (reusedNames.length) {
		const entries = reusedNames.map((name) => {
			const { registryName, usedIn } = collector.reused[name]!;
			const paths = [...usedIn]
				.sort()
				.map((path) => `<code>${escapeHTML(path)}</code>`);
			return `${aliasLink(name, registryName)} in ${paths.join(", ")}`;
		});
		markdown(`Reused dependencies: ${entries.join("; ")}`);
	}
};
