import { Command, CornerDownLeft } from "lucide-react";

import { Button } from "@/components/ui/button";
import { isMacPlatform } from "@/utils/platform";

/**
 * The Add/Send bar shared by the wide and narrow diff layouts. It renders
 * nothing unless the caller says the bar is visible, so the wide layout's
 * "has any comment and a destination" gate stays exactly where it was.
 */
export function DiffCommentsFooter({
	commentCount,
	isVisible,
	onClearAll,
	onAdd,
	onSend,
}: {
	commentCount: number;
	isVisible: boolean;
	onClearAll: () => void;
	onAdd?: () => void;
	onSend?: () => void;
}): React.ReactElement | null {
	if (!isVisible || (!onAdd && !onSend)) {
		return null;
	}

	return (
		<div className="kb-diff-comments-footer">
			<div style={{ display: "flex", alignItems: "center", gap: 8 }}>
				<span className="kb-diff-comments-count text-text-secondary">
					{commentCount} {commentCount === 1 ? "comment" : "comments"}
				</span>
				<Button variant="danger" size="sm" onClick={onClearAll}>
					Clear All
				</Button>
			</div>
			<div style={{ display: "flex", gap: 4 }}>
				{onAdd ? (
					<Button variant="default" size="sm" disabled={commentCount === 0} onClick={onAdd}>
						<span style={{ display: "inline-flex", alignItems: "center" }}>
							<span>Add</span>
							<span
								style={{
									display: "inline-flex",
									alignItems: "center",
									gap: 2,
									marginLeft: 6,
								}}
								aria-hidden
							>
								{isMacPlatform ? <Command size={12} /> : <span style={{ fontSize: 12 }}>Ctrl</span>}
								<CornerDownLeft size={12} />
							</span>
						</span>
					</Button>
				) : null}
				{onSend ? (
					<Button variant="primary" size="sm" disabled={commentCount === 0} onClick={onSend}>
						<span style={{ display: "inline-flex", alignItems: "center" }}>
							<span>Send</span>
							<span
								style={{
									display: "inline-flex",
									alignItems: "center",
									gap: 2,
									marginLeft: 6,
								}}
								aria-hidden
							>
								{isMacPlatform ? <Command size={12} /> : <span style={{ fontSize: 12 }}>Ctrl</span>}
								<span style={{ fontSize: 12 }}>Shift</span>
								<CornerDownLeft size={12} />
							</span>
						</span>
					</Button>
				) : null}
			</div>
		</div>
	);
}
