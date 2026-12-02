// Presentation helpers for the runtime-owned task usage summary.
//
// The numbers themselves come from the backend (`RuntimeTaskSessionUsage` on
// the session summary) and ultimately from the installed SDK. Nothing here
// resolves or guesses a model context window: when the runtime could not
// resolve one the helpers return "no percentage" so the UI shows tokens only.
import type { RuntimeTaskSessionUsage } from "@/runtime/types";

export type TaskUsageLike = RuntimeTaskSessionUsage | null | undefined;

export interface TaskUsageTotals {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	totalCost: number;
}

const TOKEN_UNITS = [
	{ threshold: 1_000_000, suffix: "M", divisor: 1_000_000 },
	{ threshold: 1_000, suffix: "k", divisor: 1_000 },
] as const;

const COST_FORMATTER = new Intl.NumberFormat("en-US", {
	style: "currency",
	currency: "USD",
	minimumFractionDigits: 2,
	maximumFractionDigits: 4,
});

/** True once at least one model request has reported usage for this task. */
export function hasRecordedTaskUsage(usage: TaskUsageLike): boolean {
	if (!usage) {
		return false;
	}
	return usage.inputTokens > 0 || usage.outputTokens > 0;
}

/** `1234` -> `1.2k`, `1200000` -> `1.2M`; small counts stay exact. */
export function formatTokenCount(tokens: number | null | undefined): string {
	if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens <= 0) {
		return "0";
	}
	const rounded = Math.trunc(tokens);
	for (const unit of TOKEN_UNITS) {
		if (rounded < unit.threshold) {
			continue;
		}
		const scaled = rounded / unit.divisor;
		// One decimal below 100 units keeps "1.2k" readable without "12.34k" noise.
		const text = scaled >= 100 ? Math.round(scaled).toString() : scaled.toFixed(1).replace(/\.0$/, "");
		return `${text}${unit.suffix}`;
	}
	return rounded.toString();
}

/**
 * Context window utilisation in `[0, 1]`, or `null` when either number is
 * unknown. An unknown window must never become a guessed percentage.
 */
export function computeContextUsageRatio(
	contextTokens: number | null | undefined,
	contextWindowTokens: number | null | undefined,
): number | null {
	if (typeof contextTokens !== "number" || !Number.isFinite(contextTokens) || contextTokens < 0) {
		return null;
	}
	if (typeof contextWindowTokens !== "number" || !Number.isFinite(contextWindowTokens) || contextWindowTokens <= 0) {
		return null;
	}
	return Math.min(1, contextTokens / contextWindowTokens);
}

/**
 * Compact card label: the context percentage when the window is known,
 * otherwise the used token count.
 */
export function formatTaskUsageLabel(usage: TaskUsageLike): { text: string; percent: number | null } | null {
	if (!hasRecordedTaskUsage(usage)) {
		return null;
	}
	const contextTokens = usage?.contextTokens ?? null;
	const ratio = computeContextUsageRatio(contextTokens, usage?.contextWindowTokens);
	if (ratio !== null) {
		const roundedPercent = Math.round(ratio * 100);
		return {
			// Never claim 0% for a non-empty context.
			text: roundedPercent === 0 ? "<1%" : `${roundedPercent}%`,
			percent: roundedPercent,
		};
	}
	return {
		text: formatTokenCount(contextTokens ?? usage?.inputTokens),
		percent: null,
	};
}

/**
 * USD cost, or `null` when the SDK could not resolve one.
 *
 * `totalCost === 0` is the "not resolved" sentinel for providers where no
 * provider-reported cost or catalog price exists. Rendering it as $0.00 would
 * be a wrong figure, so callers must hide the row instead.
 */
export function formatUsageCost(totalCost: number | null | undefined): string | null {
	if (typeof totalCost !== "number" || !Number.isFinite(totalCost) || totalCost <= 0) {
		return null;
	}
	return COST_FORMATTER.format(totalCost);
}

/** Sum the usage of several cards (one column, or one board). */
export function sumTaskUsage(usages: readonly TaskUsageLike[]): TaskUsageTotals {
	const totals: TaskUsageTotals = {
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		totalCost: 0,
	};
	for (const usage of usages) {
		if (!usage) {
			continue;
		}
		totals.inputTokens += usage.inputTokens;
		totals.outputTokens += usage.outputTokens;
		totals.cacheReadTokens += usage.cacheReadTokens;
		totals.cacheWriteTokens += usage.cacheWriteTokens;
		totals.totalCost += usage.totalCost;
	}
	return totals;
}
