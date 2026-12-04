/**
 * Types for `scripts/rebuild.mjs`, which exports its pure parts so TypeScript
 * tests can drive argument parsing, the restart-command decision, the
 * remembered-command file, artefact verification, the health-poll loop and the
 * directory swap directly (the repo does not enable `allowJs`).
 */

export declare const DEFAULT_RUNTIME_HOST: string;
export declare const DEFAULT_RUNTIME_PORT: number;
export declare const DEFAULT_HEALTH_TIMEOUT_MS: number;
export declare const DEFAULT_HEALTH_INTERVAL_MS: number;
export declare const REBUILD_STATE_RELATIVE_PATH: string;
export declare const REQUIRED_ARTIFACTS: readonly string[];

/** Which layer supplied the restart command, highest precedence first. */
export type RestartCommandSource = "flag" | "env" | "remembered";

export interface RebuildOptions {
	help: boolean;
	/** Print the effective configuration and exit without building. */
	show: boolean;
	/** Delete the remembered restart command and exit without building. */
	forget: boolean;
	restart: boolean;
	restartCommand: string | null;
	/** `"flag"` / `"env"` when the command was supplied explicitly, else null. */
	restartCommandSource: "flag" | "env" | null;
	healthUrl: string;
	healthTimeoutMs: number;
}

export interface ResolvedRestartCommand {
	command: string | null;
	source: RestartCommandSource | null;
}

export interface RememberedRestartCommand {
	command: string | null;
	/** One line describing why a present-but-unusable file was ignored. */
	warning: string | null;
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
export declare function resolveRestartCommand(input?: {
	flagCommand?: string | null;
	envCommand?: string | null;
	rememberedCommand?: string | null;
}): ResolvedRestartCommand;
export declare function planRestartCommand(
	options: Pick<RebuildOptions, "restartCommand" | "restartCommandSource">,
	rememberedCommand: string | null,
): ResolvedRestartCommand;
export declare function describeRestartCommandSource(source: RestartCommandSource | null): string | null;
export declare function shouldRememberRestartCommand(input?: {
	restart?: boolean;
	source?: RestartCommandSource | null;
	exitCode?: number | null;
}): boolean;
export declare function resolveRebuildStatePath(repoRoot: string): string;
export declare function readRememberedRestartCommand(filePath: string): RememberedRestartCommand;
export declare function rememberRestartCommand(filePath: string, command: string): string;
export declare function forgetRememberedRestartCommand(filePath: string): boolean;
export declare function formatEffectiveConfig(input: {
	restart: boolean;
	restartCommand: string | null;
	restartSource: RestartCommandSource | null;
	healthUrl: string;
	healthTimeoutMs: number;
	statePath: string;
	remembered: boolean;
}): string[];
export declare function findMissingArtifacts(outputDir: string): string[];
export declare function isHealthResponseOk(status: number): boolean;
export declare function pollHealth(options: PollHealthOptions): Promise<PollHealthResult>;
export declare function swapBuildIntoPlace(options: SwapBuildIntoPlaceOptions): void;
