import * as childProcess from "node:child_process";
import { valid } from "semver";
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

const NAME = String.raw`(?:@[\w.~-]+\/)?[\w.~-]+`;
const VERSION = String.raw`\d[\w.+-]*`;
/** A version block's header: `<name>@<version>`. */
const HEADER_LINE = new RegExp(`^(${NAME})@(${VERSION})$`);
/**
 * A whole dependent line: the branch, an optional relation prefix, then "the root package" (Bun's name for a
 * workspace root), `<name>@<version>`, `<name>@workspace`, or a bare name (the root outside a workspace), then
 * `(requires <range>)`. Bun prints the range as written, spaces included, so it needs only one non-space character.
 */
const DEPENDENT_LINE = new RegExp(
	String.raw`^ {2}([├└])─ (?:(optional peer|optional|dev|peer) )?(?:(the root package)|(${NAME})@(workspace|${VERSION})|(${NAME})) \(requires [^()]*[^()\s][^()]*\)$`,
);

const parseDependent = (
	line: string,
	rootName: string | undefined,
): { dependent: BunWhyDependent; closes: boolean } | undefined => {
	const match = DEPENDENT_LINE.exec(line);
	if (!match) {
		return undefined;
	}
	const [, branch, prefix, rootPackage, name, version, bareName] = match;
	const relation = (prefix ?? "dependency") as BunWhyRelation;
	const closes = branch === "└";
	if (rootPackage !== undefined) {
		return { dependent: { relation, kind: "root" }, closes };
	}
	if (bareName !== undefined) {
		return bareName === rootName
			? { dependent: { relation, kind: "root" }, closes }
			: undefined;
	}
	if (name === undefined || version === undefined) {
		return undefined;
	}
	if (version === "workspace") {
		return { dependent: { relation, kind: "workspace", name }, closes };
	}
	return valid(version)
		? { dependent: { relation, kind: "package", name, version }, closes }
		: undefined;
};

/**
 * Parses `bun why --top <packageName>` output into the dependents of every installed version of `packageName`.
 * `rootName` is the `name` of the root package in the directory `bun why` ran in, which Bun prints bare outside a
 * workspace. Returns `undefined` for output it does not fully recognize: an unknown line or token, a malformed or
 * foreign version header, a version block not closed by `└─`, or no dependent at all.
 */
export const parseBunWhyTop = (
	packageName: string,
	output: string,
	rootName?: string,
): BunWhyDependent[] | undefined => {
	const dependents: BunWhyDependent[] = [];
	// Each version block is a header, `├─` lines, and one closing `└─` line; blank lines separate blocks.
	let state: "header" | "dependents" | "closed" = "header";
	for (const line of output.split("\n")) {
		if (line === "") {
			if (state === "dependents") {
				return undefined;
			}
			if (state === "closed") {
				state = "header";
			}
			continue;
		}
		if (state === "header") {
			const header = HEADER_LINE.exec(line);
			if (header?.[1] !== packageName || !valid(header[2] ?? "")) {
				return undefined;
			}
			state = "dependents";
			continue;
		}
		const parsed =
			state === "dependents" ? parseDependent(line, rootName) : undefined;
		if (!parsed) {
			return undefined;
		}
		dependents.push(parsed.dependent);
		if (parsed.closes) {
			state = "closed";
		}
	}
	return state === "dependents" || !dependents.length ? undefined : dependents;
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
