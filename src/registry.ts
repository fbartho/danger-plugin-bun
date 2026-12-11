import type { DangerDSLType } from "danger";
import { rcompare, valid } from "semver";

declare const danger: DangerDSLType;

export const DEFAULT_REGISTRY_URL = "https://registry.npmjs.org";
const README_CHARACTER_LIMIT = 10_000;

/** A cell in the registry table; values are HTML-safe. */
export type RegistryTableCell =
	| { kind: "field"; label: string; value: string; columnSpan?: number }
	| { kind: "html"; html: string }
	| { kind: "usedIn" };

/** A package's registry table, waiting only for the `package.json` paths that fill its `usedIn` cell. */
export interface RegistrySummary {
	rows: RegistryTableCell[][];
	readmeSection: string;
}

export interface RegistryAccess {
	/** Base URL; {@link DEFAULT_REGISTRY_URL} when unset. */
	url?: string;
	/** Sent as a bearer token. */
	authToken?: string;
}

type License = string | { type?: string };

interface PackumentVersion {
	license?: License;
	dependencies?: Record<string, string>;
}

/** The fields of an npm registry packument that the table reads. */
export interface Packument {
	description?: string;
	author?: string | { name?: string };
	license?: License;
	homepage?: string;
	keywords?: string[];
	time?: { created?: string; modified?: string };
	"dist-tags"?: { latest?: string };
	versions?: Record<string, PackumentVersion | undefined>;
	maintainers?: unknown[];
	readme?: string;
}

export const escapeHTML = (text: string): string =>
	text
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");

/** Escapes `@` too, so GitHub does not read a scoped package name as a mention. */
export const escapePackageName = (name: string): string =>
	escapeHTML(name).replaceAll("@", "&#64;");

const npmPackageURL = (name: string): string =>
	`https://www.npmjs.com/package/${name}`;

export const packageLink = (name: string): string =>
	`<a href='${escapeHTML(npmPackageURL(name))}'><code>${escapePackageName(name)}</code></a>`;

/** Collapses every run of whitespace holding a line break into one space. */
const oneLine = (text: string): string => text.replace(/\s*[\r\n]+\s*/g, " ");

/**
 * Registry text as HTML for a table cell, or `undefined` when it is not a string. It stays on one line, so a blank
 * line cannot end the HTML block, and its `@` is escaped, so it cannot mention anyone.
 */
const registryText = (text: unknown): string | undefined =>
	typeof text === "string" ? escapePackageName(oneLine(text)) : undefined;

/** The packument's homepage on one line, else the package's npmjs.com page. */
const homepageOf = (
	packument: Packument | undefined,
	registryName: string,
): string =>
	typeof packument?.homepage === "string" && packument.homepage
		? oneLine(packument.homepage)
		: npmPackageURL(registryName);

/** Lets a long URL wrap after each slash, so it cannot widen the table. */
const wrappableURL = (url: string): string =>
	escapeHTML(url).replace(/(\/+)/g, "$1<wbr/>");

const licenseName = (license: License | undefined): string | undefined =>
	typeof license === "string" ? license : license?.type;

/** The top-level license, else the license of the newest version that declares one. */
const findLicense = (packument: Packument): string | undefined => {
	const topLevel = licenseName(packument.license);
	if (topLevel) {
		return topLevel;
	}
	const versions = packument.versions ?? {};
	const newestFirst = Object.keys(versions)
		.filter((version) => valid(version))
		.sort(rcompare);
	for (const version of newestFirst) {
		const license = licenseName(versions[version]?.license);
		if (license) {
			return license;
		}
	}
	return undefined;
};

const authorName = (author: Packument["author"]): string | undefined => {
	if (typeof author === "string") {
		return author.split("<")[0]?.trim() || undefined;
	}
	return author?.name;
};

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const RELATIVE_TIME_UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
	["year", 365.25 * DAY],
	["month", 30.4375 * DAY],
	["week", 7 * DAY],
	["day", DAY],
	["hour", HOUR],
	["minute", MINUTE],
];
const relativeTimeFormat = new Intl.RelativeTimeFormat("en", {
	numeric: "always",
});

export const timeAgo = (date: Date, now: Date = new Date()): string => {
	const elapsed = date.getTime() - now.getTime();
	for (const [unit, milliseconds] of RELATIVE_TIME_UNITS) {
		if (Math.abs(elapsed) >= milliseconds) {
			return relativeTimeFormat.format(
				Math.round(elapsed / milliseconds),
				unit,
			);
		}
	}
	return relativeTimeFormat.format(Math.round(elapsed / 1000), "second");
};

const timeAgoIfValid = (timestamp: string | undefined): string | undefined =>
	timestamp && !Number.isNaN(Date.parse(timestamp))
		? timeAgo(new Date(timestamp))
		: undefined;

/** The registry rejects an encoded `@`, so only the scope's slash is encoded. */
export const packumentURL = (
	name: string,
	registryURL: string = DEFAULT_REGISTRY_URL,
): string =>
	`${registryURL.replace(/\/+$/, "")}/${encodeURIComponent(name).replace("%40", "@")}`;

export const fetchPackument = async (
	name: string,
	registry: RegistryAccess,
): Promise<Packument | undefined> => {
	const headers: Record<string, string> = { Accept: "application/json" };
	if (registry.authToken) {
		headers.Authorization = `Bearer ${registry.authToken}`;
	}
	try {
		const response = await fetch(packumentURL(name, registry.url), {
			headers,
		});
		if (!response.ok) {
			return undefined;
		}
		return (await response.json()) as Packument;
	} catch {
		return undefined;
	}
};

const field = (
	label: string,
	value: string,
	columnSpan?: number,
): RegistryTableCell => ({ kind: "field", label, value, columnSpan });

const renderReadmeSection = (readme: string | undefined): string => {
	if (!readme) {
		return "";
	}
	if (readme.length >= README_CHARACTER_LIMIT) {
		return "This README is too long to show.";
	}
	return `
<details>
<summary><code>README</code></summary><br/>

${readme}

</details>
`;
};

/**
 * Fetches `registryName` from the registry and lays out its table under the heading `displayName`;
 * the two differ for an `npm:` alias.
 */
export const fetchRegistrySummary = async (
	displayName: string,
	registryName: string = displayName,
	registry: RegistryAccess = {},
): Promise<RegistrySummary | undefined> => {
	const packument = await fetchPackument(registryName, registry);
	if (!packument) {
		return undefined;
	}

	// Two columns: a wider table overflows the viewport on mobile.
	const rows: RegistryTableCell[][] = [];

	const homepage = homepageOf(packument, registryName);
	const homepageLink = (text: string) =>
		`<a href="${escapeHTML(homepage)}">${text}</a>`;
	rows.push([
		{
			kind: "html",
			html: `<h2>${homepageLink(escapePackageName(displayName))}</h2>`,
		},
		{ kind: "usedIn" },
	]);

	rows.push([
		field("Author", registryText(authorName(packument.author)) ?? "Unknown"),
		field("Description", registryText(packument.description) ?? ""),
	]);

	const license = registryText(findLicense(packument));
	rows.push([
		field("License", license || "<b>NO LICENSE FOUND</b>"),
		field("Homepage", homepageLink(wrappableURL(homepage))),
	]);

	const keywords = Array.isArray(packument.keywords)
		? packument.keywords.flatMap((keyword) => registryText(keyword) ?? [])
		: [];
	if (keywords.length) {
		rows.push([field("Keywords", danger.utils.sentence(keywords), 2)]);
	}

	const created = timeAgoIfValid(packument.time?.created) ?? "Unknown";
	const updated = timeAgoIfValid(packument.time?.modified) ?? created;
	rows.push([field("Updated", updated), field("Created", created)]);

	const latest = packument["dist-tags"]?.latest;
	const maintainerCount = packument.maintainers?.length ?? 0;
	const releaseCells: RegistryTableCell[] = [];
	if (latest) {
		const releaseCount = Object.keys(packument.versions ?? {}).length;
		releaseCells.push(
			field("Releases", String(releaseCount), maintainerCount ? 1 : 2),
		);
	}
	if (maintainerCount) {
		releaseCells.push(
			field("Maintainers", String(maintainerCount), latest ? 1 : 2),
		);
	}
	rows.push(releaseCells);

	const directDependencies = Object.keys(
		(latest && packument.versions?.[latest]?.dependencies) || {},
	);
	if (directDependencies.length) {
		rows.push([
			field(
				"Direct <wbr/>Dependencies",
				directDependencies.map(packageLink).join(", <wbr/>"),
				2,
			),
		]);
	}

	return { rows, readmeSection: renderReadmeSection(packument.readme) };
};

const renderTableCell = (cell: RegistryTableCell, usedIn: string[]): string => {
	let html: string;
	let columnSpan = 1;
	switch (cell.kind) {
		case "field":
			html = `<b>${cell.label}:</b> <wbr/>${cell.value}`;
			columnSpan = cell.columnSpan ?? 1;
			break;
		case "html":
			html = cell.html;
			break;
		case "usedIn": {
			const paths = usedIn
				.map((path) => `<code>${escapeHTML(path)}</code>`)
				.join(", ");
			html = `<i>Used in ${paths}</i>`;
			break;
		}
	}
	const attributes = columnSpan > 1 ? ` colspan="${columnSpan}"` : "";
	return `<td${attributes}> ${html} </td>`;
};

const renderTable = (rows: RegistryTableCell[][], usedIn: string[]): string => {
	const renderedRows = rows.map(
		(cells) =>
			`<tr>${cells.map((cell) => renderTableCell(cell, usedIn)).join("")}</tr>`,
	);
	return `<table>\n${renderedRows.join("\n")}\n</table>`;
};

/** Renders a dependency's table and README section, listing the `package.json` files that add it. */
export const renderRegistryTable = (
	summary: RegistrySummary,
	usedIn: string[],
): string => `${renderTable(summary.rows, usedIn)}\n${summary.readmeSection}\n`;

/** A `package.json` that adds a dependency, with the name and specifier it adds it under. */
export interface AddedIn {
	path: string;
	/** The dependency's key in the `package.json`, which differs from the registry name for an `npm:` alias. */
	name?: string;
	specifier?: string;
	/** The catalog entry a `catalog:` specifier refers to. */
	catalogEntry?: string;
}

const renderAddedIn = (
	{ path, name, specifier, catalogEntry }: AddedIn,
	registryName: string,
): string => {
	const alias =
		name === undefined || name === registryName
			? ""
			: ` as <code>${escapePackageName(name)}</code>`;
	if (specifier === undefined) {
		return `<code>${escapeHTML(path)}</code>${alias}`;
	}
	const resolved =
		catalogEntry === undefined
			? ""
			: ` → <code>${escapePackageName(catalogEntry)}</code>`;
	return `<code>${escapeHTML(path)}</code>${alias} (<code>${escapePackageName(specifier)}</code>${resolved})`;
};

/** What the compact table shows for one new registry package. */
export interface CompactTableInput {
	registryName: string;
	/** Missing when the registry lookup failed. */
	packument?: Packument;
	addedIn: AddedIn[];
	/** HTML describing where the install tree already holds the package. */
	installTree?: string;
}

/** Renders a new registry package's compact table, leaving out the rows a missing packument cannot fill. */
export const renderCompactTable = ({
	registryName,
	packument,
	addedIn,
	installTree,
}: CompactTableInput): string => {
	const homepage = homepageOf(packument, registryName);
	const rows: RegistryTableCell[][] = [
		[
			{
				kind: "html",
				html: `<h2><a href="${escapeHTML(homepage)}">${escapePackageName(registryName)}</a></h2>`,
			},
			{
				kind: "html",
				html: `<i>Added to ${addedIn.map((entry) => renderAddedIn(entry, registryName)).join(", ")}</i>`,
			},
		],
	];

	if (packument) {
		const description = registryText(packument.description);
		if (description) {
			rows.push([field("Description", description, 2)]);
		}

		const license = registryText(findLicense(packument));
		rows.push([
			field("Author", registryText(authorName(packument.author)) ?? "Unknown"),
			field("License", license || "<b>NO LICENSE FOUND</b>"),
		]);

		const created = timeAgoIfValid(packument.time?.created) ?? "Unknown";
		const updated = timeAgoIfValid(packument.time?.modified) ?? created;
		rows.push([field("Created", created), field("Updated", updated)]);

		const latest = packument["dist-tags"]?.latest;
		const directDependencyCount = Object.keys(
			(latest && packument.versions?.[latest]?.dependencies) || {},
		).length;
		const dependenciesURL = `${npmPackageURL(registryName)}?activeTab=dependencies`;
		rows.push([
			field("Maintainers", String(packument.maintainers?.length ?? 0)),
			field(
				"Direct <wbr/>Dependencies",
				directDependencyCount
					? `<a href="${escapeHTML(dependenciesURL)}">${directDependencyCount}</a>`
					: "0",
			),
		]);
	}

	if (installTree) {
		rows.push([field("Install tree", installTree, 2)]);
	}

	return renderTable(rows, []);
};
