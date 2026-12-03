/**
 * Types for `scripts/esbuild-options.mjs`. `build.mjs` owns the production
 * bundle and the integration-test global setup reuses the same CLI options, so
 * TypeScript needs a declaration file (the repo does not enable `allowJs`).
 */
import type { BuildOptions } from "esbuild";

export declare const external: string[];
export declare const define: Record<string, string>;

export declare function createCliBuildOptions(outfile: string, overrides?: BuildOptions): BuildOptions;
export declare function createIndexBuildOptions(outfile: string): BuildOptions;
