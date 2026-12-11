import type { DangerDSLType, JSONDiff, JSONDiffValue } from "danger";
import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { isRecord, missingAtBase, ownValue } from "./json";

export type StructuredDiff = NonNullable<
	Awaited<ReturnType<DangerDSLType["git"]["structuredDiffForFile"]>>
>;

/** A line without its trailing `\r`: git's hunks hold LF lines while a `core.autocrlf` checkout holds CRLF. */
const withoutCR = (line: string | undefined): string | undefined =>
	line?.endsWith("\r") ? line.slice(0, -1) : line;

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
			if (withoutCR(headLines[next]) !== withoutCR(line)) {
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

/** Danger's `structuredDiffForFile`, settling `null` when it fails. */
export type StructuredDiffSource = (
	path: string,
) => Promise<StructuredDiff | null>;

/**
 * A rename, as a structured diff whose base path differs from the file's path. Danger's local platform prefixes every
 * base path with its diff command's arguments, so there every modified file reads as renamed.
 */
const isRenamed = (path: string, diff: StructuredDiff | null): boolean =>
	diff?.fromPath !== undefined && diff.fromPath !== path;

const baseOf = async (
	path: string,
	diff: StructuredDiff,
): Promise<{ head: unknown; base: unknown } | undefined> => {
	const headText = await readFile(path, "utf8").catch(() => undefined);
	if (headText === undefined) {
		return undefined;
	}
	return {
		head: parseJSON(headText),
		base: parseJSON(reverseApply(headText, diff.chunks)),
	};
};

/** The containers Danger diffs by key or element, with a missing side as an empty container of the other's kind. */
const addedAndRemoved = (
	before: unknown,
	after: unknown,
): { added: unknown[]; removed: unknown[] } | undefined => {
	if (Array.isArray(before ?? after) && Array.isArray(after ?? before)) {
		const beforeItems = (before ?? []) as unknown[];
		const afterItems = (after ?? []) as unknown[];
		return {
			added: afterItems.filter((item) => !beforeItems.includes(item)),
			removed: beforeItems.filter((item) => !afterItems.includes(item)),
		};
	}
	if (isRecord(before ?? after) && isRecord(after ?? before)) {
		const beforeKeys = Object.keys(before ?? {});
		const afterKeys = Object.keys(after ?? {});
		return {
			added: afterKeys.filter((key) => !beforeKeys.includes(key)),
			removed: beforeKeys.filter((key) => !afterKeys.includes(key)),
		};
	}
	return undefined;
};

/** A diff of two `package.json` values in Danger's `JSONDiff` shape, one entry per changed top-level key. */
export const jsonDiffOf = (before: unknown, after: unknown): JSONDiff => {
	const diff: JSONDiff = {};
	const keys = new Set([
		...Object.keys(isRecord(before) ? before : {}),
		...Object.keys(isRecord(after) ? after : {}),
	]);
	for (const key of keys) {
		const beforeValue = ownValue(before, key);
		const afterValue = ownValue(after, key);
		if (isDeepStrictEqual(beforeValue, afterValue)) {
			continue;
		}
		const value: JSONDiffValue = {
			before: beforeValue ?? null,
			after: afterValue ?? null,
			...addedAndRemoved(beforeValue, afterValue),
		};
		// Defined, not assigned, so a `__proto__` key stays an ordinary property.
		Object.defineProperty(diff, key, {
			value,
			enumerable: true,
			writable: true,
			configurable: true,
		});
	}
	return diff;
};

/**
 * The diff of a renamed `package.json`, from its hunks and the checkout. When the hunks cannot rebuild the base, the
 * diff is `fallback`, or without one, a diff from an empty base, so every dependency reads as added.
 */
const renamedFileDiff = async (
	path: string,
	diff: StructuredDiff,
	fallback?: JSONDiff,
): Promise<JSONDiff> => {
	const contents = await baseOf(path, diff);
	if (!contents || contents.head === undefined) {
		return fallback ?? {};
	}
	if (contents.base === undefined) {
		return fallback ?? jsonDiffOf({}, contents.head);
	}
	return jsonDiffOf(contents.base, contents.head);
};

/**
 * The diff of a modified `package.json`. Danger's `JSONDiffForFile` reads a renamed file at its new path in the base,
 * which never settles on Danger's local platform and reads as empty on GitHub, so a rename's diff comes from its
 * hunks instead: one `structuredDiffForFile` reports with a different base path, or one whose `JSONDiffForFile`
 * shows it missing at the base. GitHub omits a large file's hunks, so a diff without hunks counts as a rename only
 * when Danger read the file as absent at the base: every top-level key of the checkout's file is new.
 */
export const modifiedFileDiff = async (
	path: string,
	structuredDiffFor: StructuredDiffSource,
	jsonDiffFor: (path: string) => Promise<JSONDiff>,
): Promise<JSONDiff> => {
	const structured = await structuredDiffFor(path);
	if (structured && isRenamed(path, structured)) {
		return renamedFileDiff(path, structured);
	}
	const diff = await jsonDiffFor(path);
	if (!structured || !missingAtBase(diff)) {
		return diff;
	}
	if (!structured.chunks.length && !(await absentAtBase(path, diff))) {
		return diff;
	}
	return renamedFileDiff(path, structured, diff);
};

const absentAtBase = async (path: string, diff: JSONDiff): Promise<boolean> => {
	const head = parseJSON(await readFile(path, "utf8").catch(() => undefined));
	return (
		isRecord(head) &&
		Object.keys(head).every((key) => ownValue(diff, key) !== undefined)
	);
};

/** What {@link loadBaseOnlyManifests} reads from Danger. */
export interface BaseManifestSource {
	/** `package.json` paths the pull request deletes. */
	deletedPaths: readonly string[];
	/** `package.json` paths the pull request modifies, which include a renamed file's new path. */
	modifiedPaths: readonly string[];
	structuredDiffFor: StructuredDiffSource;
}

/**
 * The base contents of `package.json` files missing from the checkout, keyed by their base path: each deleted one,
 * and each one renamed away whose structured diff names its base path. Contents come from the diff hunks alone,
 * because Danger's local platform never settles a content read for a file missing at one side; a file whose base
 * cannot be rebuilt is left out.
 */
export const loadBaseOnlyManifests = async ({
	deletedPaths,
	modifiedPaths,
	structuredDiffFor,
}: BaseManifestSource): Promise<Map<string, unknown>> => {
	const manifests = new Map<string, unknown>();

	for (const path of deletedPaths) {
		const diff = await structuredDiffFor(path);
		const base = diff && parseJSON(reverseApply("", diff.chunks));
		if (base !== undefined && base !== null) {
			manifests.set(diff?.fromPath ?? path, base);
		}
	}

	for (const path of modifiedPaths) {
		const diff = await structuredDiffFor(path);
		if (!diff?.fromPath || !isRenamed(path, diff)) {
			continue;
		}
		const base = (await baseOf(path, diff))?.base;
		if (base !== undefined && base !== null) {
			manifests.set(diff.fromPath, base);
		}
	}
	return manifests;
};
