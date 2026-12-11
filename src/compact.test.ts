import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	setSystemTime,
} from "bun:test";
import type { JSONDiff } from "danger";
import bun, { type Options } from "./index";
import {
	dangerJSONDiff,
	dangerStructuredDiff,
	enterCheckout,
	installDangerGlobals,
	mockExecFile,
	mockRegistry,
	requestURL,
	uninstallDangerGlobals,
	writeFiles,
} from "./test-support/dangerGlobals";

const FROZEN_TIME = new Date("2026-01-15T00:00:00.000Z");

let globals: ReturnType<typeof installDangerGlobals>;
let registry: ReturnType<typeof mockRegistry>;
let execFile: ReturnType<typeof mockExecFile>;
let leaveCheckout: () => Promise<void>;

beforeEach(async () => {
	leaveCheckout = await enterCheckout();
	globals = installDangerGlobals();
	registry = mockRegistry();
	execFile = mockExecFile();
	setSystemTime(FROZEN_TIME);
});

afterEach(async () => {
	uninstallDangerGlobals();
	registry.restore();
	execFile.mockRestore();
	setSystemTime();
	await leaveCheckout();
});

const added = (
	after: Record<string, string>,
	before: Record<string, string> = {},
): JSONDiff => ({
	dependencies: {
		before,
		after: { ...before, ...after },
		added: Object.keys(after),
		removed: [],
	},
});

const bunWhyAnswers = (output: string) => {
	execFile.mockRestore();
	execFile = mockExecFile(() => ({ stdout: output }));
};

/** Writes `files` to the checkout and runs compact mode with `diffs` as the pull request's changes. */
const runCompact = async (
	files: Record<string, object>,
	diffs: Record<string, JSONDiff>,
	options: Options = {},
): Promise<void> => {
	await writeFiles(
		Object.fromEntries(
			Object.entries(files).map(([path, json]) => [path, JSON.stringify(json)]),
		),
	);
	globals.danger.git.modified_files = Object.keys(diffs);
	globals.danger.git.JSONDiffForFile = (path: string) =>
		Promise.resolve(diffs[path] ?? {});
	await bun({ compact: true, disableCheckForLockfileDiff: true, ...options });
};

const markdowns = () => globals.markdown.mock.calls.map(([text]) => text);
const warnings = () => globals.warn.mock.calls.map(([text]) => text);

const WIDGET_LINK =
	"<a href='https://www.npmjs.com/package/widget'><code>widget</code></a>";
const SPROCKET_LINK =
	"<a href='https://www.npmjs.com/package/sprocket'><code>sprocket</code></a>";

describe("compact mode", () => {
	it("posts a compact table for a new dependency", async () => {
		bunWhyAnswers(
			"widget@2.1.0\n  ├─ gear@1.0.0 (requires ^2.0.0)\n  └─ fixture (requires ^2.0.0)\n",
		);
		await runCompact(
			{
				"package.json": { name: "fixture", dependencies: { widget: "^2.0.0" } },
			},
			{ "package.json": added({ widget: "^2.0.0" }) },
		);

		expect(warnings()).toEqual([
			`${WIDGET_LINK} is new to this workspace, added to <code>package.json</code>.`,
		]);
		expect(markdowns()).toHaveLength(1);
		expect(markdowns()[0]).toMatchSnapshot();
	});

	it("lists a reused dependency on one line, and a new one gets a table", async () => {
		await runCompact(
			{
				"package.json": { workspaces: ["packages/*"] },
				"packages/web/package.json": {
					name: "web",
					dependencies: { widget: "^2.0.0" },
				},
				"packages/app/package.json": {
					name: "app",
					dependencies: { widget: "^2.0.0", sprocket: "^3.0.0" },
				},
			},
			{
				"packages/app/package.json": added({
					widget: "^2.0.0",
					sprocket: "^3.0.0",
				}),
			},
		);

		expect(warnings()).toEqual([
			`${SPROCKET_LINK} is new to this workspace, added to <code>packages/app/package.json</code>.`,
		]);
		expect(markdowns()).toHaveLength(2);
		expect(markdowns()[0]).toStartWith("<table>");
		expect(markdowns()[0]).toContain(">sprocket</a></h2>");
		expect(markdowns()[1]).toBe(
			`Reused dependencies: ${WIDGET_LINK} in <code>packages/app/package.json</code>`,
		);
		expect(registry.mock.calls.map(([input]) => requestURL(input))).toEqual([
			"https://registry.npmjs.org/sprocket",
		]);
	});

	it.each([["message"], ["warn"], ["fail"]] as const)(
		"names a new dependency with a Danger %s",
		async (level) => {
			await runCompact(
				{ "package.json": { dependencies: { widget: "^2.0.0" } } },
				{ "package.json": added({ widget: "^2.0.0" }) },
				{ newDependencyLevel: level },
			);
			for (const call of ["message", "warn", "fail"] as const) {
				expect(globals[call]).toHaveBeenCalledTimes(call === level ? 1 : 0);
			}
			expect(globals[level].mock.calls[0]?.[0]).toContain(
				"is new to this workspace",
			);
		},
	);

	it.each([
		[
			"under workspaces",
			{ packages: ["packages/*"], catalog: { widget: "^2.0.0" } },
			undefined,
		],
		["at the top level", ["packages/*"], { widget: "^2.0.0" }],
	])(
		"treats a catalog entry %s as reused only when it predates the pull request",
		async (_where, workspaces, topLevelCatalog) => {
			const rootWith = (catalog: object) =>
				topLevelCatalog
					? { workspaces, catalog }
					: { workspaces: { ...(workspaces as object), catalog } };
			const root = rootWith({ widget: "^2.0.0", sprocket: "^3.0.0" });
			await runCompact(
				{
					"package.json": root,
					"packages/app/package.json": {
						dependencies: { widget: "catalog:", sprocket: "catalog:" },
					},
				},
				{
					"package.json": await dangerJSONDiff(
						rootWith({ widget: "^2.0.0" }),
						root,
					),
					"packages/app/package.json": added({
						widget: "catalog:",
						sprocket: "catalog:",
					}),
				},
			);

			expect(warnings()).toEqual([
				`${SPROCKET_LINK} is new to this workspace, added to <code>packages/app/package.json</code>.`,
			]);
			expect(markdowns()[0]).toContain(
				"<i>Added to <code>packages/app/package.json</code> (<code>catalog:</code> → <code>^3.0.0</code>)</i>",
			);
			expect(markdowns()[1]).toBe(
				`Reused dependencies: ${WIDGET_LINK} in <code>packages/app/package.json</code>`,
			);
		},
	);

	it("treats a dependency moved between workspace packages as reused", async () => {
		await runCompact(
			{
				"package.json": { workspaces: ["packages/*"] },
				"packages/a/package.json": { name: "a" },
				"packages/b/package.json": {
					name: "b",
					dependencies: { widget: "^2.0.0" },
				},
			},
			{
				"packages/a/package.json": {
					dependencies: {
						before: { widget: "^2.0.0" },
						after: {},
						added: [],
						removed: ["widget"],
					},
				},
				"packages/b/package.json": added({ widget: "^2.0.0" }),
			},
		);

		expect(warnings()).toEqual([]);
		expect(markdowns()).toEqual([
			`Reused dependencies: ${WIDGET_LINK} in <code>packages/b/package.json</code>`,
		]);
	});

	it.each([
		[["packages/*"], "reused"],
		[["packages/*", "!packages/legacy"], "new"],
	])(
		"reads the workspaces patterns %p, so the dependency is %s",
		async (workspaces, expected) => {
			await runCompact(
				{
					"package.json": { workspaces },
					"packages/legacy/package.json": {
						dependencies: { widget: "^1.0.0" },
					},
					"packages/app/package.json": { dependencies: { widget: "^2.0.0" } },
				},
				{ "packages/app/package.json": added({ widget: "^2.0.0" }) },
			);
			expect(warnings()).toHaveLength(expected === "new" ? 1 : 0);
		},
	);

	it("compares an npm: alias by its registry name", async () => {
		await runCompact(
			{
				"package.json": { workspaces: ["packages/*"] },
				"packages/web/package.json": {
					dependencies: { pin: "npm:sprocket@^3.0.0" },
				},
				"packages/app/package.json": { dependencies: { sprocket: "^3.0.0" } },
			},
			{ "packages/app/package.json": added({ sprocket: "^3.0.0" }) },
		);
		expect(warnings()).toEqual([]);
		expect(markdowns()).toEqual([
			`Reused dependencies: ${SPROCKET_LINK} in <code>packages/app/package.json</code>`,
		]);
	});

	it("outside a workspace, compares against the package's own declarations", async () => {
		await runCompact(
			{
				"package.json": {
					dependencies: { widget: "^2.0.0", sprocket: "^3.0.0" },
				},
			},
			{
				"package.json": {
					...added({ widget: "^2.0.0", sprocket: "^3.0.0" }),
					devDependencies: {
						before: { widget: "^2.0.0" },
						after: {},
						added: [],
						removed: ["widget"],
					},
				},
			},
		);
		expect(warnings()).toEqual([
			`${SPROCKET_LINK} is new to this workspace, added to <code>package.json</code>.`,
		]);
		expect(markdowns().at(-1)).toBe(
			`Reused dependencies: ${WIDGET_LINK} in <code>package.json</code>`,
		);
	});

	it("reads members from the workspaces patterns before the pull request", async () => {
		const root = { workspaces: ["packages/*", "tools/*"] };
		await runCompact(
			{
				"package.json": root,
				"tools/legacy/package.json": { dependencies: { widget: "^1.0.0" } },
				"packages/app/package.json": { dependencies: { widget: "^2.0.0" } },
			},
			{
				"package.json": await dangerJSONDiff(
					{ workspaces: ["packages/*"] },
					root,
				),
				"packages/app/package.json": added({ widget: "^2.0.0" }),
			},
		);
		expect(warnings()).toEqual([
			`${WIDGET_LINK} is new to this workspace, added to <code>packages/app/package.json</code>.`,
		]);
	});

	it("classifies a package.json the patterns exclude against its own declarations", async () => {
		await runCompact(
			{
				"package.json": { workspaces: ["packages/*", "!packages/sandbox"] },
				"packages/app/package.json": { dependencies: { widget: "^2.0.0" } },
				"packages/sandbox/package.json": {
					dependencies: { widget: "^2.0.0" },
				},
			},
			{ "packages/sandbox/package.json": added({ widget: "^2.0.0" }) },
		);
		expect(warnings()).toEqual([
			`${WIDGET_LINK} is new to this workspace, added to <code>packages/sandbox/package.json</code>.`,
		]);
	});

	describe("a package.json missing from the checkout", () => {
		const OLD = { name: "old", dependencies: { widget: "^2.0.0" } };
		const header = (to: string) =>
			`diff --git a/packages/old/package.json b/${to}\n`;

		it("counts a deleted one's declarations as before the pull request", async () => {
			globals.danger.git.deleted_files = ["packages/old/package.json"];
			globals.danger.git.structuredDiffForFile = (path) =>
				dangerStructuredDiff(
					`${header("packages/old/package.json")}deleted file mode 100644\nindex 1111111..0000000\n--- a/packages/old/package.json\n+++ /dev/null\n@@ -1 +0,0 @@\n-${JSON.stringify(OLD)}\n\\ No newline at end of file\n`,
					path,
				);
			await runCompact(
				{
					"package.json": { workspaces: ["packages/*"] },
					"packages/app/package.json": { dependencies: { widget: "^2.0.0" } },
				},
				{ "packages/app/package.json": added({ widget: "^2.0.0" }) },
			);
			expect(warnings()).toEqual([]);
			expect(markdowns()).toEqual([
				`Reused dependencies: ${WIDGET_LINK} in <code>packages/app/package.json</code>`,
			]);
		});

		const NEW = {
			name: "new",
			dependencies: { widget: "^2.0.0", sprocket: "^3.0.0" },
		};
		const NEW_PATH = "packages/new/package.json";
		const hunk = `@@ -1 +1 @@\n-${JSON.stringify(OLD)}\n\\ No newline at end of file\n+${JSON.stringify(NEW)}\n\\ No newline at end of file\n`;
		/** A real `git diff` names the base path, as Danger's local platform parses it. */
		const LOCAL_DIFF = `${header(NEW_PATH)}similarity index 60%\nrename from packages/old/package.json\nrename to ${NEW_PATH}\nindex 1111111..2222222 100644\n--- a/packages/old/package.json\n+++ b/${NEW_PATH}\n${hunk}`;
		/** Danger's GitHub platform builds its diff from the files API, naming only the new path. */
		const GITHUB_DIFF = `\ndiff --git a/${NEW_PATH} b/${NEW_PATH}\n 0\n--- a/${NEW_PATH}\n+++ b/${NEW_PATH}\n${hunk}`;
		const RENAME_TIMEOUT_MILLISECONDS = 500;

		it.each([
			["Danger's local platform", true, LOCAL_DIFF],
			["Danger's local platform", false, LOCAL_DIFF],
			["GitHub", true, GITHUB_DIFF],
			["GitHub", false, GITHUB_DIFF],
		])(
			"reads a renamed package.json from its hunks on %s (compact: %p)",
			async (_platform, compact, diff) => {
				globals.danger.git.structuredDiffForFile = (path) =>
					dangerStructuredDiff(diff, path);
				const emptyBase = await dangerJSONDiff({}, NEW);
				await writeFiles({
					"package.json": JSON.stringify({ workspaces: ["packages/*"] }),
					[NEW_PATH]: JSON.stringify(NEW),
				});
				globals.danger.git.modified_files = [NEW_PATH];
				// Danger's local platform never settles a read of the new path at the base.
				globals.danger.git.JSONDiffForFile = () =>
					diff === LOCAL_DIFF
						? new Promise<JSONDiff>(() => {})
						: Promise.resolve(emptyBase);
				await bun({ compact, disableCheckForLockfileDiff: true });

				const output = markdowns().join("\n");
				expect(output).toContain(">sprocket</a></h2>");
				expect(output).not.toContain(">widget</a></h2>");
				if (compact) {
					expect(warnings()).toEqual([
						`${SPROCKET_LINK} is new to this workspace, added to <code>${NEW_PATH}</code>.`,
					]);
				}
			},
			RENAME_TIMEOUT_MILLISECONDS,
		);

		const APP_PATH = "packages/app/package.json";

		it(
			"reads LF hunks against a CRLF checkout",
			async () => {
				// Danger's local platform prefixes the base path, so this ordinary edit reads as a rename.
				const localEdit = `diff --git a/${APP_PATH} b/${APP_PATH}\nindex 1111111..2222222 100644\n--- 'a/' --dst-prefix='b/'${APP_PATH}\n+++ b/${APP_PATH}\n@@ -1,5 +1,6 @@\n {\n \t"dependencies": {\n-\t\t"widget": "^2.0.0"\n+\t\t"widget": "^2.0.0",\n+\t\t"sprocket": "^3.0.0"\n \t}\n }\n`;
				globals.danger.git.structuredDiffForFile = (path) =>
					dangerStructuredDiff(localEdit, path);
				await writeFiles({
					"package.json": JSON.stringify({ workspaces: ["packages/*"] }),
					[APP_PATH]:
						'{\r\n\t"dependencies": {\r\n\t\t"widget": "^2.0.0",\r\n\t\t"sprocket": "^3.0.0"\r\n\t}\r\n}\r\n',
				});
				globals.danger.git.modified_files = [APP_PATH];
				globals.danger.git.JSONDiffForFile = () =>
					new Promise<JSONDiff>(() => {});
				await bun({ compact: true, disableCheckForLockfileDiff: true });
				expect(warnings()).toEqual([
					`${SPROCKET_LINK} is new to this workspace, added to <code>${APP_PATH}</code>.`,
				]);
			},
			RENAME_TIMEOUT_MILLISECONDS,
		);

		const after = { name: "app", devDependencies: { widget: "^2.0.0" } };
		it.each([
			["a manifest gaining its first section", true, { name: "app" }, true],
			["a manifest gaining its first section", false, { name: "app" }, true],
			["a pure rename", true, {}, false],
			["a pure rename", false, {}, false],
		])(
			"reads a GitHub diff without hunks for %s (compact: %p)",
			async (_case, compact, before, reportsWidget) => {
				// Danger's GitHub platform writes an absent patch as `undefined`, which parses to no hunks.
				globals.danger.git.structuredDiffForFile = (path) =>
					dangerStructuredDiff(
						`\ndiff --git a/${APP_PATH} b/${APP_PATH}\nmodified file mode 0\n--- a/${APP_PATH}\n+++ b/${APP_PATH}\nundefined\n`,
						path,
					);
				await runCompact(
					{ "package.json": { workspaces: ["packages/*"] }, [APP_PATH]: after },
					{ [APP_PATH]: await dangerJSONDiff(before, after) },
					{ compact },
				);
				if (reportsWidget) {
					expect(markdowns().join("\n")).toContain(">widget</a></h2>");
				} else {
					expect(markdowns()).toEqual([]);
					expect(warnings()).toEqual([]);
				}
			},
		);
	});

	it("groups additions by registry package, not by the name in package.json", async () => {
		await runCompact(
			{
				"package.json": { workspaces: ["packages/*"] },
				"packages/a/package.json": {
					dependencies: { pin: "npm:widget@^2.0.0" },
				},
				"packages/b/package.json": {
					dependencies: { pin: "npm:sprocket@^3.0.0", widget: "^2.0.0" },
				},
			},
			{
				"packages/a/package.json": added({ pin: "npm:widget@^2.0.0" }),
				"packages/b/package.json": added({
					pin: "npm:sprocket@^3.0.0",
					widget: "^2.0.0",
				}),
			},
		);
		expect(warnings()).toEqual([
			`${SPROCKET_LINK} is new to this workspace, added to <code>packages/b/package.json</code>.`,
			`${WIDGET_LINK} is new to this workspace, added to <code>packages/a/package.json</code> and <code>packages/b/package.json</code>.`,
		]);
		expect(markdowns()).toHaveLength(2);
		expect(markdowns()[1]).toContain(
			"<i>Added to <code>packages/a/package.json</code> as <code>pin</code> (<code>npm:widget&#64;^2.0.0</code>), <code>packages/b/package.json</code> (<code>^2.0.0</code>)</i>",
		);
	});

	it.each([[true], [false]])(
		"reports dependencies named like Object.prototype members (compact: %p)",
		async (compact) => {
			const dependencies = JSON.parse(
				'{"__proto__":"^1.0.0","constructor":"^1.0.0","toString":"^1.0.0"}',
			) as Record<string, string>;
			await runCompact(
				{ "package.json": { dependencies } },
				{ "package.json": added(dependencies) },
				{ compact },
			);
			expect(markdowns()).toHaveLength(compact ? 3 : 4);
			expect(warnings()).toHaveLength(compact ? 3 : 0);
			for (const name of ["__proto__", "constructor", "toString"]) {
				expect(markdowns().join("\n")).toContain(`>${name}</a></h2>`);
			}
		},
	);

	it("treats additions to optionalDependencies and peerDependencies as new-dependency candidates", async () => {
		const section = (after: Record<string, string>) => ({
			before: {},
			after,
			added: Object.keys(after),
			removed: [],
		});
		const manifest = {
			optionalDependencies: { widget: "^2.0.0" },
			peerDependencies: { sprocket: "^3.0.0" },
			devDependencies: { sprocket: "^3.0.0" },
		};
		const diff: JSONDiff = {
			optionalDependencies: section(manifest.optionalDependencies),
			peerDependencies: section(manifest.peerDependencies),
			devDependencies: section(manifest.devDependencies),
		};
		await runCompact({ "package.json": manifest }, { "package.json": diff });
		expect(warnings()).toEqual([
			`${SPROCKET_LINK} is new to this workspace, added to <code>package.json</code>.`,
			`${WIDGET_LINK} is new to this workspace, added to <code>package.json</code>.`,
		]);
		expect(markdowns()).toHaveLength(2);
		expect(markdowns()[0]).toContain(
			"<i>Added to <code>package.json</code> (<code>^3.0.0</code>)</i>",
		);
	});

	it("keeps registry prose on one line with no live mention", async () => {
		registry.mockImplementation(() =>
			Promise.resolve(
				Response.json({
					description: "Draws\n\n@org/team <b>",
					author: "Mallory\r\n\r\n@org/admins",
					license: "MIT\n\n@org/legal",
				}),
			),
		);
		await runCompact(
			{ "package.json": { dependencies: { widget: "^2.0.0" } } },
			{ "package.json": added({ widget: "^2.0.0" }) },
		);
		const table = markdowns()[0] ?? "";
		expect(table).toContain(
			"<b>Description:</b> <wbr/>Draws &#64;org/team &lt;b&gt;",
		);
		expect(table).toContain("<b>Author:</b> <wbr/>Mallory &#64;org/admins");
		expect(table).toContain("<b>License:</b> <wbr/>MIT &#64;org/legal");
		expect(table).not.toContain("@org");
		expect(table).not.toMatch(/\n\s*\n/);
	});

	describe("install tree", () => {
		const WORKSPACE = {
			"package.json": { workspaces: ["packages/*"] },
			"packages/app/package.json": {
				name: "app",
				dependencies: { widget: "^2.0.0" },
			},
		};
		const ADD_TO_APP = {
			"packages/app/package.json": added({ widget: "^2.0.0" }),
		};
		const why = (...dependents: string[]) =>
			`widget@2.1.0\n${dependents.map((line, index) => `  ${index === dependents.length - 1 ? "└" : "├"}─ ${line} (requires ^2.0.0)`).join("\n")}\n`;

		it.each([
			[
				"none remaining",
				why("optional peer gear@1.0.0", "app@workspace"),
				"new to the install tree",
			],
			[
				"one",
				why("gear@1.0.0", "app@workspace"),
				"already present via <code>gear&#64;1.0.0</code>",
			],
			[
				"three or more",
				why(
					"gear@1.0.0",
					"dev web@workspace",
					"the root package",
					"app@workspace",
				),
				"already present via <code>gear&#64;1.0.0</code>, <code>web&#64;workspace</code> and 1 more",
			],
		])("condenses bun why with %s", async (_case, output, expected) => {
			bunWhyAnswers(output);
			await runCompact(WORKSPACE, ADD_TO_APP);
			expect(markdowns()[0]).toContain(
				`<tr><td colspan="2"> <b>Install tree:</b> <wbr/>${expected} </td></tr>`,
			);
		});

		it.each([
			[
				"a nested tree line",
				"widget@2.1.0\n  └─ gear@1.0.0 (requires ^2.0.0)\n  │  └─ fixture (requires ^2.0.0)",
			],
			["a token that is not a package", "widget@2.1.0\n  └─ ??? (requires ^2)"],
			["an empty requires clause", "widget@2.1.0\n  └─ fixture (requires )"],
			[
				"a tree truncated after ├─",
				"widget@2.1.0\n  ├─ fixture (requires ^2.0.0)",
			],
			[
				"a malformed second version header",
				"widget@2.1.0\n  └─ fixture (requires ^2.0.0)\n\nwidget@???\n  └─ gear@1.0.0 (requires ^1)",
			],
		])(
			"leaves the row out for %s, even when only the adding package is listed",
			async (_case, output) => {
				bunWhyAnswers(output);
				await runCompact(
					{
						"package.json": {
							name: "fixture",
							dependencies: { widget: "^2.0.0" },
						},
					},
					{ "package.json": added({ widget: "^2.0.0" }) },
				);
				expect(markdowns()[0]).not.toContain("Install tree");
				expect(warnings()).toHaveLength(1);
			},
		);

		it("leaves the row out and warns when bun why fails", async () => {
			execFile.mockRestore();
			execFile = mockExecFile(() => ({
				error: { code: 1, message: "not in lockfile" },
			}));
			await runCompact(WORKSPACE, ADD_TO_APP);
			expect(markdowns()[0]).not.toContain("Install tree");
			expect(warnings()[0]).toContain("bun why");
		});
	});

	it("keeps the registry warning and still names the new dependency when the lookup fails", async () => {
		registry.mockImplementation(() =>
			Promise.reject(new TypeError("fetch failed")),
		);
		await runCompact(
			{ "package.json": { dependencies: { widget: "^2.0.0" } } },
			{ "package.json": added({ widget: "^2.0.0" }) },
		);
		expect(warnings()).toEqual([
			`Could not get info from npm on ${WIDGET_LINK}`,
			`${WIDGET_LINK} is new to this workspace, added to <code>package.json</code>.`,
		]);
		expect(markdowns()).toEqual([
			`<table>\n<tr><td> <h2><a href="https://www.npmjs.com/package/widget">widget</a></h2> </td><td> <i>Added to <code>package.json</code> (<code>^2.0.0</code>)</i> </td></tr>\n</table>`,
		]);
	});
});
