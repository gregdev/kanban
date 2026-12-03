// Project-scoped new-task defaults.
//
// These live in the project config (`taskDefaults`) instead of per-browser
// localStorage, so every browser and machine that opens this project creates
// tasks the same way. The tracked policy file (`kanban.project.json`) can set
// the shared default; this machine's local file overlays it. The section
// renders the controls and owns the pure draft <-> config conversions; the
// dialog only seeds, compares and saves.
import { DEFAULT_RUNTIME_TASK_DEFAULTS, type RuntimeTaskDefaults } from "@runtime-task-defaults";
import type { ReactElement } from "react";

import { cn } from "@/components/ui/cn";
import { NativeSelect } from "@/components/ui/native-select";
import { SettingsSwitch } from "@/components/ui/settings-switch";
import type { RuntimeConfigResponse } from "@/runtime/types";
import { formatPathForDisplay } from "@/utils/path-display";

/**
 * Which file the effective values come from. Saying this out loud is what keeps
 * "saved locally" and "committed as shared policy" from being confused.
 */
function describeTaskDefaultsSource(
	source: RuntimeConfigResponse["taskDefaultsSource"],
	policyConfigPath: string | null | undefined,
): string {
	const policyLabel = policyConfigPath ? formatPathForDisplay(policyConfigPath) : "kanban.project.json";
	if (source === "policy") {
		return `Currently from the shared policy in ${policyLabel}. Changing them here saves a local override for this machine, not a policy edit.`;
	}
	if (source === "local") {
		return `Currently a local override for this machine. Delete it here to fall back to the shared policy in ${policyLabel}.`;
	}
	return `Saved to this machine's local config. To share them with everyone, hand-edit ${policyLabel} and commit it.`;
}

const FIELD_CLASS_NAME =
	"h-7 w-full rounded-md border border-border bg-surface-2 px-2 text-xs text-text-primary placeholder:text-text-tertiary focus:border-border-focus focus:outline-none disabled:cursor-default disabled:opacity-40";
const HELP_CLASS_NAME = "text-text-secondary text-[13px] m-0";

export interface TaskDefaultsSettingsDraft {
	autoReviewEnabled: boolean;
	autoReviewMode: RuntimeTaskDefaults["autoReviewMode"];
	startInPlanMode: boolean;
	primaryStartAction: RuntimeTaskDefaults["primaryStartAction"];
	/** Raw input text; an empty (or blank) value means "follow the repository". */
	defaultBaseRef: string;
}

/** Per-task auto-review labels, matching the new-task card. */
const AUTO_REVIEW_MODE_OPTIONS: Array<{ value: RuntimeTaskDefaults["autoReviewMode"]; label: string }> = [
	{ value: "commit", label: "Make commit" },
	{ value: "pr", label: "Make PR" },
];

const PRIMARY_START_ACTION_OPTIONS: Array<{ value: RuntimeTaskDefaults["primaryStartAction"]; label: string }> = [
	{ value: "start", label: "Start task" },
	{ value: "start_and_open", label: "Start and open" },
];

export function createTaskDefaultsSettingsDraft(config: RuntimeConfigResponse | null): TaskDefaultsSettingsDraft {
	const defaults = config?.taskDefaults ?? DEFAULT_RUNTIME_TASK_DEFAULTS;
	return {
		autoReviewEnabled: defaults.autoReviewEnabled,
		autoReviewMode: defaults.autoReviewMode,
		startInPlanMode: defaults.startInPlanMode,
		primaryStartAction: defaults.primaryStartAction,
		defaultBaseRef: defaults.defaultBaseRef ?? "",
	};
}

export function buildTaskDefaultsFromDraft(draft: TaskDefaultsSettingsDraft): RuntimeTaskDefaults {
	const trimmedBaseRef = draft.defaultBaseRef.trim();
	return {
		autoReviewEnabled: draft.autoReviewEnabled,
		autoReviewMode: draft.autoReviewMode,
		startInPlanMode: draft.startInPlanMode,
		primaryStartAction: draft.primaryStartAction,
		defaultBaseRef: trimmedBaseRef.length > 0 ? trimmedBaseRef : null,
	};
}

export function areTaskDefaultsDraftsEqual(left: TaskDefaultsSettingsDraft, right: TaskDefaultsSettingsDraft): boolean {
	const leftDefaults = buildTaskDefaultsFromDraft(left);
	const rightDefaults = buildTaskDefaultsFromDraft(right);
	return (
		leftDefaults.autoReviewEnabled === rightDefaults.autoReviewEnabled &&
		leftDefaults.autoReviewMode === rightDefaults.autoReviewMode &&
		leftDefaults.startInPlanMode === rightDefaults.startInPlanMode &&
		leftDefaults.primaryStartAction === rightDefaults.primaryStartAction &&
		leftDefaults.defaultBaseRef === rightDefaults.defaultBaseRef
	);
}

export function TaskDefaultsSettingsSection({
	draft,
	onChange,
	disabled,
	hasProjectScope,
	source,
	policyConfigPath,
}: {
	draft: TaskDefaultsSettingsDraft;
	onChange: (patch: Partial<TaskDefaultsSettingsDraft>) => void;
	disabled: boolean;
	/** Task defaults belong to a project; without one there is nowhere to save them. */
	hasProjectScope: boolean;
	/** Which file supplied the values currently shown. */
	source?: RuntimeConfigResponse["taskDefaultsSource"];
	/** Path of the tracked `kanban.project.json`, when the project has one. */
	policyConfigPath?: string | null;
}): ReactElement {
	const controlsDisabled = disabled || !hasProjectScope;
	const baseRefInputId = "runtime-settings-task-default-base-ref";

	return (
		<div className="rounded-lg border border-border bg-surface-0 px-4 py-3 mb-4">
			<h6 className="text-[12px] font-semibold uppercase tracking-wider text-text-secondary m-0 mb-1">
				New task defaults
			</h6>
			<p className={cn(HELP_CLASS_NAME, "mb-2")}>
				Applied to every task created from this project in the Kanban UI, on any browser or machine. Individual
				tasks can still override these in the new-task card.
			</p>
			<p className={cn(HELP_CLASS_NAME, "mb-3")} data-testid="task-defaults-source-hint">
				{describeTaskDefaultsSource(source, policyConfigPath)}
			</p>
			{hasProjectScope ? null : (
				<p className="text-status-orange text-[13px] m-0 mb-3">
					Select a project to configure its new-task defaults.
				</p>
			)}

			<div className="mb-2">
				<SettingsSwitch
					label="Start new tasks in plan mode"
					checked={draft.startInPlanMode}
					onCheckedChange={(startInPlanMode) => onChange({ startInPlanMode })}
					disabled={controlsDisabled}
				/>
			</div>

			<div className="mb-2">
				<SettingsSwitch
					label="Auto-review new tasks"
					checked={draft.autoReviewEnabled}
					onCheckedChange={(autoReviewEnabled) => onChange({ autoReviewEnabled })}
					disabled={controlsDisabled}
				/>
				<div className="flex items-center gap-2 ml-11 mt-1">
					<NativeSelect
						size="sm"
						aria-label="New task auto-review action"
						value={draft.autoReviewMode}
						onChange={(event) =>
							onChange({
								autoReviewMode: event.currentTarget.value as RuntimeTaskDefaults["autoReviewMode"],
							})
						}
						disabled={controlsDisabled || !draft.autoReviewEnabled}
						style={{ width: "16ch", maxWidth: "100%" }}
					>
						{AUTO_REVIEW_MODE_OPTIONS.map((option) => (
							<option key={option.value} value={option.value}>
								{option.label}
							</option>
						))}
					</NativeSelect>
					<span className="text-text-secondary text-[13px]">runs when the task session finishes</span>
				</div>
			</div>

			<div className="flex items-center gap-2 mb-1">
				<NativeSelect
					size="sm"
					aria-label="Primary start action for new tasks"
					value={draft.primaryStartAction}
					onChange={(event) =>
						onChange({
							primaryStartAction: event.currentTarget.value as RuntimeTaskDefaults["primaryStartAction"],
						})
					}
					disabled={controlsDisabled}
					style={{ width: "20ch", maxWidth: "100%" }}
				>
					{PRIMARY_START_ACTION_OPTIONS.map((option) => (
						<option key={option.value} value={option.value}>
							{option.label}
						</option>
					))}
				</NativeSelect>
				<span className="text-text-secondary text-[13px]">is the primary start button in the new-task card</span>
			</div>

			<div className="mt-3">
				<label htmlFor={baseRefInputId} className="block text-[13px] text-text-primary mb-1">
					Default base branch
				</label>
				<input
					id={baseRefInputId}
					value={draft.defaultBaseRef}
					placeholder="Follow the repository (current branch)"
					onChange={(event) => onChange({ defaultBaseRef: event.target.value })}
					disabled={controlsDisabled}
					autoComplete="off"
					spellCheck={false}
					className={cn(FIELD_CLASS_NAME, "font-mono")}
				/>
				<p className={cn(HELP_CLASS_NAME, "mt-1")}>
					Base branch/ref for new tasks created from the UI, and for{" "}
					<span className="font-mono">kanban task create</span> when <span className="font-mono">--base-ref</span>{" "}
					is omitted. Leave it empty to use the checked-out branch; if the branch is deleted later, task creation
					falls back to the current branch instead of failing.
				</p>
			</div>
		</div>
	);
}
