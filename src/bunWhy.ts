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
