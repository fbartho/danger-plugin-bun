import type { DangerDSLType, JSONDiff } from "danger";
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
	return danger.git.JSONDiffForFile(packageJSONPath);
};

const postNewDependencyReports = (reports: NewDependencyReports): void => {
	const names = Object.keys(reports).sort();
	if (!names.length) {
		return;
	}
	markdown(
		`New dependencies added: ${danger.utils.sentence(names.map(packageLink))}.`,
	);
	for (const name of names) {
		const { registrySummary, bunWhySection, usedIn } = reports[name]!;
		const table = renderRegistryTable(registrySummary, usedIn.sort());
		markdown(bunWhySection ? `${table}\n${bunWhySection}` : table);
	}
};

/**
 * Reports on dependency changes in a pull request.
 * Call it as `schedule(bun())` or `await bun()` in a Dangerfile.
 */
export default async function bun(options: Options = {}): Promise<void> {
	const { modified_files, created_files } = danger.git;
	const changedPaths = [...modified_files, ...created_files].filter((file) =>
		/(^|\/)package\.json$/.test(file),
	);
	const paths = options.pathToPackageJSON
		? [options.pathToPackageJSON]
		: changedPaths;

	const diffs = new Map<string, Promise<JSONDiff>>();
	const diffFor = (path: string): Promise<JSONDiff> => {
		let diff = diffs.get(path);
		if (!diff) {
			diff = packageJSONDiffFor(path);
			diffs.set(path, diff);
		}
		return diff;
	};

	const reports: NewDependencyReports = {};
	const compact: CompactCollector | undefined = options.compact
		? {
				isReused: createReuseClassifier(changedPaths, diffFor),
				reports: {},
				reused: {},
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
