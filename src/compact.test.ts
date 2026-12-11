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
			const catalog = { widget: "^2.0.0", sprocket: "^3.0.0" };
			const catalogChange = {
				before: { widget: "^2.0.0" },
				after: catalog,
				added: ["sprocket"],
				removed: [],
			};
			const root = topLevelCatalog
				? { workspaces, catalog }
				: { workspaces: { ...(workspaces as object), catalog } };
			await runCompact(
				{
					"package.json": root,
					"packages/app/package.json": {
						dependencies: { widget: "catalog:", sprocket: "catalog:" },
					},
				},
				{
					// Danger nests a change one level above the changed entry.
					"package.json": topLevelCatalog
						? { catalog: catalogChange }
						: ({
								workspaces: { catalog: catalogChange },
							} as unknown as JSONDiff),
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

		it("leaves the row out for output it does not recognize", async () => {
			bunWhyAnswers(
				"widget@2.1.0\n  └─ gear@1.0.0 (requires ^2.0.0)\n  │  └─ app@workspace\n",
			);
			await runCompact(WORKSPACE, ADD_TO_APP);
			expect(markdowns()[0]).not.toContain("Install tree");
			expect(warnings()).toHaveLength(1);
		});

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
