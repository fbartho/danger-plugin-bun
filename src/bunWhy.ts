import * as childProcess from "node:child_process";
import { escapePackageName } from "./registry";

const BUN_WHY_TIMEOUT_MILLISECONDS = 30_000;
const BUN_WHY_CHARACTER_LIMIT = 10_000;

export type BunWhyResult =
	| { status: "ok"; output: string }
	| { status: "bun-missing" }
	| { status: "failed" };

/** Under a Bun runner, `process.execPath` is the running `bun` binary. */
const bunExecutable = (): string =>
	process.versions.bun ? process.execPath : "bun";

/**
 * Runs `bun why --top <packageName>` in `directory`, which holds the `bun.lock` to query.
 * `bun-missing` means no `bun` binary is on the `PATH`.
 */
export const runBunWhy = (
	packageName: string,
	directory = ".",
): Promise<BunWhyResult> =>
	new Promise((resolve) => {
		childProcess.execFile(
			bunExecutable(),
			["why", "--top", "--", packageName],
			{
				cwd: directory,
				timeout: BUN_WHY_TIMEOUT_MILLISECONDS,
				env: { ...process.env, NO_COLOR: "1" },
			},
			(error, stdout) => {
				if (error) {
					resolve(
						(error as NodeJS.ErrnoException).code === "ENOENT"
							? { status: "bun-missing" }
							: { status: "failed" },
					);
					return;
				}
				const output = String(stdout).trimEnd();
				resolve(output ? { status: "ok", output } : { status: "failed" });
			},
		);
	});

/** How a dependent depends on the package, from the prefix `bun why` prints. */
export type BunWhyRelation =
	"dependency" | "dev" | "peer" | "optional" | "optional peer";

/** A package that `bun why --top` lists as depending on the queried package. */
export type BunWhyDependent = { relation: BunWhyRelation } & (
	| { kind: "root" }
	| { kind: "workspace"; name: string }
	| { kind: "package"; name: string; version: string }
);

const HEADER_LINE = /^(\S+)$/;
const DEPENDENT_LINE =
	/^ {2}[├└]─ (?:(dev|peer|optional peer|optional) )?(.+?) \(requires .*\)$/;
/** Bun names a workspace's root package this way; outside a workspace it prints the root's bare name. */
const ROOT_PACKAGE = "the root package";

const splitVersion = (
	spec: string,
): { name: string; version?: string } | undefined => {
	if (/\s/.test(spec)) {
		return undefined;
	}
	const separator = spec.lastIndexOf("@");
	return separator > 0
		? { name: spec.slice(0, separator), version: spec.slice(separator + 1) }
		: { name: spec };
};

const parseDependent = (
	relation: BunWhyRelation,
	spec: string,
): BunWhyDependent | undefined => {
	if (spec === ROOT_PACKAGE) {
		return { relation, kind: "root" };
	}
	const parsed = splitVersion(spec);
	if (!parsed) {
		return undefined;
	}
	const { name, version } = parsed;
	if (version === undefined) {
		return { relation, kind: "root" };
	}
	return version === "workspace"
		? { relation, kind: "workspace", name }
		: { relation, kind: "package", name, version };
};

/**
 * Parses `bun why --top <packageName>` output into the dependents of every installed version of `packageName`.
 * Returns `undefined` for any line it does not recognize, and for output listing no dependent.
 */
export const parseBunWhyTop = (
	packageName: string,
	output: string,
): BunWhyDependent[] | undefined => {
	const dependents: BunWhyDependent[] = [];
	let inBlock = false;
	for (const line of output.split("\n")) {
		if (line === "") {
			inBlock = false;
			continue;
		}
		const dependentMatch = DEPENDENT_LINE.exec(line);
		if (dependentMatch) {
			const dependent =
				inBlock &&
				parseDependent(
					(dependentMatch[1] ?? "dependency") as BunWhyRelation,
					dependentMatch[2] ?? "",
				);
			if (!dependent) {
				return undefined;
			}
			dependents.push(dependent);
			continue;
		}
		const header = HEADER_LINE.test(line) ? splitVersion(line) : undefined;
		if (inBlock || header?.name !== packageName || !header.version) {
			return undefined;
		}
		inBlock = true;
	}
	return dependents.length ? dependents : undefined;
};

/** Wraps `bun why` output in a `<details>` block with a fence longer than any backtick run inside it. */
export const renderBunWhy = (packageName: string, output: string): string => {
	const clipped =
		output.length > BUN_WHY_CHARACTER_LIMIT
			? `${output.slice(0, BUN_WHY_CHARACTER_LIMIT)}\n…`
			: output;
	const longestBacktickRun = Math.max(
		0,
		...(clipped.match(/`+/g) ?? []).map((run) => run.length),
	);
	const fence = "`".repeat(Math.max(3, longestBacktickRun + 1));
	return `
<details>
<summary><code>bun why ${escapePackageName(packageName)}</code> output</summary>

${fence}text
${clipped}
${fence}

</details>
`;
};
