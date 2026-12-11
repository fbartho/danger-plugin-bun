import { mock, spyOn } from "bun:test";
import type { ChildProcess, ExecFileException } from "node:child_process";
import * as childProcess from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { JSONDiff } from "danger";
import { diffToGitJSONDSL } from "danger/distribution/platforms/git/diffToGitJSONDSL";
import { gitJSONToGitDSL } from "danger/distribution/platforms/git/gitJSONToGitDSL";
import type { StructuredDiff } from "../baseManifests";

const PACKUMENTS_DIRECTORY = join(__dirname, "..", "fixtures", "packuments");

/** Danger's own `JSONDiffForFile` for a `package.json` changing from `before` to `after`. */
export const dangerJSONDiff = (
	before: object,
	after: object,
): Promise<JSONDiff> =>
	gitJSONToGitDSL(
		{
			modified_files: ["package.json"],
			created_files: [],
			deleted_files: [],
			commits: [],
		},
		{
			baseSHA: "base",
			headSHA: "head",
			getFileContents: (_path, _repo, sha) =>
				Promise.resolve(JSON.stringify(sha === "base" ? before : after)),
		},
	).JSONDiffForFile("package.json");

/** Danger's own `structuredDiffForFile` for `path` in the unified `diff`, as GitHub's pull request diff carries it. */
export const dangerStructuredDiff = (
	diff: string,
	path: string,
): Promise<StructuredDiff | null> =>
	gitJSONToGitDSL(diffToGitJSONDSL(diff, []), {
		baseSHA: "base",
		headSHA: "head",
		getFileContents: () => Promise.resolve(""),
		getFullDiff: () => Promise.resolve(diff),
	}).structuredDiffForFile(path);

/** Danger's `utils.sentence`: "a, b and c". */
export const sentence = (items: string[]): string =>
	items.length < 2
		? items.join("")
		: `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;

export interface FakeGit {
	modified_files: string[];
	created_files: string[];
	deleted_files: string[];
	JSONDiffForFile: (path: string) => Promise<JSONDiff>;
	structuredDiffForFile: (path: string) => Promise<StructuredDiff | null>;
}

/** Installs the globals Danger's runner provides, backed by mocks. */
export const installDangerGlobals = (git: Partial<FakeGit> = {}) => {
	const fakeGit: FakeGit = {
		modified_files: [],
		created_files: [],
		deleted_files: [],
		JSONDiffForFile: mock((_path: string) => Promise.resolve({})),
		structuredDiffForFile: mock((_path: string) =>
			Promise.resolve<StructuredDiff | null>(null),
		),
		...git,
	};
	const globals = {
		message: mock((_message: string) => {}),
		warn: mock((_message: string) => {}),
		fail: mock((_message: string) => {}),
		markdown: mock((_message: string) => {}),
		danger: { utils: { sentence }, git: fakeGit },
	};
	Object.assign(globalThis, globals);
	return globals;
};

export const uninstallDangerGlobals = (): void => {
	for (const name of [
		"message",
		"warn",
		"fail",
		"markdown",
		"danger",
		"peril",
	]) {
		Reflect.deleteProperty(globalThis, name);
	}
};

type FetchFunction = (
	input: string | URL | Request,
	init?: RequestInit,
) => Promise<Response>;

export const requestURL = (
	input: string | URL | Request | undefined,
): string =>
	input instanceof Request
		? input.url
		: typeof input === "string"
			? input
			: (input?.href ?? "");

const readPackument = (name: string): Promise<string> =>
	readFile(join(PACKUMENTS_DIRECTORY, `${name}.json`), "utf8");

const servePackument: FetchFunction = async (input) => {
	const name = decodeURIComponent(requestURL(input).split("/").pop() ?? "");
	const body = await readPackument(name).catch(() => readPackument("widget"));
	return new Response(body, {
		status: 200,
		headers: { "Content-Type": "application/json" },
	});
};

/**
 * Replaces the global `fetch` with a mock serving `src/fixtures/packuments/<name>.json`,
 * or the `widget` packument for a name without a fixture.
 */
export const mockRegistry = () => {
	const fetchMock = mock<FetchFunction>(servePackument);
	const spy = spyOn(globalThis, "fetch").mockImplementation(((
		input: string | URL | Request,
		init?: RequestInit,
	) => fetchMock(input, init)) as unknown as typeof fetch);
	return Object.assign(fetchMock, { restore: () => spy.mockRestore() });
};

type ExecFileCallback = (
	error: ExecFileException | null,
	stdout: string,
	stderr: string,
) => void;
export type ExecFileResponder = (
	file: string,
	args: readonly string[],
	options: { cwd?: string },
) => {
	error?: Partial<ExecFileException>;
	stdout?: string;
};

const answerWithPackageName: ExecFileResponder = (_file, args) => ({
	stdout: `${args.at(-1)}@1.0.0\n`,
});

/** Replaces `execFile` with a responder that answers every call synchronously. */
export const mockExecFile = (
	responder: ExecFileResponder = answerWithPackageName,
) =>
	spyOn(childProcess, "execFile").mockImplementation(((
		file: string,
		args: readonly string[],
		options: { cwd?: string },
		callback: ExecFileCallback,
	) => {
		const { error, stdout = "" } = responder(file, args, options);
		callback(
			error
				? (Object.assign(
						new Error(error.message ?? "failed"),
						error,
					) as ExecFileException)
				: null,
			stdout,
			"",
		);
		return {} as ChildProcess;
	}) as unknown as typeof childProcess.execFile);

/** Makes a fresh temporary directory the working directory; the returned function restores and removes it. */
export const enterCheckout = async (): Promise<() => Promise<void>> => {
	const previous = process.cwd();
	const root = await mkdtemp(join(tmpdir(), "danger-plugin-bun-"));
	process.chdir(root);
	return async () => {
		process.chdir(previous);
		await rm(root, { recursive: true, force: true });
	};
};

/** Writes `files`, keyed by path relative to the working directory. */
export const writeFiles = async (
	files: Record<string, string>,
): Promise<void> => {
	for (const [path, contents] of Object.entries(files)) {
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, contents);
	}
};
