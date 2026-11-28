// Canonical shape for the native Cline agent's SDK-side context compaction.
//
// The SDK owns the mechanism (`compaction` on the session start config): it
// summarises older turns once the provider request approaches the model's
// context window. Kanban only owns the preference, so this module keeps the
// defaults, clamping, and persistence shape in one place instead of letting the
// runtime-config, session-runtime, and session-metadata layers each invent
// their own.
import { z } from "zod";

/** Compaction strategies supported by `@clinebot/core` (`CoreCompactionStrategy`). */
export const runtimeClineContextCompactionStrategySchema = z.enum(["agentic", "basic"]);
export type RuntimeClineContextCompactionStrategy = z.infer<typeof runtimeClineContextCompactionStrategySchema>;

export const DEFAULT_CLINE_CONTEXT_COMPACTION_ENABLED = true;
export const DEFAULT_CLINE_CONTEXT_COMPACTION_STRATEGY: RuntimeClineContextCompactionStrategy = "agentic";
export const MIN_CLINE_CONTEXT_COMPACTION_RESERVE_TOKENS = 1_000;
export const MAX_CLINE_CONTEXT_COMPACTION_RESERVE_TOKENS = 1_000_000;
export const MIN_CLINE_CONTEXT_COMPACTION_PRESERVE_RECENT_TOKENS = 1_000;
export const MAX_CLINE_CONTEXT_COMPACTION_PRESERVE_RECENT_TOKENS = 1_000_000;

export interface RuntimeClineContextCompactionConfig {
	enabled: boolean;
	strategy: RuntimeClineContextCompactionStrategy;
	/**
	 * Tokens held back from the model window: compaction triggers once the
	 * request exceeds `contextWindow - reserveTokens`. `null` keeps the SDK's
	 * default threshold ratio, which is what makes the trigger scale with
	 * per-model context windows.
	 */
	reserveTokens: number | null;
	/** Recent tokens the summariser keeps verbatim. `null` keeps the SDK default. */
	preserveRecentTokens: number | null;
}

export const DEFAULT_RUNTIME_CLINE_CONTEXT_COMPACTION_CONFIG: RuntimeClineContextCompactionConfig = {
	enabled: DEFAULT_CLINE_CONTEXT_COMPACTION_ENABLED,
	strategy: DEFAULT_CLINE_CONTEXT_COMPACTION_STRATEGY,
	reserveTokens: null,
	preserveRecentTokens: null,
};

export const runtimeClineContextCompactionConfigSchema = z.object({
	enabled: z.boolean(),
	strategy: runtimeClineContextCompactionStrategySchema,
	reserveTokens: z.number().int().nullable(),
	preserveRecentTokens: z.number().int().nullable(),
});
export type RuntimeClineContextCompactionConfigPayload = z.infer<typeof runtimeClineContextCompactionConfigSchema>;

/**
 * Partial shape accepted from `~/.cline/kanban/config.json` and runtime-config
 * save requests. Normalization fills the gaps with the current/default values.
 */
export const runtimeClineContextCompactionConfigPatchSchema = z.object({
	enabled: z.boolean().optional(),
	strategy: runtimeClineContextCompactionStrategySchema.optional(),
	reserveTokens: z.number().int().nullable().optional(),
	preserveRecentTokens: z.number().int().nullable().optional(),
});
export type RuntimeClineContextCompactionConfigPatch = z.infer<typeof runtimeClineContextCompactionConfigPatchSchema>;

function normalizeTokenBudget(value: unknown, min: number, max: number, fallback: number | null): number | null {
	if (value === null) {
		return null;
	}
	if (typeof value !== "number" || !Number.isFinite(value)) {
		return fallback;
	}
	return Math.min(max, Math.max(min, Math.round(value)));
}

/**
 * Normalize a stored/patched compaction config. Invalid fields fall back to the
 * supplied base (defaults for a file read, the current value for an update), so
 * a partial object never silently flips unrelated settings.
 */
export function normalizeRuntimeClineContextCompactionConfig(
	value: unknown,
	fallback: RuntimeClineContextCompactionConfig = DEFAULT_RUNTIME_CLINE_CONTEXT_COMPACTION_CONFIG,
): RuntimeClineContextCompactionConfig {
	if (!value || typeof value !== "object") {
		return { ...fallback };
	}
	const record = value as Record<string, unknown>;
	return {
		enabled: typeof record.enabled === "boolean" ? record.enabled : fallback.enabled,
		strategy: record.strategy === "agentic" || record.strategy === "basic" ? record.strategy : fallback.strategy,
		reserveTokens: normalizeTokenBudget(
			record.reserveTokens,
			MIN_CLINE_CONTEXT_COMPACTION_RESERVE_TOKENS,
			MAX_CLINE_CONTEXT_COMPACTION_RESERVE_TOKENS,
			fallback.reserveTokens,
		),
		preserveRecentTokens: normalizeTokenBudget(
			record.preserveRecentTokens,
			MIN_CLINE_CONTEXT_COMPACTION_PRESERVE_RECENT_TOKENS,
			MAX_CLINE_CONTEXT_COMPACTION_PRESERVE_RECENT_TOKENS,
			fallback.preserveRecentTokens,
		),
	};
}

export function areRuntimeClineContextCompactionConfigsEqual(
	left: RuntimeClineContextCompactionConfig,
	right: RuntimeClineContextCompactionConfig,
): boolean {
	return (
		left.enabled === right.enabled &&
		left.strategy === right.strategy &&
		left.reserveTokens === right.reserveTokens &&
		left.preserveRecentTokens === right.preserveRecentTokens
	);
}

/** True when the config carries no override worth persisting. */
export function isDefaultRuntimeClineContextCompactionConfig(config: RuntimeClineContextCompactionConfig): boolean {
	return areRuntimeClineContextCompactionConfigsEqual(config, DEFAULT_RUNTIME_CLINE_CONTEXT_COMPACTION_CONFIG);
}

/**
 * Drop default values so the config file and SDK session metadata only record
 * the user's overrides.
 */
export function toPersistedRuntimeClineContextCompactionConfig(
	config: RuntimeClineContextCompactionConfig,
): RuntimeClineContextCompactionConfigPatch {
	const patch: RuntimeClineContextCompactionConfigPatch = {};
	if (config.enabled !== DEFAULT_RUNTIME_CLINE_CONTEXT_COMPACTION_CONFIG.enabled) {
		patch.enabled = config.enabled;
	}
	if (config.strategy !== DEFAULT_RUNTIME_CLINE_CONTEXT_COMPACTION_CONFIG.strategy) {
		patch.strategy = config.strategy;
	}
	if (config.reserveTokens !== DEFAULT_RUNTIME_CLINE_CONTEXT_COMPACTION_CONFIG.reserveTokens) {
		patch.reserveTokens = config.reserveTokens;
	}
	if (config.preserveRecentTokens !== DEFAULT_RUNTIME_CLINE_CONTEXT_COMPACTION_CONFIG.preserveRecentTokens) {
		patch.preserveRecentTokens = config.preserveRecentTokens;
	}
	return patch;
}
