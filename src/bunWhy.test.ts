import { afterEach, describe, expect, it } from "bun:test";
import { runBunWhy, renderBunWhy } from "./bunWhy";
import {
	mockExecFile,
	type ExecFileResponder,
} from "./test-support/dangerGlobals";

let execFile: ReturnType<typeof mockExecFile> | undefined;

afterEach(() => {
	execFile?.mockRestore();
	execFile = undefined;
});

const respond = (responder: ExecFileResponder) => {
	execFile = mockExecFile(responder);
	return execFile;
};

describe("runBunWhy", () => {
	it("keeps shell syntax in a package name inert", async () => {
		const packageName = "widget'; touch injected; #";
		const spy = respond((file, args) => {
			expect(file).toBe(process.execPath);
			expect(args).toEqual(["why", "--top", "--", packageName]);
			return { stdout: "Found why output\n" };
		});

		expect(await runBunWhy(packageName, "packages")).toEqual({
			status: "ok",
			output: "Found why output",
		});
		expect(spy).toHaveBeenCalledTimes(1);
		expect(spy.mock.calls[0]?.[2]).toMatchObject({ cwd: "packages" });
	});

	it("reports a missing bun binary separately from a failure", async () => {
		respond(() => ({ error: { code: "ENOENT", message: "spawn bun ENOENT" } }));
		expect(await runBunWhy("widget")).toEqual({ status: "bun-missing" });
	});

	it("reports a non-zero exit as a failure", async () => {
		respond(() => ({
			error: {
				code: 1,
				message: "No packages matching 'widget' found in lockfile",
			},
		}));
		expect(await runBunWhy("widget")).toEqual({ status: "failed" });
	});

	it("reports empty output as a failure", async () => {
		respond(() => ({ stdout: "\n" }));
		expect(await runBunWhy("widget")).toEqual({ status: "failed" });
	});

	it("runs the real bun why against this repository's lockfile", async () => {
		const result = await runBunWhy("semver");
		expect(result.status).toBe("ok");
		expect(result.status === "ok" && result.output).toStartWith("semver@");
	});
});

describe("renderBunWhy", () => {
	it("puts the text output in a code block inside a details element", () => {
		expect(
			renderBunWhy(
				"@scope/pkg",
				"@scope/pkg@1.0.0\n  └─ app (requires ^1.0.0)",
			),
		).toBe(`
<details>
<summary><code>bun why &#64;scope/pkg</code> output</summary>

\`\`\`text
@scope/pkg@1.0.0
  └─ app (requires ^1.0.0)
\`\`\`

</details>
`);
	});

	it("uses a fence longer than any backtick run in the output", () => {
		expect(renderBunWhy("pkg", "a ```` b")).toContain(
			"`````text\na ```` b\n`````",
		);
	});

	it("clips very long output", () => {
		const rendered = renderBunWhy("pkg", "x".repeat(20_000));
		expect(rendered).toContain(`${"x".repeat(10_000)}\n…\n\`\`\``);
		expect(rendered).not.toContain("x".repeat(10_001));
	});
});
