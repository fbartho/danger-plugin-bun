import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	setSystemTime,
} from "bun:test";
import {
	fetchRegistrySummary,
	packumentURL,
	renderRegistryTable,
	timeAgo,
} from "./registry";
import {
	installDangerGlobals,
	mockRegistry,
	requestURL,
	uninstallDangerGlobals,
} from "./test-support/dangerGlobals";

const FROZEN_TIME = new Date("2026-01-15T00:00:00.000Z");

let registry: ReturnType<typeof mockRegistry>;

beforeEach(() => {
	installDangerGlobals();
	registry = mockRegistry();
	setSystemTime(FROZEN_TIME);
});

afterEach(() => {
	uninstallDangerGlobals();
	registry.restore();
	setSystemTime();
});

const servePackument = (packument: object) =>
	registry.mockImplementation(() => Promise.resolve(Response.json(packument)));

const renderFor = async (name: string): Promise<string> => {
	const summary = await fetchRegistrySummary(name);
	if (!summary) {
		throw new Error(`no registry data for ${name}`);
	}
	return renderRegistryTable(summary, ["package.json"]);
};

describe("fetchRegistrySummary", () => {
	it("renders every field of a complete packument", async () => {
		expect(await renderFor("widget")).toMatchSnapshot();
	});

	it("falls back to the newest version that declares a license", async () => {
		const rendered = await renderFor("sprocket");
		expect(rendered).toContain("<b>License:</b> <wbr/>ISC");
		expect(rendered).not.toContain("UNLICENSED");
	});

	it("shows direct dependencies for a package without keywords", async () => {
		const rendered = await renderFor("sprocket");
		expect(rendered).not.toContain("Keywords");
		expect(rendered).toContain(
			`<tr><td colspan="2"> <b>Direct <wbr/>Dependencies:</b> <wbr/><a href='https://www.npmjs.com/package/left-pad'><code>left-pad</code></a> </td></tr>`,
		);
	});

	it("closes the italic tag around the package list and uses a valid line break before the README", async () => {
		const rendered = await renderFor("sprocket");
		expect(rendered).toContain("<i>Used in <code>package.json</code></i>");
		expect(rendered).toContain("<summary><code>README</code></summary><br/>");
		expect(rendered).not.toContain("</br>");
	});

	it("escapes registry text so it cannot break the table", async () => {
		servePackument({
			description: "</td></table><img src=x>",
			author: "Eve <eve@example.com>",
			license: { type: "MIT & more" },
			keywords: ["<b>"],
			homepage: 'https://example.com/"onmouseover="x',
		});
		const rendered = await renderFor("pkg");
		expect(rendered).toContain(
			"<b>Description:</b> <wbr/>&lt;/td&gt;&lt;/table&gt;&lt;img src=x&gt;",
		);
		expect(rendered).toContain("<b>Author:</b> <wbr/>Eve </td>");
		expect(rendered).toContain("<b>License:</b> <wbr/>MIT &amp; more");
		expect(rendered).toContain("<b>Keywords:</b> <wbr/>&lt;b&gt;");
		expect(rendered).toContain(
			'href="https://example.com/&quot;onmouseover=&quot;x"',
		);
	});

	it("keeps registry prose on one line with no live mention", async () => {
		servePackument({
			description: "Draws\n\n@org/team",
			author: { name: "Mallory\r\n\r\n@org/admins" },
			license: "MIT\n\n@org/legal",
			keywords: ["canvas\n\n@org/design"],
			homepage: "https://example.com/\n\nwidget",
		});
		const table = (await renderFor("pkg")).split("</table>")[0] ?? "";
		expect(table).toContain("<b>Description:</b> <wbr/>Draws &#64;org/team");
		expect(table).toContain("<b>Author:</b> <wbr/>Mallory &#64;org/admins");
		expect(table).toContain("<b>License:</b> <wbr/>MIT &#64;org/legal");
		expect(table).toContain("<b>Keywords:</b> <wbr/>canvas &#64;org/design");
		expect(table).toContain('href="https://example.com/ widget"');
		expect(table).not.toContain("@org");
		expect(table).not.toMatch(/\n\s*\n/);
	});

	it("marks a package with no license anywhere", async () => {
		servePackument({
			versions: { "1.0.0": {} },
			"dist-tags": { latest: "1.0.0" },
		});
		expect(await renderFor("pkg")).toContain(
			"<b>License:</b> <wbr/><b>NO LICENSE FOUND</b>",
		);
	});

	it("returns nothing when the registry does not know the package", async () => {
		registry.mockImplementation(() =>
			Promise.resolve(new Response("Not found", { status: 404 })),
		);
		expect(await fetchRegistrySummary("pkg")).toBeUndefined();
	});

	it("uses the global fetch with the configured registry and auth token", async () => {
		await fetchRegistrySummary("widget", "widget", {
			url: "https://npm.example.com/",
			authToken: "secret-token",
		});
		expect(registry).toHaveBeenCalledTimes(1);
		const [url, init] = registry.mock.calls[0] ?? [];
		expect(requestURL(url)).toBe("https://npm.example.com/widget");
		expect(init?.headers).toMatchObject({
			Authorization: "Bearer secret-token",
		});
	});

	it("sends no authorization header without a token", async () => {
		await fetchRegistrySummary("widget");
		expect(registry.mock.calls[0]?.[1]?.headers).not.toHaveProperty(
			"Authorization",
		);
	});

	it("renders the README only under the size limit", async () => {
		servePackument({ readme: "x".repeat(10_000) });
		const rendered = await renderFor("pkg");
		expect(rendered).toContain("This README is too long to show.");
		expect(rendered).not.toContain("<details>");
	});
});

describe("packumentURL", () => {
	it("keeps the scope's @ and encodes the slash", () => {
		expect(packumentURL("@types/node")).toBe(
			"https://registry.npmjs.org/@types%2Fnode",
		);
	});
});

describe("timeAgo", () => {
	it.each([
		["2021-01-10T00:00:00.000Z", "5 years ago"],
		["2025-10-10T00:00:00.000Z", "3 months ago"],
		["2025-12-31T00:00:00.000Z", "2 weeks ago"],
		["2026-01-13T00:00:00.000Z", "2 days ago"],
		["2026-01-14T21:00:00.000Z", "3 hours ago"],
		["2026-01-14T23:55:00.000Z", "5 minutes ago"],
		["2026-01-14T23:59:30.000Z", "30 seconds ago"],
	])("formats %p", (timestamp, expected) => {
		expect(timeAgo(new Date(timestamp))).toBe(expected);
	});
});
