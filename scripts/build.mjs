import * as esbuild from "esbuild";

import { createCliBuildOptions, createIndexBuildOptions } from "./esbuild-options.mjs";

await Promise.all([
	// CLI binary
	esbuild.build(createCliBuildOptions("dist/cli.js")),
	// Library export
	esbuild.build(createIndexBuildOptions("dist/index.js")),
]);

console.log("esbuild: bundled dist/cli.js and dist/index.js");
