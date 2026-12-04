/**
 * Types for `scripts/rebuild.mjs`, which exports its pure parts so TypeScript
 * tests can drive argument parsing, artefact verification, the health-poll loop
 * and the directory swap directly (the repo does not enable `allowJs`).
 */

export declare const DEFAULT_RUNTIME_HOST: string;
export declare const DEFAULT_RUNTIME_PORT: number;
export declare const DEFAULT_HEALTH_TIMEOUT_MS: number;
export declare const DEFAULT_HEALTH_INTERVAL_MS: number;
export declare const REQUIRED_ARTIFACTS: readonly string[];

export interface RebuildOptions {
	help: boolean;
	restart: boolean;
	restartCommand: string | null;
	healthUrl: string;
	healthTimeoutMs: number;
}

export interface HealthProbeResponse {
	status: number;
}

export interface PollHealthOptions {
	url: string;
	timeoutMs?: number;
	intervalMs?: number;
	fetchImpl?: (url: string) => Promise<HealthProbeResponse>;
	now?: () => number;
	sleep?: (milliseconds: number) => Promise<void>;
	log?: (message: string) => void;
}

export interface PollHealthResult {
	ok: boolean;
	attempts: number;
	lastStatus: number | null;
	lastError: string | null;
	elapsedMs: number;
}

export interface SwapBuildIntoPlaceOptions {
	stagingDir: string;
	distDir: string;
	previousDir: string;
	log?: (message: string) => void;
}

export declare function resolveDefaultHealthUrl(env?: NodeJS.ProcessEnv): string;
export declare function parseRebuildArgs(argv: string[], env?: NodeJS.ProcessEnv): RebuildOptions;
export declare function findMissingArtifacts(outputDir: string): string[];
export declare function isHealthResponseOk(status: number): boolean;
export declare function pollHealth(options: PollHealthOptions): Promise<PollHealthResult>;
export declare function swapBuildIntoPlace(options: SwapBuildIntoPlaceOptions): void;
