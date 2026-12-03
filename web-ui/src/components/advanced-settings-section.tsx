// Advanced (power user) settings: the knobs that used to require hand-editing
// `~/.cline/kanban/config.json`.
//
// The dialog owns the draft state; this module only renders the controls and
// keeps their local affordances (masked values, reordering) together.
import {
	DEFAULT_MAX_CONCURRENT_TASK_SESSIONS,
	DEFAULT_QUEUED_TASK_START_MAX_AGE_HOURS,
	DEFAULT_TERMINAL_SCROLLBACK_LINES,
	DEFAULT_TRANSCRIPT_RETENTION_DAYS,
	MAX_MAX_CONCURRENT_TASK_SESSIONS,
	MAX_QUEUED_TASK_START_MAX_AGE_HOURS,
	MAX_TERMINAL_SCROLLBACK_LINES,
	MAX_TRANSCRIPT_RETENTION_DAYS,
	MIN_MAX_CONCURRENT_TASK_SESSIONS,
	MIN_QUEUED_TASK_START_MAX_AGE_HOURS,
	MIN_TERMINAL_SCROLLBACK_LINES,
	MIN_TRANSCRIPT_RETENTION_DAYS,
} from "@runtime-contract";
import { DEFAULT_TASK_TITLE_MAX_CHARS, MAX_TASK_TITLE_MAX_CHARS, MIN_TASK_TITLE_MAX_CHARS } from "@runtime-task-title";
import {
	MAX_CLINE_CONTEXT_COMPACTION_PRESERVE_RECENT_TOKENS,
	MAX_CLINE_CONTEXT_COMPACTION_RESERVE_TOKENS,
	MIN_CLINE_CONTEXT_COMPACTION_PRESERVE_RECENT_TOKENS,
	MIN_CLINE_CONTEXT_COMPACTION_RESERVE_TOKENS,
} from "@runtime-context-compaction";
import { AlertTriangle, ArrowDown, ArrowUp, Eye, EyeOff, Plus, X } from "lucide-react";
import { useState, type ReactElement } from "react";

import {
	type AdvancedSettingsDraft,
	type AgentEnvDraftRow,
	findDuplicateAgentEnvKey,
	looksLikeAbsoluteAgentPath,
} from "@/components/advanced-settings-draft";
import { RetainedWorktreesSettingsSection } from "@/components/retained-worktrees-settings-section";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { SettingsSwitch } from "@/components/ui/settings-switch";

const FIELD_CLASS_NAME =
	"h-7 w-full rounded-md border border-border bg-surface-2 px-2 text-xs text-text-primary placeholder:text-text-tertiary focus:border-border-focus focus:outline-none disabled:cursor-default disabled:opacity-40";
const MONOSPACE_FIELD_CLASS_NAME = cn(FIELD_CLASS_NAME, "font-mono");
const HELP_CLASS_NAME = "text-text-secondary text-[13px] m-0";

function AgentPathPrependEditor({
	entries,
	onChange,
	disabled,
}: {
	entries: readonly string[];
	onChange: (next: string[]) => void;
	disabled: boolean;
}): ReactElement {
	const moveEntry = (index: number, offset: number) => {
		const target = index + offset;
		if (target < 0 || target >= entries.length) {
			return;
		}
		const next = [...entries];
		const [moved] = next.splice(index, 1);
		next.splice(target, 0, moved ?? "");
		onChange(next);
	};
	const hasIgnoredEntry = entries.some((entry) => !looksLikeAbsoluteAgentPath(entry));

	return (
		<>
			{entries.map((entry, index) => {
				const entryLabel = `PATH entry ${index + 1}`;
				return (
					<div key={index} className="flex items-center gap-1.5 mb-1">
						<input
							value={entry}
							aria-label={entryLabel}
							placeholder="/absolute/directory or ~/bin"
							onChange={(event) => {
								const next = [...entries];
								next[index] = event.target.value;
								onChange(next);
							}}
							disabled={disabled}
							autoComplete="off"
							spellCheck={false}
							className={MONOSPACE_FIELD_CLASS_NAME}
						/>
						<Button
							variant="ghost"
							size="sm"
							icon={<ArrowUp size={14} />}
							aria-label={`Move ${entryLabel} up`}
							onClick={() => moveEntry(index, -1)}
							disabled={disabled || index === 0}
						/>
						<Button
							variant="ghost"
							size="sm"
							icon={<ArrowDown size={14} />}
							aria-label={`Move ${entryLabel} down`}
							onClick={() => moveEntry(index, 1)}
							disabled={disabled || index === entries.length - 1}
						/>
						<Button
							variant="ghost"
							size="sm"
							icon={<X size={14} />}
							aria-label={`Remove ${entryLabel}`}
							onClick={() => onChange(entries.filter((_, itemIndex) => itemIndex !== index))}
							disabled={disabled}
						/>
					</div>
				);
			})}
			<Button
				variant="ghost"
				size="sm"
				icon={<Plus size={14} />}
				onClick={() => onChange([...entries, ""])}
				disabled={disabled}
			>
				Add directory
			</Button>
			{hasIgnoredEntry ? (
				<p className="text-status-orange text-[13px] mt-1 mb-0">
					Only absolute paths are used. Relative entries are dropped when this is saved.
				</p>
			) : null}
		</>
	);
}

function AgentEnvEditor({
	rows,
	onChange,
	disabled,
}: {
	rows: readonly AgentEnvDraftRow[];
	onChange: (next: AgentEnvDraftRow[]) => void;
	disabled: boolean;
}): ReactElement {
	// Values may be credentials, so they render masked until the user asks to
	// see one. Removing a row resets the reveal state so an index can never point
	// at a different secret.
	const [revealedRows, setRevealedRows] = useState<ReadonlySet<number>>(() => new Set<number>());
	const duplicateKey = findDuplicateAgentEnvKey(rows);

	const toggleReveal = (index: number) => {
		setRevealedRows((current) => {
			const next = new Set(current);
			if (next.has(index)) {
				next.delete(index);
			} else {
				next.add(index);
			}
			return next;
		});
	};

	return (
		<>
			{rows.map((row, index) => {
				const rowLabel = `environment variable ${index + 1}`;
				const isRevealed = revealedRows.has(index);
				return (
					<div key={index} className="grid grid-cols-[1fr_1fr_auto_auto] gap-1.5 mb-1">
						<input
							value={row.key}
							aria-label={`Environment variable ${index + 1} name`}
							placeholder="NAME"
							onChange={(event) => {
								const next = [...rows];
								next[index] = { ...row, key: event.target.value };
								onChange(next);
							}}
							disabled={disabled}
							autoComplete="off"
							spellCheck={false}
							className={MONOSPACE_FIELD_CLASS_NAME}
						/>
						<input
							value={row.value}
							aria-label={`Environment variable ${index + 1} value`}
							placeholder="value"
							type={isRevealed ? "text" : "password"}
							onChange={(event) => {
								const next = [...rows];
								next[index] = { ...row, value: event.target.value };
								onChange(next);
							}}
							disabled={disabled}
							autoComplete="off"
							spellCheck={false}
							className={MONOSPACE_FIELD_CLASS_NAME}
						/>
						<Button
							variant="ghost"
							size="sm"
							icon={isRevealed ? <EyeOff size={14} /> : <Eye size={14} />}
							aria-label={`${isRevealed ? "Hide" : "Reveal"} value for ${rowLabel}`}
							onClick={() => toggleReveal(index)}
							disabled={disabled}
						/>
						<Button
							variant="ghost"
							size="sm"
							icon={<X size={14} />}
							aria-label={`Remove ${rowLabel}`}
							onClick={() => {
								setRevealedRows(new Set<number>());
								onChange(rows.filter((_, itemIndex) => itemIndex !== index));
							}}
							disabled={disabled}
						/>
					</div>
				);
			})}
			<Button
				variant="ghost"
				size="sm"
				icon={<Plus size={14} />}
				onClick={() => onChange([...rows, { key: "", value: "" }])}
				disabled={disabled}
			>
				Add variable
			</Button>
			{duplicateKey ? (
				<p className="text-status-red text-[13px] mt-1 mb-0">
					{`"${duplicateKey}" is defined more than once. Rename one of them before saving.`}
				</p>
			) : null}
		</>
	);
}

function CompactionTokenField({
	id,
	label,
	value,
	min,
	max,
	helperText,
	onChange,
	disabled,
}: {
	id: string;
	label: string;
	value: string;
	min: number;
	max: number;
	helperText: string;
	onChange: (next: string) => void;
	disabled: boolean;
}): ReactElement {
	return (
		<div>
			<label htmlFor={id} className="block text-[13px] text-text-primary mb-1">
				{label}
			</label>
			<input
				id={id}
				type="number"
				min={min}
				max={max}
				step={1000}
				value={value}
				placeholder="SDK default"
				onChange={(event) => onChange(event.target.value)}
				disabled={disabled}
				className={FIELD_CLASS_NAME}
			/>
			<p className={cn(HELP_CLASS_NAME, "mt-1")}>{helperText}</p>
		</div>
	);
}

export function AdvancedSettingsSection({
	draft,
	onChange,
	disabled,
	showCompactionTuning,
	workspaceId,
}: {
	draft: AdvancedSettingsDraft;
	onChange: (patch: Partial<AdvancedSettingsDraft>) => void;
	disabled: boolean;
	/** Native Cline is the only agent with SDK-side compaction. */
	showCompactionTuning: boolean;
	/** The retained-worktree cleanup reads/writes the current project. */
	workspaceId: string | null;
}): ReactElement {
	return (
		<>
			<div className="rounded-lg border border-border bg-surface-0 px-4 py-3 mb-4">
				<h6 className="text-[12px] font-semibold uppercase tracking-wider text-text-secondary m-0 mb-1">
					Agent PATH additions
				</h6>
				<p className={cn(HELP_CLASS_NAME, "mb-2")}>
					Directories to prepend to <span className="font-mono">PATH</span> on this machine. Entries must be
					directories, not executables, because the same list feeds agent detection and every task agent launch.
					Use <span className="font-mono">~</span> or <span className="font-mono">$HOME</span> for your home
					directory; duplicates are dropped and earlier entries win.
				</p>
				<AgentPathPrependEditor
					entries={draft.agentPathPrepend}
					onChange={(agentPathPrepend) => onChange({ agentPathPrepend })}
					disabled={disabled}
				/>
			</div>

			<div className="rounded-lg border border-border bg-surface-0 px-4 py-3 mb-4">
				<h6 className="text-[12px] font-semibold uppercase tracking-wider text-text-secondary m-0 mb-1">
					Agent environment
				</h6>
				<p className={cn(HELP_CLASS_NAME, "mb-2")}>
					Variables injected into agent detection and every task agent launch, for example proxy settings, a custom
					CA bundle, or git identity. A configured <span className="font-mono">PATH</span> replaces the inherited
					one, so use the PATH additions above to extend it instead.
				</p>
				<AgentEnvEditor rows={draft.agentEnv} onChange={(agentEnv) => onChange({ agentEnv })} disabled={disabled} />
				<p className="text-text-secondary text-[13px] mt-2 mb-0">
					Values are stored in plaintext in <span className="font-mono">~/.cline/kanban/config.json</span>, so
					anything you paste here is readable by anyone who can read that file.
				</p>
			</div>

			<div className="rounded-lg border border-border bg-surface-0 px-4 py-3 mb-4">
				<h6 className="text-[12px] font-semibold uppercase tracking-wider text-text-secondary m-0 mb-1">
					Concurrent agent sessions
				</h6>
				<label
					htmlFor="runtime-settings-max-concurrent-task-sessions"
					className="block text-[13px] text-text-primary mb-1"
				>
					Max concurrent task sessions
				</label>
				<input
					id="runtime-settings-max-concurrent-task-sessions"
					type="number"
					min={MIN_MAX_CONCURRENT_TASK_SESSIONS}
					max={MAX_MAX_CONCURRENT_TASK_SESSIONS}
					step={1}
					value={draft.maxConcurrentTaskSessions}
					placeholder={String(DEFAULT_MAX_CONCURRENT_TASK_SESSIONS)}
					onChange={(event) => onChange({ maxConcurrentTaskSessions: event.target.value })}
					disabled={disabled}
					className={cn(FIELD_CLASS_NAME, "w-20")}
				/>
				<p className={cn(HELP_CLASS_NAME, "mt-1")}>
					{`0 means unlimited, which is the default. This cap is counted across ALL projects, not per project: it exists to protect the CPU and memory of the machine running Kanban, so two agents in one project and two in another still add up to four. Starting a task that would exceed the cap queues it: it starts automatically as running sessions finish.`}
				</p>
				<div className="mt-3">
					<label
						htmlFor="runtime-settings-queued-task-start-max-age-hours"
						className="block text-[13px] text-text-primary mb-1"
					>
						Queued start expires after (hours)
					</label>
					<input
						id="runtime-settings-queued-task-start-max-age-hours"
						type="number"
						min={MIN_QUEUED_TASK_START_MAX_AGE_HOURS}
						max={MAX_QUEUED_TASK_START_MAX_AGE_HOURS}
						step={1}
						value={draft.queuedTaskStartMaxAgeHours}
						placeholder={String(DEFAULT_QUEUED_TASK_START_MAX_AGE_HOURS)}
						onChange={(event) => onChange({ queuedTaskStartMaxAgeHours: event.target.value })}
						disabled={disabled}
						className={cn(FIELD_CLASS_NAME, "w-20")}
					/>
					<p className={cn(HELP_CLASS_NAME, "mt-1")}>
						{`Default ${DEFAULT_QUEUED_TASK_START_MAX_AGE_HOURS}h. A queued start is the user asking for the task now, so an entry that could not run within this window is dropped instead of spawning an agent unattended later. A queued card shows a badge on the board and can be removed from the queue from its menu.`}
					</p>
				</div>
			</div>

			<div className="rounded-lg border border-border bg-surface-0 px-4 py-3 mb-4">
				<h6 className="text-[12px] font-semibold uppercase tracking-wider text-text-secondary m-0 mb-1">
					Terminal scrollback
				</h6>
				<label
					htmlFor="runtime-settings-terminal-scrollback-lines"
					className="block text-[13px] text-text-primary mb-1"
				>
					Scrollback lines per session
				</label>
				<input
					id="runtime-settings-terminal-scrollback-lines"
					type="number"
					min={MIN_TERMINAL_SCROLLBACK_LINES}
					max={MAX_TERMINAL_SCROLLBACK_LINES}
					step={1_000}
					value={draft.terminalScrollbackLines}
					placeholder={String(DEFAULT_TERMINAL_SCROLLBACK_LINES)}
					onChange={(event) => onChange({ terminalScrollbackLines: event.target.value })}
					disabled={disabled}
					className={cn(FIELD_CLASS_NAME, "w-28")}
				/>
				<p className={cn(HELP_CLASS_NAME, "mt-1")}>
					{`Default ${DEFAULT_TERMINAL_SCROLLBACK_LINES.toLocaleString("en-US")} lines. This is the buffer the server keeps for every running terminal, so it is also the longest output a reattached viewer can be restored from. It is memory on the machine running Kanban, which is why the ceiling is bounded. A change applies to sessions started afterwards: terminals that are already running keep the buffer they started with.`}
				</p>
			</div>

			<div className="rounded-lg border border-border bg-surface-0 px-4 py-3 mb-4">
				<h6 className="text-[12px] font-semibold uppercase tracking-wider text-text-secondary m-0 mb-1">
					Task titles
				</h6>
				<label htmlFor="runtime-settings-task-title-max-chars" className="block text-[13px] text-text-primary mb-1">
					Maximum title length (characters)
				</label>
				<input
					id="runtime-settings-task-title-max-chars"
					type="number"
					min={MIN_TASK_TITLE_MAX_CHARS}
					max={MAX_TASK_TITLE_MAX_CHARS}
					step={1}
					value={draft.taskTitleMaxChars}
					placeholder={String(DEFAULT_TASK_TITLE_MAX_CHARS)}
					onChange={(event) => onChange({ taskTitleMaxChars: event.target.value })}
					disabled={disabled}
					className={cn(FIELD_CLASS_NAME, "w-20")}
				/>
				<p className={cn(HELP_CLASS_NAME, "mt-1")}>
					{`Default ${DEFAULT_TASK_TITLE_MAX_CHARS}. A title derived from the prompt, or a title you typed, that is longer than this is cut and marked with an ellipsis. Lowering the cap re-truncates titles the next time the board is read.`}
				</p>
			</div>

			<div className="rounded-lg border border-border bg-surface-0 px-4 py-3 mb-4">
				<SettingsSwitch
					label="Start linked tasks automatically"
					checked={draft.linkedTaskAutostartEnabled}
					onCheckedChange={(linkedTaskAutostartEnabled) => onChange({ linkedTaskAutostartEnabled })}
					disabled={disabled}
				/>
				<p className="text-text-secondary text-[13px] ml-11 mt-1 mb-0">
					When a task leaves Review for Done, start the backlog tasks that depend on it. Turn this off to keep
					those dependents in backlog and start them yourself; nothing else about linking changes.
				</p>
				<div className="mt-3">
					<SettingsSwitch
						label="Send handoff context to linked tasks"
						checked={draft.dependencyHandoffContextEnabled}
						onCheckedChange={(dependencyHandoffContextEnabled) => onChange({ dependencyHandoffContextEnabled })}
						disabled={disabled}
					/>
					<p className="text-text-secondary text-[13px] ml-11 mt-1 mb-0">
						When a task in Review or Done unblocks a backlog task that depends on it, the auto-started agent gets
						a short note naming that prerequisite task and the commit it landed on. The note is added to that
						first prompt only and is never written back to the card.
					</p>
				</div>
			</div>

			<div className="rounded-lg border border-border bg-surface-0 px-4 py-3 mb-4">
				<h6 className="text-[12px] font-semibold uppercase tracking-wider text-text-secondary m-0 mb-1">
					Task transcript retention
				</h6>
				<label
					htmlFor="runtime-settings-transcript-retention-days"
					className="block text-[13px] text-text-primary mb-1"
				>
					Keep finished task transcripts for (days)
				</label>
				<input
					id="runtime-settings-transcript-retention-days"
					type="number"
					min={MIN_TRANSCRIPT_RETENTION_DAYS}
					max={MAX_TRANSCRIPT_RETENTION_DAYS}
					step={1}
					value={draft.transcriptRetentionDays}
					placeholder={String(DEFAULT_TRANSCRIPT_RETENTION_DAYS)}
					onChange={(event) => onChange({ transcriptRetentionDays: event.target.value })}
					disabled={disabled}
					className={cn(FIELD_CLASS_NAME, "w-20")}
				/>
				<p className={cn(HELP_CLASS_NAME, "mt-1")}>
					{`0 keeps every transcript forever, which is the default. When a task is in Done and has been idle longer than this, the runtime deletes exactly two things: that task's transcript directory under ~/.cline/data/sessions (the session record and its messages), and its entry in this project's sessions.json. It runs on startup and then once a day. Nothing is deleted for a task in Backlog, In Progress or Review, for a session that is still running, or for a directory no task claims.`}
				</p>
				<p className={cn(HELP_CLASS_NAME, "mt-2")}>
					Transcripts already older than the window are deleted on the next pass. To reclaim space now rather than
					on a schedule, use the action below.
				</p>
			</div>

			<div className="rounded-lg border border-border bg-surface-0 px-4 py-3 mb-4">
				<SettingsSwitch
					label="Keep task worktrees when a task is done"
					checked={draft.keepTaskWorktreesOnDone}
					onCheckedChange={(keepTaskWorktreesOnDone) => onChange({ keepTaskWorktreesOnDone })}
					disabled={disabled}
				/>
				<p className="text-text-secondary text-[13px] ml-11 mt-1 mb-0">
					Moving a task to Done deletes its worktree. Turn this on to keep it so you can compare the agent's
					approach, run the tests yourself, or copy a file out. Kept worktrees appear on the Done card as a
					&quot;Clean up worktree&quot; action and can be removed here in bulk.
				</p>
				{draft.keepTaskWorktreesOnDone ? (
					<div className="mt-2 ml-11 flex items-start gap-2 rounded-md border border-status-orange/40 bg-status-orange/10 px-3 py-2">
						<AlertTriangle size={14} className="mt-0.5 shrink-0 text-status-orange" />
						<p className="text-[13px] text-status-orange m-0">
							A kept worktree keeps the shared <span className="font-mono">node_modules</span> directory symlink
							alive. Running <span className="font-mono">pnpm install</span> inside a task worktree rewrites the
							main checkout's links and breaks the next build once that worktree is deleted, so run dependency
							commands in the main checkout. Keeping worktrees deliberately increases the chance of that mistake.
						</p>
					</div>
				) : null}
			</div>

			<RetainedWorktreesSettingsSection workspaceId={workspaceId} disabled={disabled} />
			{showCompactionTuning ? (
				<div className="rounded-lg border border-border bg-surface-0 px-4 py-3 mb-4">
					<h6 className="text-[12px] font-semibold uppercase tracking-wider text-text-secondary m-0 mb-1">
						Context compaction budgets
					</h6>
					<p className={cn(HELP_CLASS_NAME, "mb-3")}>
						Optional token budgets for the native Cline agent. Leave a field empty to keep the SDK default; an
						empty field is saved as no override, not as zero.
					</p>
					<div className="grid grid-cols-2 gap-3">
						<CompactionTokenField
							id="runtime-settings-compaction-reserve-tokens"
							label="Reserve tokens"
							value={draft.compactionReserveTokens}
							min={MIN_CLINE_CONTEXT_COMPACTION_RESERVE_TOKENS}
							max={MAX_CLINE_CONTEXT_COMPACTION_RESERVE_TOKENS}
							helperText="Tokens held back from the model window: compaction starts once a request would exceed the window minus this reserve. Empty keeps the SDK default threshold ratio of 0.95, so the trigger scales with each model's window instead of being pinned to a fixed reserve."
							onChange={(compactionReserveTokens) => onChange({ compactionReserveTokens })}
							disabled={disabled}
						/>
						<CompactionTokenField
							id="runtime-settings-compaction-preserve-recent-tokens"
							label="Preserve recent tokens"
							value={draft.compactionPreserveRecentTokens}
							min={MIN_CLINE_CONTEXT_COMPACTION_PRESERVE_RECENT_TOKENS}
							max={MAX_CLINE_CONTEXT_COMPACTION_PRESERVE_RECENT_TOKENS}
							helperText="Recent conversation tokens the summariser keeps verbatim so the agent does not lose the work it just did. The SDK default is 20,000 tokens."
							onChange={(compactionPreserveRecentTokens) => onChange({ compactionPreserveRecentTokens })}
							disabled={disabled}
						/>
					</div>
				</div>
			) : null}
		</>
	);
}
