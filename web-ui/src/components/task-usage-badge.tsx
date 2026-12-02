import { Gauge } from "lucide-react";
import { cn } from "@/components/ui/cn";
import { Tooltip } from "@/components/ui/tooltip";
import type { RuntimeTaskSessionUsage } from "@/runtime/types";
import { formatTaskUsageLabel, formatTokenCount, formatUsageCost, hasRecordedTaskUsage } from "@/utils/task-usage";

/** Percent thresholds; below the first one the badge stays neutral. */
const USAGE_WARNING_PERCENT = 75;
const USAGE_CRITICAL_PERCENT = 90;

function usageToneClass(percent: number | null): string {
	if (percent === null) {
		return "border-border bg-surface-1 text-text-secondary";
	}
	if (percent >= USAGE_CRITICAL_PERCENT) {
		return "border-status-red/30 bg-status-red/10 text-status-red";
	}
	if (percent >= USAGE_WARNING_PERCENT) {
		return "border-status-orange/30 bg-status-orange/10 text-status-orange";
	}
	return "border-border bg-surface-1 text-text-secondary";
}

function UsageTooltipContent({ usage }: { usage: RuntimeTaskSessionUsage }): React.ReactElement {
	const cost = formatUsageCost(usage.totalCost);
	const contextLabel =
		usage.contextTokens === null
			? "unknown"
			: usage.contextWindowTokens === null
				? `${formatTokenCount(usage.contextTokens)} tokens used`
				: `${formatTokenCount(usage.contextTokens)} of ${formatTokenCount(usage.contextWindowTokens)} tokens`;
	return (
		<div className="space-y-0.5 tabular-nums">
			<div className="font-medium">Context: {contextLabel}</div>
			<div>Input: {formatTokenCount(usage.inputTokens)}</div>
			<div>Output: {formatTokenCount(usage.outputTokens)}</div>
			<div>Cache read: {formatTokenCount(usage.cacheReadTokens)}</div>
			<div>Cache write: {formatTokenCount(usage.cacheWriteTokens)}</div>
			{/* `totalCost === 0` means the SDK could not resolve a cost, not "free". */}
			{cost ? <div>Cost: {cost}</div> : null}
		</div>
	);
}

/**
 * One small, self-contained usage chip for a board card.
 *
 * Shows context-window utilisation when the runtime resolved a window, and
 * falls back to a plain token count when it did not. The full breakdown lives
 * in the tooltip so the card does not grow another row of numbers.
 */
export function TaskUsageBadge({
	usage,
}: {
	usage: RuntimeTaskSessionUsage | null | undefined;
}): React.ReactElement | null {
	if (!hasRecordedTaskUsage(usage) || !usage) {
		return null;
	}
	const label = formatTaskUsageLabel(usage);
	if (!label) {
		return null;
	}
	return (
		<Tooltip content={<UsageTooltipContent usage={usage} />}>
			<span
				// Focusable so the breakdown tooltip is reachable without a mouse.
				tabIndex={0}
				className={cn(
					"inline-flex max-w-full items-center gap-1 rounded-md border px-1.5 py-0.5 text-xs tabular-nums",
					"focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent",
					usageToneClass(label.percent),
				)}
				aria-label={`Context usage ${label.text}`}
			>
				<Gauge size={12} className="shrink-0" />
				<span className="truncate">{label.text}</span>
			</span>
		</Tooltip>
	);
}
