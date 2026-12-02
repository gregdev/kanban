// Accumulated token and cost usage for native Cline task sessions.
//
// The installed SDK is the source of truth: `accumulateUsageTotals` owns the
// arithmetic and `Llms.getModelsForProvider` owns the model catalog, so this
// module only adapts the SDK's `usage` agent event into the persisted summary
// shape. There is deliberately no local model -> context-window table: a model
// the installed catalog does not know keeps `contextWindowTokens: null` and the
// UI falls back to showing tokens instead of a percentage.
import { accumulateUsageTotals, createInitialAccumulatedUsage } from "@clinebot/core";
import type { RuntimeTaskSessionUsage } from "../core/api-contract";

/**
 * The subset of the SDK `usage` agent event (`AgentUsageEvent`) this module
 * reads. The event reports per-request deltas, not cumulative totals, so it can
 * be accumulated with `accumulateUsageTotals` even across a session restart
 * that resets the SDK's own counters.
 */
export interface ClineSdkUsageAgentEvent {
	inputTokens?: number;
	outputTokens?: number;
	cacheReadTokens?: number;
	cacheWriteTokens?: number;
	/** Cost of this request in USD, when the provider or catalog pricing resolves one. */
	cost?: number;
}

/** Fresh usage for a task that has not made a model request yet. */
export function createInitialSessionUsage(contextWindowTokens: number | null = null): RuntimeTaskSessionUsage {
	return {
		...createInitialAccumulatedUsage(),
		contextTokens: null,
		contextWindowTokens,
	};
}

function readTokenDelta(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		return 0;
	}
	return Math.max(0, Math.trunc(value));
}

function readCostDelta(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		return undefined;
	}
	return value;
}

/**
 * Fold one SDK `usage` event into the task's accumulated usage.
 *
 * `contextTokens` mirrors the SDK's `getCurrentContextSize` rule (the input
 * tokens of the most recent assistant request, skipped while a request reports
 * none) without needing the message array: the usage event carries the same
 * per-request input count. `accumulateUsageTotals` clamps negative deltas to
 * zero, which is what keeps a restarted SDK session from subtracting tokens.
 */
export function applyClineUsageAgentEvent(
	current: RuntimeTaskSessionUsage | null | undefined,
	event: ClineSdkUsageAgentEvent,
): RuntimeTaskSessionUsage {
	const baseline = current ?? createInitialSessionUsage();
	const requestInputTokens = readTokenDelta(event.inputTokens);
	const totals = accumulateUsageTotals(baseline, {
		inputTokens: requestInputTokens,
		outputTokens: readTokenDelta(event.outputTokens),
		cacheReadTokens: readTokenDelta(event.cacheReadTokens),
		cacheWriteTokens: readTokenDelta(event.cacheWriteTokens),
		totalCost: readCostDelta(event.cost),
	});
	return {
		...totals,
		contextTokens: requestInputTokens > 0 ? requestInputTokens : (baseline.contextTokens ?? null),
		contextWindowTokens: baseline.contextWindowTokens ?? null,
	};
}
