import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import {
	copyFile,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";

const REPOSITORY_ROOT = join(__dirname, "..");
const TSC = join(REPOSITORY_ROOT, "node_modules", "typescript-7", "bin", "tsc");

/** Lives under `node_modules` so the consumer resolves `danger` the way an installed plugin does. */
let consumer: string;
let installed: string;
let outDir: string;

const run = (command: string, args: string[], cwd: string): string => {
	try {
		return execFileSync(command, args, { cwd, encoding: "utf8" });
	} catch (error) {
		const { stdout, stderr } = error as { stdout?: string; stderr?: string };
		throw new Error(`${stdout ?? ""}${stderr ?? ""}`, { cause: error });
	}
};

const tsc = (...args: string[]): string =>
	run(process.execPath, [TSC, ...args], REPOSITORY_ROOT);

beforeAll(async () => {
	const cache = join(REPOSITORY_ROOT, "node_modules", ".cache");
	await mkdir(cache, { recursive: true });
	consumer = await mkdtemp(join(cache, "consumer-"));
	installed = join(consumer, "node_modules", "danger-plugin-bun");
	outDir = join(installed, "dist");
	await mkdir(installed, { recursive: true });
	await copyFile(
		join(REPOSITORY_ROOT, "package.json"),
		join(installed, "package.json"),
	);
	tsc("-p", "tsconfig.build.json", "--outDir", outDir);
});

afterAll(async () => {
	await rm(consumer, { recursive: true, force: true });
});

const emitted = async (extension: string): Promise<[string, string][]> => {
	const names = (await readdir(outDir)).filter((name) =>
		name.endsWith(extension),
	);
	return Promise.all(
		names.map(
			async (name) =>
				[name, await readFile(join(outDir, name), "utf8")] as [string, string],
		),
	);
};

const ESM_CONSUMER = `import bun, { checkForRelease } from "danger-plugin-bun";
console.log(typeof bun, typeof checkForRelease);
`;
const CJS_CONSUMER = `const plugin = require("danger-plugin-bun");
console.log(typeof plugin.default, typeof plugin.checkForRelease);
`;

const PUBLIC_EXPORTS = [
	"checkForLockfileDiff",
	"checkForRelease",
	"checkForTypesInDeps",
	"default",
	"findNewDependencies",
];

describe("published package", () => {
	it("never loads danger at runtime", async () => {
		const offenders = (await emitted("js")).filter(([, source]) =>
			/(require\(|import |from )["']danger["']/.test(source),
		);
		expect(offenders.map(([name]) => name)).toEqual([]);
	});

	it("emits CommonJS for require", async () => {
		const index = await readFile(join(outDir, "index.js"), "utf8");
		expect(index).toStartWith('"use strict";');
		expect(index).not.toMatch(/^export /m);
	});

	it("declares no node_modules paths and no Danger globals", async () => {
		const declarations = [
			...(await emitted(".d.ts")),
			...(await emitted(".d.mts")),
		];
		const pathOffenders = declarations.filter(([, source]) =>
			source.includes("node_modules"),
		);
		const globalOffenders = declarations.filter(([, source]) =>
			/export declare (function|const) (message|warn|fail|markdown|danger)\b/.test(
				source,
			),
		);
		expect(pathOffenders.map(([name]) => name)).toEqual([]);
		expect(globalOffenders.map(([name]) => name)).toEqual([]);
	});

	it.each([
		["Node", "node"],
		["Bun", process.execPath],
	])(
		"gives %s a callable default export from import and from require",
		async (_runtime, executable) => {
			await writeFile(join(consumer, "esm.mjs"), ESM_CONSUMER);
			await writeFile(join(consumer, "cjs.cjs"), CJS_CONSUMER);
			expect(run(executable, ["esm.mjs"], consumer)).toBe(
				"function function\n",
			);
			expect(run(executable, ["cjs.cjs"], consumer)).toBe(
				"function function\n",
			);
		},
	);

	it("exports exactly the public surface from the CommonJS and ESM entries", async () => {
		await writeFile(
			join(consumer, "keys.cjs"),
			`console.log(JSON.stringify(Object.keys(require("danger-plugin-bun")).sort()));`,
		);
		await writeFile(
			join(consumer, "keys.mjs"),
			`import * as plugin from "danger-plugin-bun";\nconsole.log(JSON.stringify(Object.keys(plugin).sort()));`,
		);
		for (const executable of ["node", process.execPath]) {
			for (const script of ["keys.cjs", "keys.mjs"]) {
				const keys: unknown = JSON.parse(run(executable, [script], consumer));
				expect(keys).toEqual(PUBLIC_EXPORTS);
			}
		}
	});

	it("type-checks for ESM and CommonJS consumers without skipLibCheck", async () => {
		const usage = `const options: Options = { npmRegistryUrl: "https://registry.npmjs.org", disableCheckForTypesInDeps: true };
const pending: Promise<void> = bun(options);
checkForRelease({});
void pending;
`;
		const imports = `import bun, { checkForRelease, type Options } from "danger-plugin-bun";\n`;
		await writeFile(join(consumer, "dangerfile.mts"), imports + usage);
		await writeFile(join(consumer, "dangerfile.cts"), imports + usage);
		await writeFile(
			join(consumer, "tsconfig.json"),
			JSON.stringify({
				compilerOptions: {
					module: "nodenext",
					moduleResolution: "nodenext",
					strict: true,
					skipLibCheck: false,
					noEmit: true,
					types: [],
				},
				files: ["dangerfile.mts", "dangerfile.cts"],
			}),
		);
		expect(() => tsc("-p", join(consumer, "tsconfig.json"))).not.toThrow();
	});
});
