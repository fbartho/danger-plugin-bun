import type { DangerDSLType, JSONDiff } from "danger";
import { checkPackageDiff, packageDiffForCreatedFile } from "./checks";
import type { NewDependencyReports, Options } from "./checks";
import { packageLink, renderRegistryTable } from "./registry";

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
	const paths = options.pathToPackageJSON
		? [options.pathToPackageJSON]
		: [...modified_files, ...created_files].filter((file) =>
				/(^|\/)package\.json$/.test(file),
			);

	const reports: NewDependencyReports = {};
	const results = await Promise.allSettled(
		paths.map(async (path) =>
			checkPackageDiff(path, await packageJSONDiffFor(path), reports, options),
		),
	);
	postNewDependencyReports(reports);
	const failure = results.find((result) => result.status === "rejected");
	if (failure) {
		throw failure.reason;
	}
}
