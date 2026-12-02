// Shown on a backlog card that is waiting for a free agent-session slot.
//
// The card itself stays in backlog (that is the honest state: no agent is
// running), so without this badge the queue would be invisible and a card could
// look stuck. It also tells the reader where the card will go, since the start
// happens unattended when another session finishes.
import { Clock } from "lucide-react";

import { Tooltip } from "@/components/ui/tooltip";

export function QueuedTaskStartBadge(): React.ReactElement {
	return (
		<Tooltip content="Queued to start: waiting for a free agent session slot. It starts automatically as sessions finish.">
			<span className="inline-flex items-center gap-1 rounded-sm bg-surface-3 px-1.5 py-0.5 text-[11px] font-medium text-status-blue">
				<Clock size={11} />
				Queued
			</span>
		</Tooltip>
	);
}
