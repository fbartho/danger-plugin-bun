import { afterEach, describe, expect, it } from "bun:test";
import { parseBunWhyTop, runBunWhy, renderBunWhy } from "./bunWhy";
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

describe("parseBunWhyTop", () => {
	it("reads every dependent shape Bun 1.4 prints", () => {
		const output = [
			"zod@4.6.7",
			"  ├─ eslint-plugin-react-hooks@7.1.1 (requires ^3.25.0 || ^4.0.0)",
			"  ├─ peer @ai-sdk/openai@4.0.130 (requires ^3.25.76 || ^4.1.8)",
			"  ├─ optional peer openai@7.71.0 (requires ^3.25 || ^4.0)",
			"  ├─ optional gear@1.0.0 (requires ^4)",
			"  ├─ dev @cue/danger@workspace (requires catalog:)",
			"  └─ the root package (requires ^4)",
			"",
			"zod@3.25.76",
			"  └─ @scope/app (requires ^3)",
		].join("\n");
		expect(parseBunWhyTop("zod", output, "@scope/app")).toEqual([
			{
				relation: "dependency",
				kind: "package",
				name: "eslint-plugin-react-hooks",
				version: "7.1.1",
			},
			{
				relation: "peer",
				kind: "package",
				name: "@ai-sdk/openai",
				version: "4.0.130",
			},
			{
				relation: "optional peer",
				kind: "package",
				name: "openai",
				version: "7.71.0",
			},
			{ relation: "optional", kind: "package", name: "gear", version: "1.0.0" },
			{ relation: "dev", kind: "workspace", name: "@cue/danger" },
			{ relation: "dependency", kind: "root" },
			{ relation: "dependency", kind: "root" },
		]);
	});

	it("reads a requires clause holding the range as written, spaces included", () => {
		expect(
			parseBunWhyTop("zod", "zod@4.6.7\n  └─ a@1.0.0 (requires  ^4 )"),
		).toEqual([
			{ relation: "dependency", kind: "package", name: "a", version: "1.0.0" },
		]);
	});

	it.each([
		[
			"a nested tree line",
			"zod@4.6.7\n  └─ a@1.0.0 (requires ^4)\n  │  └─ b@1.0.0",
		],
		["another package's header", "zodiac@1.0.0\n  └─ a@1.0.0 (requires ^1)"],
		["a dependent before any header", "  └─ a@1.0.0 (requires ^4)"],
		["a header without dependents", "zod@4.6.7"],
		["color codes", "zod@4.6.7\n  └─ \u001b[2ma@1.0.0 (requires ^4)\u001b[0m"],
		["a token that is not a package", "zod@4.6.7\n  └─ ??? (requires ^4)"],
		[
			"a bare name other than the root's",
			"zod@4.6.7\n  └─ stranger (requires ^4)",
		],
		["a version that is not semver", "zod@4.6.7\n  └─ a@latest (requires ^4)"],
		["a tree truncated after ├─", "zod@4.6.7\n  ├─ a@1.0.0 (requires ^4)"],
		[
			"a block truncated after ├─ before the next",
			"zod@4.6.7\n  ├─ a@1.0.0 (requires ^4)\n\nzod@3.0.0\n  └─ b@1.0.0 (requires ^3)",
		],
		[
			"a malformed second version header",
			"zod@4.6.7\n  └─ a@1.0.0 (requires ^4)\n\nzod@\n  └─ b@1.0.0 (requires ^3)",
		],
		[
			"a second header without a blank line",
			"zod@4.6.7\n  └─ a@1.0.0 (requires ^4)\nzod@3.0.0\n  └─ b@1.0.0 (requires ^3)",
		],
		[
			"a dependent after the closing └─",
			"zod@4.6.7\n  └─ a@1.0.0 (requires ^4)\n  └─ b@1.0.0 (requires ^4)",
		],
		["an empty requires clause", "zod@4.6.7\n  └─ app (requires )"],
		["a whitespace-only requires clause", "zod@4.6.7\n  └─ app (requires   )"],
		["a missing requires clause", "zod@4.6.7\n  └─ a@1.0.0"],
		["an unknown prefix", "zod@4.6.7\n  └─ bundled a@1.0.0 (requires ^4)"],
		[
			"text after the requires clause",
			"zod@4.6.7\n  └─ a@1.0.0 (requires ^4) and more",
		],
		["text after a header", "zod@4.6.7 extra\n  └─ a@1.0.0 (requires ^4)"],
		[
			"a header version that is not semver",
			"zod@4.x\n  └─ a@1.0.0 (requires ^4)",
		],
	])("rejects %s", (_case, output) => {
		expect(parseBunWhyTop("zod", output, "app")).toBeUndefined();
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
