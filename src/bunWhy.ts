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

const DEPENDENT_LINE =
	/^ {2}([├└])─ (?:(dev|peer|optional peer|optional) )?(.+?) \(requires .*\)$/;
const PACKAGE_NAME = /^(?:@[\w.~-]+\/)?[\w.~-]+$/;
/** Bun names a workspace's root package this way; outside a workspace it prints the root's bare name. */
const ROOT_PACKAGE = "the root package";

/** `name@version`, where the version is semver or `workspace`, or `undefined` for any other token. */
const splitVersion = (
	token: string,
): { name: string; version: string } | undefined => {
	const separator = token.lastIndexOf("@");
	const name = token.slice(0, separator);
	const version = token.slice(separator + 1);
	return separator > 0 &&
		PACKAGE_NAME.test(name) &&
		(version === "workspace" || valid(version))
		? { name, version }
		: undefined;
};

const parseDependent = (
	relation: BunWhyRelation,
	token: string,
	rootName: string | undefined,
): BunWhyDependent | undefined => {
	if (token === ROOT_PACKAGE || token === rootName) {
		return { relation, kind: "root" };
	}
	const parsed = splitVersion(token);
	if (!parsed) {
		return undefined;
	}
	const { name, version } = parsed;
	return version === "workspace"
		? { relation, kind: "workspace", name }
		: { relation, kind: "package", name, version };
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
			const header = splitVersion(line);
			if (header?.name !== packageName || header.version === "workspace") {
				return undefined;
			}
			state = "dependents";
			continue;
		}
		const match = DEPENDENT_LINE.exec(line);
		const dependent =
			state === "dependents" && match
				? parseDependent(
						(match[2] ?? "dependency") as BunWhyRelation,
						match[3] ?? "",
						rootName,
					)
				: undefined;
		if (!dependent) {
			return undefined;
		}
		dependents.push(dependent);
		if (match?.[1] === "└") {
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
