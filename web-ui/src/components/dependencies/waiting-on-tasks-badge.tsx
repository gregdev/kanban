import { Clock } from "lucide-react";

import {
	getWaitingOnTaskChipCopy,
	getWaitingOnTaskStateLabel,
	getWaitingOnTasksTooltipCopy,
} from "@/components/dependencies/waiting-on-tasks-copy";
import { cn } from "@/components/ui/cn";
import { Tooltip } from "@/components/ui/tooltip";
import type { WaitingOnTask } from "@/utils/linked-task-queue";
import { getTaskDisplayTitle } from "@/utils/task-prompt";

/**
 * Compact chip for a backlog task that is queued behind a linked prerequisite.
 * It names the prerequisite and its column, so a card that will auto-start is
 * distinguishable from one that just sits in the backlog. Hovering or focusing
 * the chip explains the auto-start and lists any other prerequisites.
 */
export function WaitingOnTasksBadge({
	tasks,
	className,
}: {
	tasks: WaitingOnTask[];
	className?: string;
}): React.ReactElement | null {
	const primaryTask = tasks[0];
	if (!primaryTask) {
		return null;
	}

	const chipCopy = getWaitingOnTaskChipCopy(primaryTask.columnId);
	const tooltipCopy = getWaitingOnTasksTooltipCopy(tasks);
	const otherTaskCount = tasks.length - 1;

	return (
		<Tooltip
			side="top"
			content={
				<div className="flex max-w-[280px] flex-col gap-1.5">
					<span className="text-text-secondary">{tooltipCopy.intro}</span>
					{tooltipCopy.listedOtherTasks.length > 0 ? (
						<ul className="m-0 flex list-none flex-col gap-1 p-0">
							{tooltipCopy.listedOtherTasks.map((task) => (
								<li key={task.card.id} className="flex items-start gap-1.5">
									<Clock size={10} className="mt-[3px] shrink-0 text-status-orange" />
									<span className="min-w-0 break-words">
										{getTaskDisplayTitle(task.card)}
										<span className="text-text-tertiary">
											{" · "}
											{getWaitingOnTaskStateLabel(task.columnId)}
										</span>
									</span>
								</li>
							))}
						</ul>
					) : null}
					{tooltipCopy.hiddenOtherTaskCount > 0 ? (
						<span className="text-text-tertiary">and {tooltipCopy.hiddenOtherTaskCount} more</span>
					) : null}
				</div>
			}
		>
			<span
				tabIndex={0}
				className={cn(
					"inline-flex max-w-full cursor-default items-center gap-1 rounded-md border border-status-orange/30 bg-status-orange/10 px-1.5 py-0.5 text-xs text-status-orange",
					"focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent",
					className,
				)}
			>
				<Clock size={12} className="shrink-0" />
				<span className="shrink-0 font-medium">{chipCopy.prefix}</span>
				<span aria-hidden className="shrink-0 text-status-orange/60">
					·
				</span>
				<span className="min-w-0 truncate text-text-primary">{getTaskDisplayTitle(primaryTask.card)}</span>
				{chipCopy.stateHint ? <span className="shrink-0">({chipCopy.stateHint})</span> : null}
				{otherTaskCount > 0 ? <span className="shrink-0">+{otherTaskCount}</span> : null}
			</span>
		</Tooltip>
	);
}
