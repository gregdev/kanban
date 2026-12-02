import { describe, expect, it } from "vitest";
import {
	computeContextUsageRatio,
	formatTaskUsageLabel,
	formatTokenCount,
	formatUsageCost,
	hasRecordedTaskUsage,
	sumTaskUsage,
	type TaskUsageLike,
} from "./task-usage";
import type { RuntimeTaskSessionUsage } from "@/runtime/types";

function usage(patch: Partial<RuntimeTaskSessionUsage> = {}): RuntimeTaskSessionUsage {
	return {
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		totalCost: 0,
		contextTokens: null,
		contextWindowTokens: null,
		...patch,
	};
}

describe("formatTokenCount", () => {
	it("keeps small counts exact", () => {
		expect(formatTokenCount(0)).toBe("0");
		expect(formatTokenCount(42)).toBe("42");
		expect(formatTokenCount(999)).toBe("999");
	});

	it("abbreviates thousands and millions with one decimal", () => {
		expect(formatTokenCount(1_000)).toBe("1k");
		expect(formatTokenCount(1_240)).toBe("1.2k");
		expect(formatTokenCount(99_900)).toBe("99.9k");
		expect(formatTokenCount(1_200_000)).toBe("1.2M");
	});

	it("drops the decimal above 100 units", () => {
		expect(formatTokenCount(123_456)).toBe("123k");
	});

	it("treats missing or invalid numbers as zero", () => {
		expect(formatTokenCount(null)).toBe("0");
		expect(formatTokenCount(undefined)).toBe("0");
		expect(formatTokenCount(Number.NaN)).toBe("0");
		expect(formatTokenCount(-5)).toBe("0");
	});
});

describe("computeContextUsageRatio", () => {
	it("computes the ratio of used context to the window", () => {
		expect(computeContextUsageRatio(50_000, 200_000)).toBe(0.25);
		expect(computeContextUsageRatio(0, 200_000)).toBe(0);
	});

	it("returns null for an unknown window instead of guessing", () => {
		expect(computeContextUsageRatio(50_000, null)).toBeNull();
		expect(computeContextUsageRatio(50_000, undefined)).toBeNull();
		expect(computeContextUsageRatio(50_000, 0)).toBeNull();
		expect(computeContextUsageRatio(50_000, Number.NaN)).toBeNull();
	});

	it("returns null for an unknown context size", () => {
		expect(computeContextUsageRatio(null, 200_000)).toBeNull();
		expect(computeContextUsageRatio(undefined, 200_000)).toBeNull();
	});

	it("clamps overflow to 1", () => {
		expect(computeContextUsageRatio(250_000, 200_000)).toBe(1);
	});
});

describe("formatTaskUsageLabel", () => {
	it("returns null until a request has reported usage", () => {
		expect(formatTaskUsageLabel(null)).toBeNull();
		expect(formatTaskUsageLabel(undefined)).toBeNull();
		expect(formatTaskUsageLabel(usage())).toBeNull();
	});

	it("shows a percentage when the window is known", () => {
		expect(
			formatTaskUsageLabel(
				usage({
					inputTokens: 50_000,
					outputTokens: 100,
					contextTokens: 50_000,
					contextWindowTokens: 200_000,
				}),
			),
		).toEqual({ text: "25%", percent: 25 });
	});

	it("never renders 0% for a non-empty context", () => {
		expect(
			formatTaskUsageLabel(
				usage({ inputTokens: 10, outputTokens: 5, contextTokens: 10, contextWindowTokens: 1_000_000 }),
			),
		).toEqual({ text: "<1%", percent: 0 });
	});

	it("falls back to a token count when the window is unknown", () => {
		expect(formatTaskUsageLabel(usage({ inputTokens: 12_400, outputTokens: 10, contextTokens: 12_400 }))).toEqual({
			text: "12.4k",
			percent: null,
		});
	});
});

describe("formatUsageCost", () => {
	it("returns null when the SDK could not resolve a cost", () => {
		expect(formatUsageCost(0)).toBeNull();
		expect(formatUsageCost(null)).toBeNull();
		expect(formatUsageCost(undefined)).toBeNull();
		expect(formatUsageCost(Number.NaN)).toBeNull();
	});

	it("formats small amounts without rounding them to zero", () => {
		expect(formatUsageCost(0.0042)).toBe("$0.0042");
		expect(formatUsageCost(1.5)).toBe("$1.50");
	});
});

describe("sumTaskUsage", () => {
	it("sums only the usage records that exist", () => {
		const totals = sumTaskUsage([
			usage({ inputTokens: 100, outputTokens: 10, cacheReadTokens: 5, cacheWriteTokens: 1, totalCost: 0.5 }),
			null,
			undefined,
			usage({ inputTokens: 50, outputTokens: 4, totalCost: 0.25 }),
		] satisfies TaskUsageLike[]);

		expect(totals).toEqual({
			inputTokens: 150,
			outputTokens: 14,
			cacheReadTokens: 5,
			cacheWriteTokens: 1,
			totalCost: 0.75,
		});
	});

	it("returns zeroes for an empty list", () => {
		expect(sumTaskUsage([])).toEqual({
			inputTokens: 0,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			totalCost: 0,
		});
	});
});

describe("hasRecordedTaskUsage", () => {
	it("requires at least one token from a model request", () => {
		expect(hasRecordedTaskUsage(null)).toBe(false);
		expect(hasRecordedTaskUsage(usage({ contextWindowTokens: 200_000 }))).toBe(false);
		expect(hasRecordedTaskUsage(usage({ outputTokens: 1 }))).toBe(true);
	});
});
