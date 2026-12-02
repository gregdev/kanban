// Appearance controls for the diff viewer.
//
// Context lines are a per-browser view preference (localStorage), not a machine
// setting: the same reviewer wants a different amount of context on a laptop and
// on a phone.
import {
	DIFF_CONTEXT_RADIUS_MAX,
	DIFF_CONTEXT_RADIUS_MIN,
	DIFF_CONTEXT_RADIUS_STEP,
	isDefaultDiffViewPreferences,
	resetDiffViewPreferences,
	setDiffContextRadius,
} from "@/components/shared/diff-view-preferences";
import { useDiffViewPreferences } from "@/components/shared/use-diff-view-preferences";
import { Button } from "@/components/ui/button";
import { SettingsNumberField } from "@/components/ui/settings-number-field";

export function DiffViewSettings(): React.ReactElement {
	const preferences = useDiffViewPreferences();
	const isDefault = isDefaultDiffViewPreferences(preferences);

	return (
		<div className="rounded-lg border border-border bg-surface-0 px-4 py-3 mb-4">
			<div className="flex items-center justify-between gap-2 mb-2">
				<h6 className="text-[12px] font-semibold uppercase tracking-wider text-text-secondary m-0">Diff context</h6>
				<Button variant="ghost" size="sm" onClick={() => resetDiffViewPreferences()} disabled={isDefault}>
					Reset
				</Button>
			</div>
			<SettingsNumberField
				id="diff-context-radius"
				label="Context lines around each change"
				value={preferences.contextRadius}
				min={DIFF_CONTEXT_RADIUS_MIN}
				max={DIFF_CONTEXT_RADIUS_MAX}
				step={DIFF_CONTEXT_RADIUS_STEP}
				onCommit={setDiffContextRadius}
			/>
			<p className="text-text-secondary text-[13px] mt-2 mb-0">
				Unchanged lines kept visible on each side of a change, and between hunks. Larger values show more of the
				file before anything collapses; smaller values fit more changes on a small screen. Saved in this browser
				only, and applied to every diff immediately.
			</p>
		</div>
	);
}
