// Project-scoped worktree setup command.
//
// Runs once per task worktree creation (`src/workspace/task-worktree-setup.ts`),
// which is the only way a project can say "prepare this worktree" for anything
// beyond Kanban's own ignored-path mirroring: cargo fetch, poetry install,
// bundle install, go mod download, codegen, copying secret files.
//
// The section owns the draft <-> config conversions; the dialog only seeds,
// compares and saves. The command is shown literally because that is what will
// run, and it executes with the user's privileges - the copy says so.
import {
	DEFAULT_WORKTREE_SETUP_DEPENDENCY_SKIP_PATHS,
	DEFAULT_WORKTREE_SETUP_TIMEOUT_MS,
	formatWorktreeSetupDurationMs,
	MAX_WORKTREE_SETUP_TIMEOUT_MS,
	MIN_WORKTREE_SETUP_TIMEOUT_MS,
	normalizeRuntimeWorktreeSetup,
	type RuntimeWorktreeSetup,
	resolveWorktreeSetupTimeoutMs,
} from "@runtime-worktree-setup";
import type { ReactElement } from "react";

import { SettingsSwitch } from "@/components/ui/settings-switch";
import { cn } from "@/components/ui/cn";
import type { RuntimeConfigResponse } from "@/runtime/types";
import { formatPathForDisplay } from "@/utils/path-display";

const FIELD_CLASS_NAME =
	"w-full rounded-md border border-border bg-surface-2 px-2 py-1.5 text-xs text-text-primary font-mono placeholder:text-text-tertiary focus:border-border-focus focus:outline-none disabled:cursor-default disabled:opacity-40";

export interface WorktreeSetupSettingsDraft {
	/** Raw command line; blank means "no configured command". */
	command: string;
	/** Raw timeout input in seconds; blank keeps the built-in budget. */
	timeoutSeconds: string;
	continueOnError: boolean;
	/** Newline-separated extra repo-relative paths that must not be symlinked. */
	skipMirrorPaths: string;
}

export function createWorktreeSetupSettingsDraft(config: RuntimeConfigResponse | null): WorktreeSetupSettingsDraft {
	const setup = config?.worktreeSetup ?? null;
	return {
		command: setup?.command ?? "",
		timeoutSeconds: setup?.timeoutMs === undefined ? "" : String(Math.round(setup.timeoutMs / 1000)),
		continueOnError: setup?.continueOnError ?? false,
		// Only the extra paths matter here: the built-in dependency directories
		// always apply and are not the user's to remove.
		skipMirrorPaths: (setup?.skipMirrorPaths ?? [])
			.filter((path) => !DEFAULT_WORKTREE_SETUP_DEPENDENCY_SKIP_PATHS.includes(path))
			.join("\n"),
	};
}

function parseTimeoutSecondsDraft(value: string): number | undefined {
	const trimmed = value.trim();
	if (trimmed.length === 0) {
		return undefined;
	}
	const parsed = Number(trimmed);
	if (!Number.isFinite(parsed) || parsed <= 0) {
		return undefined;
	}
	return resolveWorktreeSetupTimeoutMs(parsed * 1000);
}

export function buildWorktreeSetupFromDraft(draft: WorktreeSetupSettingsDraft): RuntimeWorktreeSetup | null {
	const timeoutMs = parseTimeoutSecondsDraft(draft.timeoutSeconds);
	const extraSkipPaths = draft.skipMirrorPaths
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
	return normalizeRuntimeWorktreeSetup({
		command: draft.command,
		...(timeoutMs === undefined ? {} : { timeoutMs }),
		continueOnError: draft.continueOnError,
		skipMirrorPaths: extraSkipPaths,
	});
}

export function areWorktreeSetupDraftsEqual(
	left: WorktreeSetupSettingsDraft,
	right: WorktreeSetupSettingsDraft,
): boolean {
	const leftSetup = buildWorktreeSetupFromDraft(left);
	const rightSetup = buildWorktreeSetupFromDraft(right);
	if (leftSetup === null || rightSetup === null) {
		return leftSetup === rightSetup;
	}
	return (
		leftSetup.command === rightSetup.command &&
		leftSetup.timeoutMs === rightSetup.timeoutMs &&
		leftSetup.continueOnError === rightSetup.continueOnError &&
		(leftSetup.skipMirrorPaths ?? []).join("\n") === (rightSetup.skipMirrorPaths ?? []).join("\n")
	);
}

/**
 * Which file the effective command comes from. The tracked policy file can set
 * a shared default; a change made here is a local override for this machine.
 */
function describeWorktreeSetupSource(
	source: RuntimeConfigResponse["worktreeSetupSource"],
	policyConfigPath: string | null | undefined,
): string {
	const policyLabel = policyConfigPath ? formatPathForDisplay(policyConfigPath) : "kanban.project.json";
	if (source === "policy") {
		return `Currently from the shared policy in ${policyLabel}. Changing it here saves a local override for this machine, not a policy edit.`;
	}
	if (source === "local") {
		return `Currently a local override for this machine. Empty the command (or set it back) to fall back to the shared policy in ${policyLabel}.`;
	}
	return `Saved to this machine's local config. To share it with everyone, hand-edit ${policyLabel} and commit it.`;
}

export function WorktreeSetupSettingsSection({
	draft,
	onChange,
	disabled,
	hasProjectScope,
	source,
	policyConfigPath,
}: {
	draft: WorktreeSetupSettingsDraft;
	onChange: (patch: Partial<WorktreeSetupSettingsDraft>) => void;
	disabled: boolean;
	/** The command lives in the project config, so it needs a project. */
	hasProjectScope: boolean;
	/** Which file supplied the command currently shown. */
	source?: RuntimeConfigResponse["worktreeSetupSource"];
	/** Path of the tracked `kanban.project.json`, when the project has one. */
	policyConfigPath?: string | null;
}): ReactElement {
	const controlsDisabled = disabled || !hasProjectScope;
	const commandInputId = "runtime-settings-worktree-setup-command";
	const timeoutInputId = "runtime-settings-worktree-setup-timeout";
	const skipPathsInputId = "runtime-settings-worktree-setup-skip-paths";
	const configuredSetup = buildWorktreeSetupFromDraft(draft);
	const effectiveTimeoutMs = configuredSetup?.timeoutMs ?? DEFAULT_WORKTREE_SETUP_TIMEOUT_MS;

	return (
		<div className="rounded-lg border border-border bg-surface-0 px-4 py-3 mb-4">
			<h6 className="text-[12px] font-semibold uppercase tracking-wider text-text-secondary m-0 mb-1">
				Worktree setup command
			</h6>
			<p className="text-text-secondary text-[13px] m-0 mb-2">
				Runs once after Kanban creates a task worktree, in that worktree, before the agent starts. Use it for{" "}
				<span className="font-mono">cargo fetch</span>, <span className="font-mono">poetry install</span>,{" "}
				<span className="font-mono">bundle install</span>, codegen, or copying secret files.
			</p>
			<p className="text-text-secondary text-[13px] m-0 mb-3" data-testid="worktree-setup-source-hint">
				{describeWorktreeSetupSource(source, policyConfigPath)}
			</p>
			{hasProjectScope ? null : (
				<p className="text-status-orange text-[13px] m-0 mb-3">
					Select a project to configure its worktree setup command.
				</p>
			)}

			<label htmlFor={commandInputId} className="block text-[13px] text-text-primary mb-1">
				Command
			</label>
			<textarea
				id={commandInputId}
				rows={2}
				value={draft.command}
				placeholder="pnpm install --frozen-lockfile"
				onChange={(event) => onChange({ command: event.target.value })}
				disabled={controlsDisabled}
				spellCheck={false}
				autoComplete="off"
				className={cn(FIELD_CLASS_NAME, "resize-y")}
			/>
			<p className="text-text-secondary text-[13px] mt-1 mb-0">
				Run non-interactively with <span className="font-mono">bash -c</span> in the new worktree, with{" "}
				<span className="font-mono">KANBAN_TASK_ID</span>, <span className="font-mono">KANBAN_WORKTREE_PATH</span>,{" "}
				<span className="font-mono">KANBAN_REPO_PATH</span> and <span className="font-mono">KANBAN_BASE_REF</span>{" "}
				set. Leave it empty to use the built-in{" "}
				<span className="font-mono">pnpm install --frozen-lockfile --offline</span> default, which applies only to
				repositories with both <span className="font-mono">pnpm-lock.yaml</span> and a{" "}
				<span className="font-mono">packageManager</span> field.
			</p>
			<p className="rounded-md border border-status-orange/40 bg-status-orange/10 px-2 py-1.5 text-[13px] text-text-primary mt-2 mb-0">
				This runs arbitrary shell code with your user account's full privileges on this machine. Only enter a
				command you would run yourself. Kanban shows its exit code and the last lines of output on the card if it
				fails.
			</p>

			<div className="mt-3">
				<label htmlFor={timeoutInputId} className="block text-[13px] text-text-primary mb-1">
					Timeout (seconds)
				</label>
				<input
					id={timeoutInputId}
					type="number"
					min={Math.round(MIN_WORKTREE_SETUP_TIMEOUT_MS / 1000)}
					max={Math.round(MAX_WORKTREE_SETUP_TIMEOUT_MS / 1000)}
					step={1}
					value={draft.timeoutSeconds}
					placeholder={String(Math.round(DEFAULT_WORKTREE_SETUP_TIMEOUT_MS / 1000))}
					onChange={(event) => onChange({ timeoutSeconds: event.target.value })}
					disabled={controlsDisabled || draft.command.trim().length === 0}
					className={cn(FIELD_CLASS_NAME, "w-24")}
				/>
				<p className="text-text-secondary text-[13px] mt-1 mb-0">
					Currently {formatWorktreeSetupDurationMs(effectiveTimeoutMs)}. A timeout fails the task start instead of
					leaving the agent in a half-installed worktree.
				</p>
			</div>

			<div className="mt-3">
				<SettingsSwitch
					label="Continue on error"
					checked={draft.continueOnError}
					onCheckedChange={(continueOnError) => onChange({ continueOnError })}
					disabled={controlsDisabled || draft.command.trim().length === 0}
				/>
				<p className="text-text-secondary text-[13px] ml-11 mt-1 mb-0">
					When off, a failing command fails the task start and the card stays where it was. When on, the failure
					only shows as a warning.
				</p>
			</div>

			<div className="mt-3">
				<label htmlFor={skipPathsInputId} className="block text-[13px] text-text-primary mb-1">
					Extra paths to leave unmapped (one per line)
				</label>
				<textarea
					id={skipPathsInputId}
					rows={2}
					value={draft.skipMirrorPaths}
					placeholder={".venv\ntarget/debug"}
					onChange={(event) => onChange({ skipMirrorPaths: event.target.value })}
					disabled={controlsDisabled || draft.command.trim().length === 0}
					spellCheck={false}
					autoComplete="off"
					className={cn(FIELD_CLASS_NAME, "resize-y")}
				/>
				<p className="text-text-secondary text-[13px] mt-1 mb-0">
					Kanban symlinks git-ignored paths into new task worktrees. While a command is configured,{" "}
					<span className="font-mono">node_modules</span> (at any depth) and these paths are never symlinked, so
					the command can create them inside the worktree instead of writing through a symlink into your main
					checkout. Everything else (.env files, caches) is still mirrored.
				</p>
			</div>
		</div>
	);
}
