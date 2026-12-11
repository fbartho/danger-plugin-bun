import type { DangerDSLType, JSONDiff } from "danger";
import { loadBaseOnlyManifests, modifiedFileDiff } from "./baseManifests";
import type { StructuredDiff, StructuredDiffSource } from "./baseManifests";
import { checkPackageDiff, packageDiffForCreatedFile } from "./checks";
import type { CompactCollector, NewDependencyReports, Options } from "./checks";
import { postCompactReports } from "./compact";
import { packageLink, renderRegistryTable } from "./registry";
import { createReuseClassifier } from "./reuse";

export type { Options } from "./checks";
export {
	checkForLockfileDiff,
	checkForRelease,
	checkForTypesInDeps,
	findNewDependencies,
} from "./checks";

declare const danger: DangerDSLType;
declare function markdown(message: string): void;

const packageJSONDiffFor = async (
	packageJSONPath: string,
	structuredDiffFor: StructuredDiffSource,
): Promise<JSONDiff> => {
	if (danger.git.created_files.includes(packageJSONPath)) {
		try {
			return await packageDiffForCreatedFile(packageJSONPath);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
				throw error;
			}
		}
	}
	return modifiedFileDiff(packageJSONPath, structuredDiffFor, (path) =>
		danger.git.JSONDiffForFile(path),
	);
};

const postNewDependencyReports = (reports: NewDependencyReports): void => {
	const entries = [...reports].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	if (!entries.length) {
		return;
	}
	markdown(
		`New dependencies added: ${danger.utils.sentence(entries.map(([name]) => packageLink(name)))}.`,
	);
	for (const [, { registrySummary, bunWhySection, usedIn }] of entries) {
		const table = renderRegistryTable(registrySummary, usedIn.sort());
		markdown(bunWhySection ? `${table}\n${bunWhySection}` : table);
	}
};

const isPackageJSON = (file: string): boolean =>
	/(^|\/)package\.json$/.test(file);

/**
 * Reports on dependency changes in a pull request.
 * Call it as `schedule(bun())` or `await bun()` in a Dangerfile.
 */
export default async function bun(options: Options = {}): Promise<void> {
	const { modified_files, created_files } = danger.git;
	const changedPaths = [...modified_files, ...created_files].filter(
		isPackageJSON,
	);
	const paths = options.pathToPackageJSON
		? [options.pathToPackageJSON]
		: changedPaths;

	const structuredDiffs = new Map<string, Promise<StructuredDiff | null>>();
	const structuredDiffFor: StructuredDiffSource = (path) => {
		let diff = structuredDiffs.get(path);
		if (!diff) {
			diff = danger.git.structuredDiffForFile(path).catch(() => null);
			structuredDiffs.set(path, diff);
		}
		return diff;
	};

	const diffs = new Map<string, Promise<JSONDiff>>();
	const diffFor = (path: string): Promise<JSONDiff> => {
		let diff = diffs.get(path);
		if (!diff) {
			diff = packageJSONDiffFor(path, structuredDiffFor);
			diffs.set(path, diff);
		}
		return diff;
	};

	let baseOnly: Promise<Map<string, unknown>> | undefined;
	const baseOnlyManifests = () =>
		(baseOnly ??= loadBaseOnlyManifests({
			deletedPaths: danger.git.deleted_files.filter(isPackageJSON),
			modifiedPaths: modified_files.filter(isPackageJSON),
			structuredDiffFor,
		}));

	const reports: NewDependencyReports = new Map();
	const compact: CompactCollector | undefined = options.compact
		? {
				isReused: createReuseClassifier({
					changedPaths,
					diffFor,
					baseOnlyManifests,
				}),
				reports: new Map(),
				reused: new Map(),
			}
		: undefined;
	const results = await Promise.allSettled(
		paths.map(async (path) =>
			checkPackageDiff(path, await diffFor(path), reports, options, compact),
		),
	);
	if (compact) {
		await postCompactReports(compact, options.newDependencyLevel ?? "warn");
	} else {
		postNewDependencyReports(reports);
	}
	const failure = results.find((result) => result.status === "rejected");
	if (failure) {
		throw failure.reason;
	}
}
