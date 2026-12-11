import type { DangerDSLType, JSONDiff } from "danger";
import { readFile } from "node:fs/promises";
import { missingAtBase } from "./json";

export type StructuredDiff = NonNullable<
	Awaited<ReturnType<DangerDSLType["git"]["structuredDiffForFile"]>>
>;

/**
 * Rebuilds a file's base content from its head content and its diff hunks, or returns `undefined` when the hunks do
 * not fit `head`. A deleted file's head is `""`.
 */
export const reverseApply = (
	head: string,
	chunks: StructuredDiff["chunks"],
): string | undefined => {
	const headLines = head.split("\n");
	const base: string[] = [];
	let next = 0;
	for (const chunk of chunks) {
		// A hunk adding no lines starts after line `newStart`; any other starts at it.
		const start = chunk.newLines === 0 ? chunk.newStart : chunk.newStart - 1;
		if (start < next || start > headLines.length) {
			return undefined;
		}
		base.push(...headLines.slice(next, start));
		next = start;
		for (const change of chunk.changes) {
			// parse-diff repeats the previous change's type for a "\ No newline at end of file" marker.
			if (change.content.startsWith("\\")) {
				continue;
			}
			const line = change.content.slice(1);
			if (change.type === "del") {
				base.push(line);
				continue;
			}
			if (headLines[next] !== line) {
				return undefined;
			}
			if (change.type === "normal") {
				base.push(line);
			}
			next += 1;
		}
	}
	base.push(...headLines.slice(next));
	return base.join("\n");
};

const parseJSON = (text: string | undefined): unknown => {
	if (text === undefined) {
		return undefined;
	}
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
};

/** What {@link loadBaseOnlyManifests} reads from Danger. */
export interface BaseManifestSource {
	/** `package.json` paths the pull request deletes. */
	deletedPaths: readonly string[];
	/** `package.json` paths the pull request modifies, which include a renamed file's new path. */
	modifiedPaths: readonly string[];
	diffFor: (path: string) => Promise<JSONDiff>;
	structuredDiffFor: (path: string) => Promise<StructuredDiff | null>;
}

/**
 * The base contents of `package.json` files missing from the checkout, keyed by their base path: each deleted one,
 * and each one renamed away. Danger reports a rename under its new path only, with a diff against an empty base, so
 * a modified file whose diff shows it missing at the base is checked for a rename. Contents come from the diff
 * hunks alone, because Danger's local platform never settles a content read for a file missing at one side; a file
 * whose base cannot be rebuilt is left out.
 */
export const loadBaseOnlyManifests = async ({
	deletedPaths,
	modifiedPaths,
	diffFor,
	structuredDiffFor,
}: BaseManifestSource): Promise<Map<string, unknown>> => {
	const manifests = new Map<string, unknown>();
	const structuredDiff = (path: string) =>
		structuredDiffFor(path).catch(() => null);

	for (const path of deletedPaths) {
		const diff = await structuredDiff(path);
		const base = diff && parseJSON(reverseApply("", diff.chunks));
		if (base !== undefined && base !== null) {
			manifests.set(diff?.fromPath ?? path, base);
		}
	}

	for (const path of modifiedPaths) {
		const jsonDiff = await diffFor(path).catch(() => undefined);
		if (!missingAtBase(jsonDiff)) {
			continue;
		}
		const diff = await structuredDiff(path);
		if (!diff?.fromPath || diff.fromPath === path) {
			continue;
		}
		const head = await readFile(path, "utf8").catch(() => undefined);
		const base =
			head === undefined
				? undefined
				: parseJSON(reverseApply(head, diff.chunks));
		if (base !== undefined && base !== null) {
			manifests.set(diff.fromPath, base);
		}
	}
	return manifests;
};
