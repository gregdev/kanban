// Draft shape and pure helpers for the settings dialog's Advanced section.
//
// The dialog holds these values as form drafts (env rows keep their order and
// stay editable, token budgets stay strings so an empty field can mean "no
// override"). Everything that converts a draft into persisted values lives
// here so it can be unit tested without mounting the dialog.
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
import { DEFAULT_TASK_TITLE_MAX_CHARS, normalizeTaskTitleMaxChars } from "@runtime-task-title";

import type { RuntimeConfigResponse } from "@/runtime/types";

export interface AgentEnvDraftRow {
	key: string;
	value: string;
}

export interface AdvancedSettingsDraft {
	agentPathPrepend: string[];
	agentEnv: AgentEnvDraftRow[];
	dependencyHandoffContextEnabled: boolean;
	linkedTaskAutostartEnabled: boolean;
	keepTaskWorktreesOnDone: boolean;
	/**
	 * Global cap on running agent sessions, as draft text. Empty means "no
	 * value typed yet", which saves as the default (`0`, unlimited).
	 */
	maxConcurrentTaskSessions: string;
	/** Max age (hours) of a queued backlog start before it is dropped. */
	queuedTaskStartMaxAgeHours: string;
	/** Scrollback lines the server keeps per terminal session (applies on start). */
	terminalScrollbackLines: string;
	/** Longest title, in characters, that task-title derivation may produce. */
	taskTitleMaxChars: string;
	/**
	 * Days to keep a Done task's transcript, as draft text. `0` means keep
	 * forever and is the default.
	 */
	transcriptRetentionDays: string;
	/** Empty string means "keep the SDK default" and persists as `null`. */
	compactionReserveTokens: string;
	/** Empty string means "keep the SDK default" and persists as `null`. */
	compactionPreserveRecentTokens: string;
}

export function createEmptyAdvancedSettingsDraft(): AdvancedSettingsDraft {
	return {
		agentPathPrepend: [],
		agentEnv: [],
		dependencyHandoffContextEnabled: true,
		linkedTaskAutostartEnabled: true,
		keepTaskWorktreesOnDone: false,
		maxConcurrentTaskSessions: String(DEFAULT_MAX_CONCURRENT_TASK_SESSIONS),
		queuedTaskStartMaxAgeHours: String(DEFAULT_QUEUED_TASK_START_MAX_AGE_HOURS),
		terminalScrollbackLines: String(DEFAULT_TERMINAL_SCROLLBACK_LINES),
		taskTitleMaxChars: String(DEFAULT_TASK_TITLE_MAX_CHARS),
		transcriptRetentionDays: String(DEFAULT_TRANSCRIPT_RETENTION_DAYS),
		compactionReserveTokens: "",
		compactionPreserveRecentTokens: "",
	};
}

function compactionTokensToDraft(value: number | null | undefined): string {
	return typeof value === "number" && Number.isFinite(value) ? String(value) : "";
}

function agentEnvRecordToRows(record: Record<string, string> | null | undefined): AgentEnvDraftRow[] {
	if (!record) {
		return [];
	}
	return Object.entries(record).map(([key, value]) => ({ key, value }));
}

/** Seed the draft from the persisted runtime config (or the empty state). */
export function createAdvancedSettingsDraft(config: RuntimeConfigResponse | null): AdvancedSettingsDraft {
	return {
		agentPathPrepend: [...(config?.agentPathPrepend ?? [])],
		agentEnv: agentEnvRecordToRows(config?.agentEnv),
		dependencyHandoffContextEnabled: config?.dependencyHandoffContextEnabled ?? true,
		linkedTaskAutostartEnabled: config?.linkedTaskAutostartEnabled ?? true,
		keepTaskWorktreesOnDone: config?.keepTaskWorktreesOnDone ?? false,
		maxConcurrentTaskSessions: String(config?.maxConcurrentTaskSessions ?? DEFAULT_MAX_CONCURRENT_TASK_SESSIONS),
		queuedTaskStartMaxAgeHours: String(config?.queuedTaskStartMaxAgeHours ?? DEFAULT_QUEUED_TASK_START_MAX_AGE_HOURS),
		terminalScrollbackLines: String(config?.terminalScrollbackLines ?? DEFAULT_TERMINAL_SCROLLBACK_LINES),
		taskTitleMaxChars: String(config?.taskTitleMaxChars ?? DEFAULT_TASK_TITLE_MAX_CHARS),
		transcriptRetentionDays: String(config?.transcriptRetentionDays ?? DEFAULT_TRANSCRIPT_RETENTION_DAYS),
		compactionReserveTokens: compactionTokensToDraft(config?.clineContextCompaction?.reserveTokens),
		compactionPreserveRecentTokens: compactionTokensToDraft(config?.clineContextCompaction?.preserveRecentTokens),
	};
}

/**
 * Parse the session-cap draft. The runtime is the source of truth for clamping,
 * but the dialog compares drafts to decide whether the form is dirty, so it has
 * to agree with the runtime: an empty/blank field means the default (`0`,
 * unlimited) and out-of-range values clamp to the supported window.
 */
export function parseMaxConcurrentTaskSessionsDraft(draft: string): number {
	const trimmed = draft.trim();
	if (!trimmed) {
		return DEFAULT_MAX_CONCURRENT_TASK_SESSIONS;
	}
	const parsed = Number(trimmed);
	if (!Number.isFinite(parsed)) {
		return DEFAULT_MAX_CONCURRENT_TASK_SESSIONS;
	}
	return Math.min(MAX_MAX_CONCURRENT_TASK_SESSIONS, Math.max(MIN_MAX_CONCURRENT_TASK_SESSIONS, Math.round(parsed)));
}

/**
 * Parse a token-budget draft. An empty field is a deliberate "no override", so
 * it becomes `null` rather than `0` (which the runtime would clamp up to its
 * minimum on the way in).
 */
/**
 * Parse the queued-start max-age draft. Like the session cap, the runtime clamps
 * the value; the dialog only needs to agree with it so the dirty flag is right.
 */
export function parseQueuedTaskStartMaxAgeHoursDraft(draft: string): number {
	const trimmed = draft.trim();
	if (!trimmed) {
		return DEFAULT_QUEUED_TASK_START_MAX_AGE_HOURS;
	}
	const parsed = Number(trimmed);
	if (!Number.isFinite(parsed)) {
		return DEFAULT_QUEUED_TASK_START_MAX_AGE_HOURS;
	}
	return Math.min(
		MAX_QUEUED_TASK_START_MAX_AGE_HOURS,
		Math.max(MIN_QUEUED_TASK_START_MAX_AGE_HOURS, Math.round(parsed)),
	);
}

/**
 * Parse the terminal scrollback draft. Like the session cap, the runtime clamps
 * the value; the dialog only needs to agree with it so the dirty flag is right.
 */
export function parseTerminalScrollbackLinesDraft(draft: string): number {
	const trimmed = draft.trim();
	if (!trimmed) {
		return DEFAULT_TERMINAL_SCROLLBACK_LINES;
	}
	const parsed = Number(trimmed);
	if (!Number.isFinite(parsed)) {
		return DEFAULT_TERMINAL_SCROLLBACK_LINES;
	}
	return Math.min(MAX_TERMINAL_SCROLLBACK_LINES, Math.max(MIN_TERMINAL_SCROLLBACK_LINES, Math.round(parsed)));
}

/**
 * Parse the task-title cap draft. Normalization is shared with the runtime
 * (`normalizeTaskTitleMaxChars`), so a draft can never disagree with the value
 * the persisted config will report back.
 */
export function parseTaskTitleMaxCharsDraft(draft: string): number {
	const trimmed = draft.trim();
	if (!trimmed) {
		return DEFAULT_TASK_TITLE_MAX_CHARS;
	}
	const parsed = Number(trimmed);
	if (!Number.isFinite(parsed)) {
		return DEFAULT_TASK_TITLE_MAX_CHARS;
	}
	return normalizeTaskTitleMaxChars(parsed);
}

/**
 * Parse the transcript-retention draft. Blank means the default (`0`, keep
 * forever); out-of-range values clamp to the window the runtime accepts, so the
 * dialog's dirty check agrees with what gets persisted.
 */
export function parseTranscriptRetentionDaysDraft(draft: string): number {
	const trimmed = draft.trim();
	if (!trimmed) {
		return DEFAULT_TRANSCRIPT_RETENTION_DAYS;
	}
	const parsed = Number(trimmed);
	if (!Number.isFinite(parsed)) {
		return DEFAULT_TRANSCRIPT_RETENTION_DAYS;
	}
	return Math.min(MAX_TRANSCRIPT_RETENTION_DAYS, Math.max(MIN_TRANSCRIPT_RETENTION_DAYS, Math.round(parsed)));
}

export function parseCompactionTokenDraft(draft: string): number | null {
	const trimmed = draft.trim();
	if (!trimmed) {
		return null;
	}
	const parsed = Number(trimmed);
	if (!Number.isFinite(parsed)) {
		return null;
	}
	return Math.round(parsed);
}

/** Trim, drop blank rows, and keep the user's ordering. */
export function normalizeAgentPathPrependDraft(entries: readonly string[]): string[] {
	return entries.map((entry) => entry.trim()).filter((entry) => entry.length > 0);
}

/**
 * Build the `agentEnv` record sent to the runtime. Blank keys are skipped (the
 * runtime's own `normalizeAgentEnv` drops them too) and a later duplicate wins,
 * matching the persisted shape.
 */
export function buildAgentEnvRecord(rows: readonly AgentEnvDraftRow[]): Record<string, string> {
	const record: Record<string, string> = {};
	for (const row of rows) {
		const key = row.key.trim();
		if (!key) {
			continue;
		}
		record[key] = row.value;
	}
	return record;
}

/** First key that appears more than once (trimmed), or null when all are unique. */
export function findDuplicateAgentEnvKey(rows: readonly AgentEnvDraftRow[]): string | null {
	const seen = new Set<string>();
	for (const row of rows) {
		const key = row.key.trim();
		if (!key) {
			continue;
		}
		if (seen.has(key)) {
			return key;
		}
		seen.add(key);
	}
	return null;
}

export function areStringListsEqual(left: readonly string[], right: readonly string[]): boolean {
	return left.length === right.length && left.every((entry, index) => entry === right[index]);
}

export function areAgentEnvRecordsEqual(left: Record<string, string>, right: Record<string, string>): boolean {
	const leftKeys = Object.keys(left);
	if (leftKeys.length !== Object.keys(right).length) {
		return false;
	}
	return leftKeys.every((key) => left[key] === right[key]);
}

const WINDOWS_ABSOLUTE_PATH_PATTERN = /^[A-Za-z]:[\\/]/;
const UNC_ABSOLUTE_PATH_PATTERN = /^\\\\/;
const HOME_TOKEN_PATTERN = /^\$(?:\{HOME\}|HOME)(?![A-Za-z0-9_])/;

/**
 * Display-only sanity check for a PATH row. The runtime is the source of truth
 * (`normalizeAgentPathPrepend` expands home tokens, drops relative entries and
 * dedupes with the *runtime's* platform), so this only decides whether to warn
 * that an entry will be dropped. Blank rows count as fine while being edited.
 */
export function looksLikeAbsoluteAgentPath(value: string): boolean {
	const trimmed = value.trim();
	if (!trimmed) {
		return true;
	}
	if (trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
		return true;
	}
	if (trimmed.startsWith("/")) {
		return true;
	}
	if (HOME_TOKEN_PATTERN.test(trimmed)) {
		return true;
	}
	return WINDOWS_ABSOLUTE_PATH_PATTERN.test(trimmed) || UNC_ABSOLUTE_PATH_PATTERN.test(trimmed);
}
