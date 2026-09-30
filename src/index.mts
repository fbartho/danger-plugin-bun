import { createRequire } from "node:module";
import type plugin from "./index.js";

export type { Options } from "./index.js";

// Node and Bun disagree on the default import of a CommonJS module that sets `__esModule`, so `require` reads it.
const {
	default: bun,
	checkForLockfileDiff,
	checkForRelease,
	checkForTypesInDeps,
	findNewDependencies,
} = createRequire(import.meta.url)("./index.js") as typeof plugin;
export {
	bun as default,
	checkForLockfileDiff,
	checkForRelease,
	checkForTypesInDeps,
	findNewDependencies,
};
