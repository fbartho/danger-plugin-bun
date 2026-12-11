import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	setSystemTime,
} from "bun:test";
import type { JSONDiff } from "danger";
import bun, {
	checkForLockfileDiff,
	checkForRelease,
	checkForTypesInDeps,
} from "./index";
import {
	checkForNewDependencies,
	checkPackageDiff,
	findLockfilePath,
	registryNameFor,
	type NewDependencyReports,
} from "./checks";
import {
	dangerJSONDiff,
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
	await writeFiles({ "package.json": "{}" });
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

const addedDependencies = (after: Record<string, string>): JSONDiff => ({
	dependencies: { before: {}, after, added: Object.keys(after), removed: [] },
});

const EDITED_RANGE = {
	before: { widget: "^1.0.0" },
	after: { widget: "^2.0.0" },
};
/** Changes a dependency's range without adding a dependency. */
const EDITED_DEPENDENCY: JSONDiff = { dependencies: EDITED_RANGE };

describe("checkForRelease", () => {
	it("congratulates a version bump", () => {
		checkForRelease({ version: { before: "2.3.0", after: "2.4.0" } });
		expect(globals.message).toHaveBeenCalledWith(
			":tada: - congrats on your new release",
		);
	});

	it("stays quiet when the version is unchanged", () => {
		checkForRelease({ version: { before: "2.3.0", after: "2.3.0" } });
		expect(globals.message).not.toHaveBeenCalled();
	});

	it("stays quiet when the version goes down", () => {
		checkForRelease({ version: { before: "2.3.0", after: "1.9.0" } });
		expect(globals.message).not.toHaveBeenCalled();
	});

	it("stays quiet when the diff has no version", () => {
		checkForRelease({});
		expect(globals.message).not.toHaveBeenCalled();
	});

	it("ignores versions that are not semver instead of throwing", () => {
		expect(() =>
			checkForRelease({ version: { before: "next", after: "1.0.0" } }),
		).not.toThrow();
		expect(globals.message).not.toHaveBeenCalled();
	});
});

describe("checkForTypesInDeps", () => {
	it("passes when dependencies are unchanged", () => {
		checkForTypesInDeps({});
		expect(globals.fail).not.toHaveBeenCalled();
	});

	it("fails when an @types dependency is added to dependencies", () => {
		checkForTypesInDeps({
			dependencies: { before: {}, after: {}, added: ["@types/widget"] },
		});
		expect(globals.fail).toHaveBeenCalledTimes(1);
		expect(globals.fail.mock.calls[0]?.[0]).toContain(
			"You need to move &#64;types/widget into",
		);
	});
});

describe("checkForLockfileDiff", () => {
	it("stays quiet when dependencies are unchanged", async () => {
		await checkForLockfileDiff("package.json", {});
		expect(globals.warn).not.toHaveBeenCalled();
	});

	it("warns when dependencies change without a bun.lock change", async () => {
		await checkForLockfileDiff("package.json", EDITED_DEPENDENCY);
		expect(globals.warn).toHaveBeenCalledTimes(1);
		expect(globals.warn.mock.calls[0]?.[0]).toContain("but not to bun.lock");
		expect(globals.warn.mock.calls[0]?.[0]).toContain("`bun install`");
	});

	it("does not warn when bun.lock is modified", async () => {
		globals.danger.git.modified_files = ["bun.lock"];
		await checkForLockfileDiff("package.json", EDITED_DEPENDENCY);
		expect(globals.warn).not.toHaveBeenCalled();
	});

	it("does not warn when bun.lock is created by the same pull request", async () => {
		globals.danger.git.created_files = ["bun.lock"];
		await checkForLockfileDiff("package.json", {
			devDependencies: EDITED_RANGE,
		});
		expect(globals.warn).not.toHaveBeenCalled();
	});

	it("checks the workspace root's bun.lock for a workspace member", async () => {
		await writeFiles({
			"package.json": JSON.stringify({ workspaces: ["packages/*"] }),
			"packages/app/package.json": "{}",
		});
		globals.danger.git.modified_files = [
			"packages/app/package.json",
			"bun.lock",
		];
		await checkForLockfileDiff("packages/app/package.json", EDITED_DEPENDENCY);
		expect(globals.warn).not.toHaveBeenCalled();

		globals.danger.git.modified_files = [
			"packages/app/package.json",
			"packages/app/bun.lock",
		];
		await checkForLockfileDiff("packages/app/package.json", EDITED_DEPENDENCY);
		expect(globals.warn).toHaveBeenCalledTimes(1);
		expect(globals.warn.mock.calls[0]?.[0]).toContain(
			"Changes were made to packages/app/package.json, but not to bun.lock.",
		);
	});

	describe("catalog changes", () => {
		const WORKSPACE_ROOT = {
			workspaces: ["packages/*"],
			catalog: { widget: "^2.0.0" },
		};
		const CATALOG_BUMP: JSONDiff = {
			catalog: {
				before: { widget: "^1.0.0" },
				after: { widget: "^2.0.0" },
			},
		};

		it("warns when the root catalog changes without a bun.lock change", async () => {
			await writeFiles({ "package.json": JSON.stringify(WORKSPACE_ROOT) });
			await checkForLockfileDiff("package.json", CATALOG_BUMP);
			expect(globals.warn).toHaveBeenCalledTimes(1);
			expect(globals.warn.mock.calls[0]?.[0]).toContain(
				"Changes were made to package.json, but not to bun.lock.",
			);
		});

		it("does not warn when the root catalog and bun.lock both change", async () => {
			await writeFiles({ "package.json": JSON.stringify(WORKSPACE_ROOT) });
			globals.danger.git.modified_files = ["package.json", "bun.lock"];
			await checkForLockfileDiff("package.json", CATALOG_BUMP);
			expect(globals.warn).not.toHaveBeenCalled();
		});

		it.each([
			[
				"workspaces.catalog",
				(version: string) => ({
					workspaces: {
						packages: ["packages/*"],
						catalog: { sprocket: version },
					},
				}),
			],
			[
				"workspaces.catalogs.<name>",
				(version: string) => ({
					workspaces: {
						packages: ["packages/*"],
						catalogs: { legacy: { sprocket: version } },
					},
				}),
			],
			[
				"catalogs.<name>",
				(version: string) => ({
					workspaces: ["packages/*"],
					catalogs: { legacy: { sprocket: version } },
				}),
			],
		])(
			"warns when %s changes, in the diff shape Danger emits",
			async (_where, root) => {
				await writeFiles({ "package.json": JSON.stringify(root("^3.1.0")) });
				await checkForLockfileDiff(
					"package.json",
					await dangerJSONDiff(root("^3.0.0"), root("^3.1.0")),
				);
				expect(globals.warn).toHaveBeenCalledTimes(1);
			},
		);

		it("ignores catalogs Bun does not read", async () => {
			await writeFiles({
				"package.json": JSON.stringify({
					workspaces: { packages: ["packages/*"], catalog: {} },
				}),
				"packages/app/package.json": "{}",
			});
			await checkForLockfileDiff("package.json", CATALOG_BUMP);
			await checkForLockfileDiff("packages/app/package.json", CATALOG_BUMP);
			await checkForLockfileDiff("package.json", {
				workspaces: {
					before: ["packages/*"],
					after: ["packages/*", "tools/*"],
				},
			});
			expect(globals.warn).not.toHaveBeenCalled();
		});
	});
});

describe("findLockfilePath", () => {
	it("uses the repository root without workspaces or an existing lockfile", async () => {
		await writeFiles({ "tools/package.json": "{}" });
		expect(await findLockfilePath("tools/package.json")).toBe("bun.lock");
	});

	it("uses the nearest ancestor that declares workspaces", async () => {
		await writeFiles({
			"package.json": "{}",
			"apps/package.json": JSON.stringify({
				workspaces: { packages: ["web"] },
			}),
			"apps/web/package.json": "{}",
		});
		expect(await findLockfilePath("apps/web/package.json")).toBe(
			"apps/bun.lock",
		);
	});

	it("prefers a workspace root over a nearer stray bun.lock", async () => {
		await writeFiles({
			"package.json": JSON.stringify({ workspaces: ["packages/*"] }),
			"packages/app/package.json": "{}",
			"packages/app/bun.lock": "{}",
		});
		expect(await findLockfilePath("packages/app/package.json")).toBe(
			"bun.lock",
		);
	});

	it("uses a standalone project's own bun.lock outside any workspace", async () => {
		await writeFiles({
			"package.json": "{}",
			"docs/package.json": "{}",
			"docs/bun.lock": "{}",
		});
		expect(await findLockfilePath("docs/package.json")).toBe("docs/bun.lock");
	});
});

describe("registryNameFor", () => {
	it.each([
		["workspace:*"],
		["workspace:^"],
		["file:../local"],
		["link:../local"],
		["git+https://github.com/example/widget.git"],
		["github:example/widget"],
		["example/widget"],
		["https://example.com/pkg.tgz"],
		["./vendor/pkg"],
	])("skips the non-registry specifier %p", (specifier) => {
		expect(registryNameFor("pkg", specifier)).toBeUndefined();
	});

	it.each([["^1.0.0"], ["latest"], ["1.x || 2.x"], [">=1.0.0 <2"]])(
		"looks up the registry specifier %p",
		(specifier) => {
			expect(registryNameFor("pkg", specifier)).toBe("pkg");
		},
	);

	it("resolves npm: aliases to their target", () => {
		expect(registryNameFor("alias", "npm:@scope/real@^1.0.0")).toBe(
			"@scope/real",
		);
		expect(registryNameFor("alias", "npm:real")).toBe("real");
	});
});

describe("checkForNewDependencies", () => {
	it("skips workspace: dependencies for registry lookup", async () => {
		const reports: NewDependencyReports = new Map();
		await checkForNewDependencies(
			"package.json",
			addedDependencies({
				"@acme/shared": "workspace:*",
				widget: "^2.0.0",
			}),
			reports,
		);

		expect([...reports.keys()]).toEqual(["widget"]);
		expect(registry).toHaveBeenCalledTimes(1);
		expect(requestURL(registry.mock.calls[0]?.[0])).toEndWith("/widget");
		expect(globals.warn).not.toHaveBeenCalled();
	});

	describe("catalog: dependencies", () => {
		const lookups = () => ({
			registry: registry.mock.calls.map(([input]) =>
				requestURL(input).split("/").pop(),
			),
			bunWhy: execFile.mock.calls.map(([, args]) => args?.at(-1)),
		});

		const addCatalogDependencies = async (
			rootPackageJSON: Record<string, unknown>,
			dependencies: Record<string, string>,
		): Promise<NewDependencyReports> => {
			await writeFiles({
				"package.json": JSON.stringify(rootPackageJSON),
				"packages/app/package.json": "{}",
			});
			const reports: NewDependencyReports = new Map();
			await checkForNewDependencies(
				"packages/app/package.json",
				addedDependencies(dependencies),
				reports,
			);
			return reports;
		};

		it("looks up catalog: and catalog:<name> dependencies", async () => {
			const reports = await addCatalogDependencies(
				{
					workspaces: ["packages/*"],
					catalog: { widget: "^2.0.0" },
					catalogs: { legacy: { sprocket: "^3.0.0" } },
				},
				{ widget: "catalog:", sprocket: "catalog:legacy" },
			);

			expect([...reports.keys()].sort()).toEqual(["sprocket", "widget"]);
			expect(lookups()).toEqual({
				registry: ["widget", "sprocket"],
				bunWhy: ["widget", "sprocket"],
			});
			expect(globals.warn).not.toHaveBeenCalled();
		});

		it("reads catalog:default and catalogs.default as the default catalog", async () => {
			await addCatalogDependencies(
				{
					workspaces: ["packages/*"],
					catalogs: { default: { widget: "^2.0.0" } },
				},
				{ widget: "catalog:" },
			);
			await addCatalogDependencies(
				{ workspaces: ["packages/*"], catalog: { sprocket: "^3.0.0" } },
				{ sprocket: "catalog:default" },
			);
			expect(lookups().registry).toEqual(["widget", "sprocket"]);
		});

		it("looks up the target of an npm: alias catalog entry", async () => {
			await addCatalogDependencies(
				{
					workspaces: ["packages/*"],
					catalogs: { pinned: { pin: "npm:sprocket@^3.0.0" } },
				},
				{ pin: "catalog:pinned" },
			);
			expect(lookups()).toEqual({
				registry: ["sprocket"],
				bunWhy: ["sprocket"],
			});
		});

		it("skips a catalog entry that does not resolve from the registry", async () => {
			const reports = await addCatalogDependencies(
				{
					workspaces: ["packages/*"],
					catalog: {
						widget: "github:example/widget",
						sprocket: "file:../vendor/sprocket",
					},
				},
				{ widget: "catalog:", sprocket: "catalog:" },
			);
			expect(reports.size).toBe(0);
			expect(registry).not.toHaveBeenCalled();
			expect(execFile).not.toHaveBeenCalled();
		});

		it("reads the workspaces object's catalogs over the top level's", async () => {
			await addCatalogDependencies(
				{
					workspaces: {
						packages: ["packages/*"],
						catalog: { pin: "npm:sprocket@^3.0.0" },
					},
					catalog: { pin: "github:example/pin" },
				},
				{ pin: "catalog:" },
			);
			expect(lookups().registry).toEqual(["sprocket"]);
		});

		it("looks up the dependency's own name when the catalog entry is missing", async () => {
			await addCatalogDependencies(
				{
					workspaces: ["packages/*"],
					catalog: { sprocket: "github:example/sprocket" },
				},
				{ widget: "catalog:", gear: "catalog:missing" },
			);
			expect(lookups().registry).toEqual(["widget", "gear"]);
		});
	});

	it("looks up an npm: alias's target on the registry", async () => {
		const reports: NewDependencyReports = new Map();
		await checkForNewDependencies(
			"package.json",
			addedDependencies({ pin: "npm:sprocket@^3.0.0" }),
			reports,
		);
		expect(requestURL(registry.mock.calls[0]?.[0])).toBe(
			"https://registry.npmjs.org/sprocket",
		);
		expect(execFile.mock.calls[0]?.[1]).toEqual([
			"why",
			"--top",
			"--",
			"sprocket",
		]);
	});

	it("runs bun why even though Danger defines a global peril", async () => {
		Object.assign(globalThis, { peril: {} });
		execFile.mockRestore();
		execFile = mockExecFile(() => ({
			stdout: "widget@2.1.0\n  └─ app (requires ^2.0.0)\n",
		}));
		const reports: NewDependencyReports = new Map();

		await checkForNewDependencies(
			"package.json",
			addedDependencies({ widget: "^2.0.0" }),
			reports,
		);

		expect(execFile).toHaveBeenCalledTimes(1);
		expect(reports.get("widget")?.bunWhySection).toContain(
			"└─ app (requires ^2.0.0)",
		);
	});

	it("warns when bun why fails", async () => {
		execFile.mockRestore();
		execFile = mockExecFile(() => ({
			error: { code: 1, message: "not in lockfile" },
		}));
		await checkForNewDependencies(
			"package.json",
			addedDependencies({ widget: "^2.0.0" }),
			new Map(),
		);
		expect(globals.warn).toHaveBeenCalledTimes(1);
		expect(globals.warn.mock.calls[0]?.[0]).toContain("bun why");
	});

	it("skips bun why without a warning when bun is not installed", async () => {
		execFile.mockRestore();
		execFile = mockExecFile(() => ({
			error: { code: "ENOENT", message: "spawn bun ENOENT" },
		}));
		const reports: NewDependencyReports = new Map();
		await checkForNewDependencies(
			"package.json",
			addedDependencies({ widget: "^2.0.0" }),
			reports,
		);
		expect(globals.warn).not.toHaveBeenCalled();
		expect(reports.get("widget")?.bunWhySection).toBeUndefined();
	});

	it("runs bun why in the workspace root", async () => {
		await writeFiles({
			"package.json": JSON.stringify({ workspaces: ["packages/*"] }),
			"packages/app/package.json": "{}",
		});
		await checkForNewDependencies(
			"packages/app/package.json",
			addedDependencies({ widget: "^2.0.0" }),
			new Map(),
		);
		expect(execFile.mock.calls[0]?.[2]).toMatchObject({ cwd: "." });
	});

	it("warns instead of throwing when the registry is unreachable", async () => {
		registry.mockImplementation(() =>
			Promise.reject(new TypeError("fetch failed")),
		);
		const reports: NewDependencyReports = new Map();
		await checkForNewDependencies(
			"package.json",
			addedDependencies({ widget: "^2.0.0" }),
			reports,
		);
		expect(globals.warn).toHaveBeenCalledTimes(1);
		expect(globals.warn.mock.calls[0]?.[0]).toContain(
			"Could not get info from npm on",
		);
		expect(reports.get("widget")?.registrySummary.readmeSection).toBe(
			"`[no-data-present]`",
		);
	});
});

describe("bun()", () => {
	it("posts one table for a dependency added to two package.json files", async () => {
		await writeFiles({
			"packages/web/package.json": JSON.stringify({
				dependencies: { widget: "^1.0.0" },
			}),
		});
		globals.danger.git.modified_files = ["package.json"];
		globals.danger.git.created_files = ["packages/web/package.json"];
		globals.danger.git.JSONDiffForFile = () =>
			Promise.resolve(addedDependencies({ widget: "^1.0.0" }));

		await bun();

		expect(globals.warn).toHaveBeenCalledTimes(2);
		expect(globals.warn.mock.calls[0]?.[0]).toMatch(
			/Changes were made to package.json/,
		);
		expect(globals.warn.mock.calls[1]?.[0]).toMatch(
			/Changes were made to packages\/web\/package.json/,
		);
		expect(globals.markdown).toHaveBeenCalledTimes(2);
		expect(globals.markdown.mock.calls[0]?.[0]).toMatchSnapshot();
		expect(globals.markdown.mock.calls[1]?.[0]).toMatchSnapshot();
		expect(registry).toHaveBeenCalledTimes(1);
	});

	it("reports dependencies from a package.json the pull request creates", async () => {
		await writeFiles({
			"package.json": JSON.stringify({ workspaces: ["packages/*"] }),
			"packages/new/package.json": JSON.stringify({
				name: "@acme/new",
				version: "1.0.0",
				dependencies: {
					"@types/node": "^26.0.0",
					widget: "^2.0.0",
					"@acme/shared": "workspace:*",
				},
			}),
		});
		globals.danger.git.created_files = ["packages/new/package.json"];

		await bun();

		expect(globals.danger.git.JSONDiffForFile).not.toHaveBeenCalled();
		expect(globals.warn.mock.calls.map(([text]) => text)).toEqual([
			"Changes were made to packages/new/package.json, but not to bun.lock.<br/><i>Perhaps you need to run `bun install`?</i>",
		]);
		expect(globals.fail).toHaveBeenCalledTimes(1);
		expect(globals.message).not.toHaveBeenCalled();
		expect(globals.markdown.mock.calls[0]?.[0]).toBe(
			"New dependencies added: <a href='https://www.npmjs.com/package/@types/node'><code>&#64;types/node</code></a> and <a href='https://www.npmjs.com/package/widget'><code>widget</code></a>.",
		);
	});

	it("falls back to Danger's diff when a created package.json is not in the checkout", async () => {
		globals.danger.git.created_files = ["packages/missing/package.json"];
		await bun({ disableCheckForNewDependencies: true });
		expect(globals.danger.git.JSONDiffForFile).toHaveBeenCalledWith(
			"packages/missing/package.json",
		);
	});

	it("renders the dependencies it collected before a check throws", async () => {
		globals.danger.git.modified_files = ["package.json", "broken/package.json"];
		globals.danger.git.JSONDiffForFile = (path: string) =>
			path === "package.json"
				? Promise.resolve(addedDependencies({ widget: "^2.0.0" }))
				: Promise.reject(new Error("unparseable"));

		const error = await bun({ disableCheckForLockfileDiff: true }).then(
			() => undefined,
			(reason: unknown) => reason,
		);
		expect(error).toEqual(new Error("unparseable"));
		expect(globals.markdown).toHaveBeenCalledTimes(2);
		expect(globals.markdown.mock.calls[1]?.[0]).toContain(
			"Draws widgets on a canvas",
		);
	});
});

describe("options", () => {
	it("disableCheckForRelease turns off the release message", async () => {
		await checkPackageDiff(
			"package.json",
			{ version: { before: "2.3.0", after: "2.4.0" } },
			new Map(),
			{ disableCheckForRelease: true },
		);
		expect(globals.message).not.toHaveBeenCalled();
		expect(globals.warn).not.toHaveBeenCalled();
		expect(globals.fail).not.toHaveBeenCalled();
		expect(globals.markdown).not.toHaveBeenCalled();
	});

	it("disableCheckForLockfileDiff turns off the lockfile warning", async () => {
		await checkPackageDiff("package.json", EDITED_DEPENDENCY, new Map(), {
			disableCheckForLockfileDiff: true,
		});
		expect(globals.warn).not.toHaveBeenCalled();
		expect(globals.markdown).not.toHaveBeenCalled();
	});

	it("disableCheckForTypesInDeps turns off the @types failure", async () => {
		await checkPackageDiff(
			"package.json",
			{ dependencies: { before: {}, after: {}, added: ["@types/widget"] } },
			new Map(),
			{ disableCheckForTypesInDeps: true },
		);
		expect(globals.message).not.toHaveBeenCalled();
		expect(globals.warn).toHaveBeenCalledTimes(1);
		expect(globals.fail).not.toHaveBeenCalled();
	});

	it("disableCheckForNewDependencies turns off registry lookups", async () => {
		await writeFiles({
			"package.json": "{}",
			"packages/web/package.json": "{}",
		});
		globals.danger.git.modified_files = [
			"package.json",
			"packages/web/package.json",
		];
		globals.danger.git.JSONDiffForFile = () =>
			Promise.resolve(addedDependencies({ widget: "^1.0.0" }));

		await bun({ disableCheckForNewDependencies: true });

		expect(globals.message).not.toHaveBeenCalled();
		expect(globals.warn).toHaveBeenCalledTimes(2);
		expect(globals.fail).not.toHaveBeenCalled();
		expect(globals.markdown).not.toHaveBeenCalled();
		expect(registry).not.toHaveBeenCalled();
	});
});
