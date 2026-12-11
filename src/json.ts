import { readFile } from "node:fs/promises";

export const readJSON = async (path: string): Promise<unknown> =>
	JSON.parse(await readFile(path, "utf8"));

export const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** `record[key]` when `key` is the record's own property, so a name like `constructor` never reads the prototype. */
export const ownValue = (record: unknown, key: string): unknown =>
	isRecord(record) && Object.hasOwn(record, key) ? record[key] : undefined;

const isDiffValue = (
	node: unknown,
): node is { before: unknown; after: unknown } =>
	isRecord(node) && "before" in node && "after" in node;

/**
 * Rebuilds one side of a JSON value from Danger's `JSONDiffForFile`: `checkout` with every changed value replaced by
 * Danger's `before` or `after`. Danger nests a change one level above the changed leaf, as in
 * `workspaces.catalog` or `catalogs.<name>`, under its parent keys.
 */
export const restoreSide = (
	checkout: unknown,
	diff: unknown,
	side: "before" | "after",
): unknown => {
	if (isDiffValue(diff)) {
		return diff[side] ?? undefined;
	}
	if (!isRecord(diff)) {
		return checkout;
	}
	const restored: Record<string, unknown> = isRecord(checkout)
		? { ...checkout }
		: {};
	for (const [key, change] of Object.entries(diff)) {
		const value = restoreSide(ownValue(restored, key), change, side);
		if (value === undefined) {
			delete restored[key];
		} else {
			// Defined, not assigned, so a `__proto__` key stays an ordinary property.
			Object.defineProperty(restored, key, {
				value,
				enumerable: true,
				writable: true,
				configurable: true,
			});
		}
	}
	return restored;
};

/** Whether Danger's diff shows the file missing at the base: every top-level value is new. */
export const missingAtBase = (diff: unknown): boolean => {
	if (!isRecord(diff)) {
		return false;
	}
	const values = Object.values(diff);
	return (
		values.length > 0 &&
		values.every((value) => isDiffValue(value) && value.before === null)
	);
};
