// Linked-task auto-start.
//
// A task that is linked to a backlog task becomes a "ready" dependency when it
// leaves review for Done. Starting that backlog task used to live inline in the
// CLI trash path, which meant completing a task from the UI (or from any other
// board mutation that only goes through `workspace.saveState`) silently left
// the whole chain parked in backlog.
//
// This module owns the behavior for every caller:
//   - the runtime server invokes it from the `saveState` handler after the board
//     is persisted and broadcast, diffing the previous persisted board against
//     the incoming one so only an actual review -> trash transition triggers it;
//   - the auto-review reconciler invokes it after an auto-commit completion moves
//     a review card to Done, passing the mutation's before/after boards so the
//     same server-side transition starts dependents with no browser attached;
//   - the CLI trash command invokes the same service with its runtime-backed
//     session starter instead of keeping its own copy of the loop.
//
// The board diff itself is pure in-memory work. Starting a task is delegated to
// the injected `startTaskSession`, which the runtime server binds to
// `startWorkspaceTaskSession` from `task-session-start.ts` (worktree ensure +
// Cline or PTY session start), and which the CLI binds to its runtime tRPC
// client. Moving the task to in_progress is persisted here so both callers and
// both agent runtimes behave identically.
import type { ClineTaskSessionService } from "../cline-sdk/cline-task-session-service";
import type {
	RuntimeBoardCard,
	RuntimeBoardColumnId,
	RuntimeBoardData,
	RuntimeTaskSessionStartRequest,
	RuntimeTaskSessionStartResponse,
	RuntimeTaskSessionSummary,
	RuntimeWorkspaceStateResponse,
} from "../core/api-contract";
import { loadGlobalRuntimeConfig, type RuntimeConfigState } from "../config/runtime-config";
import { buildDependencyHandoffNote, prependDependencyHandoffNote } from "../core/dependency-handoff";
import {
	getReadyLinkedTaskIdsForTaskInTrash,
	getTaskColumnId,
	moveTaskToColumn,
	updateTaskDependencies,
} from "../core/task-board-mutations";
import { BOARD_COLUMN_LABEL } from "../core/task-session-column";
import { mutateWorkspaceState, type RuntimeWorkspaceAtomicMutationResponse } from "../state/workspace-state";
import type { TerminalSessionManager } from "../terminal/session-manager";
import type { RuntimeTrpcWorkspaceScope } from "../trpc/app-router";
import { resolveDependencyHandoffCommit } from "../workspace/dependency-handoff-commit";
import { describeTaskSessionCapacityLimit } from "./task-session-capacity";
import { type StartWorkspaceTaskSessionDependencies, startWorkspaceTaskSession } from "./task-session-start";

export type ReadyDependentTaskSkipReason =
	| "not_backlog"
	| "session_running"
	| "already_starting"
	| "missing_card"
	/** The global auto-start switch is off, so the dependent stays in backlog. */
	| "autostart_disabled"
	/**
	 * The global session cap is full. Auto-start defers instead of failing: the
	 * dependent stays in backlog for a later manual start (or a later save).
	 */
	| "session_capacity";

export interface SkippedReadyDependentTask {
	taskId: string;
	reason: ReadyDependentTaskSkipReason;
	message: string;
}

export interface StartedReadyDependentTask {
	taskId: string;
	ok: boolean;
	error?: string;
	movedToInProgress?: boolean;
}

/**
 * What `moveTaskToInProgress` decided about the dependent's card.
 *
 * This used to be a bare boolean with two silent no-op branches, so an auto-start
 * whose card never left backlog (task `e2877`) left no server-side trace at all.
 * Every branch is named here so the caller always has a line to log.
 */
export type MoveTaskToInProgressOutcome =
	| { kind: "moved" }
	| { kind: "already_in_progress"; columnId: RuntimeBoardColumnId }
	/** The card contradicts its just-started session; nothing was moved. */
	| { kind: "not_in_backlog"; columnId: RuntimeBoardColumnId }
	| { kind: "missing_card" }
	/** `moveTaskToColumn` refused even though the card was in backlog. */
	| { kind: "move_failed"; columnId: RuntimeBoardColumnId };

export interface MoveTaskToInProgressLogLine {
	/** `info` for the expected outcomes, `warn` for a card that contradicts its session. */
	level: "info" | "warn";
	message: string;
}

/**
 * The one log line for a post-start card move.
 *
 * Both no-op branches of the old implementation returned `false` without saying
 * why, which is what made the backlog/awaiting_review disagreement unfindable.
 */
export function describeMoveTaskToInProgressOutcome(
	taskId: string,
	outcome: MoveTaskToInProgressOutcome,
): MoveTaskToInProgressLogLine {
	switch (outcome.kind) {
		case "moved":
			return {
				level: "info",
				message: `Started linked task "${taskId}" and moved its card from Backlog to In Progress.`,
			};
		case "already_in_progress":
			return {
				level: "info",
				message: `Started linked task "${taskId}"; its card was already in In Progress, so no move was needed.`,
			};
		case "not_in_backlog":
			// Warn even when the column itself is legal (Review during an auto-review
			// turn): a start that expected a backlog card and found another column is
			// a race the operator should be able to see.
			return {
				level: "warn",
				message:
					`Started linked task "${taskId}" but its card is in ${BOARD_COLUMN_LABEL[outcome.columnId]} instead of Backlog, ` +
					"so it was left there. If that column and the running session disagree, the next save or startup will move it.",
			};
		case "missing_card":
			return {
				level: "warn",
				message: `Started linked task "${taskId}" but its card is not on the board, so nothing was moved to In Progress.`,
			};
		case "move_failed":
			return {
				level: "warn",
				message: `Started linked task "${taskId}" but its card could not be moved from ${BOARD_COLUMN_LABEL[outcome.columnId]} to In Progress.`,
			};
	}
}

export interface PlanReadyDependentTaskStartsInput {
	previousBoard: RuntimeBoardData;
	nextBoard: RuntimeBoardData;
	sessions?: Readonly<Record<string, RuntimeTaskSessionSummary>>;
	inFlightTaskIds?: ReadonlySet<string>;
}

export interface PlannedReadyDependentTaskStarts {
	/** Tasks that were in review in `previousBoard` and are in trash in `nextBoard`. */
	trashedTaskIds: string[];
	/** Dependent tasks that are safe to start now. */
	readyTaskIds: string[];
	/**
	 * For every ready dependent, the trashed prerequisite that unblocked it. When
	 * several prerequisites finish in the same save the first one is kept, which
	 * keeps the handoff note to a single factual pointer.
	 */
	prerequisiteTaskIdByReadyTaskId: Record<string, string>;
	/** Dependent tasks that were unblocked but deliberately not started. */
	skipped: SkippedReadyDependentTask[];
}

export interface StartReadyDependentTasksInput extends PlanReadyDependentTaskStartsInput {
	workspaceScope: RuntimeTrpcWorkspaceScope;
}

export interface StartReadyDependentTasksResult {
	trashedTaskIds: string[];
	readyTaskIds: string[];
	started: StartedReadyDependentTask[];
	skipped: SkippedReadyDependentTask[];
	/**
	 * Latest persisted state after the last in_progress move, when one happened.
	 * Callers that already saved the board should return this instead of their
	 * pre-auto-start response so the revision the client stores matches the
	 * server (the auto-start writes bump it).
	 */
	finalState?: RuntimeWorkspaceStateResponse;
}

export interface StartReadyDependentTasksDependencies {
	/**
	 * Starts the task session. The runtime server binds this to
	 * `startWorkspaceTaskSession` (task-session-start.ts) so native Cline and PTY
	 * agents share the same worktree/session/checkpoint behavior; the CLI binds
	 * it to its runtime tRPC client.
	 */
	startTaskSession: (
		workspaceScope: RuntimeTrpcWorkspaceScope,
		request: RuntimeTaskSessionStartRequest,
	) => Promise<RuntimeTaskSessionStartResponse>;
	/** Optional live check; the persisted session snapshot is checked regardless. */
	isTaskSessionRunning?: (workspaceScope: RuntimeTrpcWorkspaceScope, taskId: string) => boolean | Promise<boolean>;
	/**
	 * Reads the global automation gates. Defaults to the persisted runtime
	 * config, read once for both flags so the CLI and the runtime server cannot
	 * drift and cannot observe a half-updated config.
	 */
	loadAutomationGates?: () => LinkedTaskAutomationGates | Promise<LinkedTaskAutomationGates>;
	/** Informational line, e.g. the card move a successful auto-start performed. */
	log?: (message: string) => void;
	warn?: (message: string) => void;
}

/**
 * The two global switches that govern linked-task automation. They are read
 * together, in one `loadGlobalRuntimeConfig` call, so enabling one can never
 * leave the other unread.
 */
export interface LinkedTaskAutomationGates {
	/** Adds the harness handoff note to the dependent's kickoff prompt. */
	dependencyHandoffContextEnabled: boolean;
	/** Whether an unblocked backlog dependent may be started automatically. */
	linkedTaskAutostartEnabled: boolean;
}

const DEFAULT_AUTOMATION_GATES: LinkedTaskAutomationGates = {
	dependencyHandoffContextEnabled: true,
	linkedTaskAutostartEnabled: true,
};

function buildColumnIdByTaskId(board: RuntimeBoardData): Map<string, RuntimeBoardColumnId> {
	const columnIdByTaskId = new Map<string, RuntimeBoardColumnId>();
	for (const column of board.columns) {
		for (const card of column.cards) {
			columnIdByTaskId.set(card.id, column.id);
		}
	}
	return columnIdByTaskId;
}

export function findTaskCard(board: RuntimeBoardData, taskId: string): RuntimeBoardCard | null {
	for (const column of board.columns) {
		const card = column.cards.find((candidate) => candidate.id === taskId);
		if (card) {
			return card;
		}
	}
	return null;
}

/**
 * Pure diff: task ids that were in `review` in the previous board and are in
 * `trash` in the next one. Reorders, optimistic updates and unrelated edits
 * produce no ids, which is what keeps `saveState` from starting anything.
 */
export function findTasksMovedFromReviewToTrash(
	previousBoard: RuntimeBoardData,
	nextBoard: RuntimeBoardData,
): string[] {
	const previousColumnIdByTaskId = buildColumnIdByTaskId(previousBoard);
	const trashedTaskIds: string[] = [];
	for (const column of nextBoard.columns) {
		if (column.id !== "trash") {
			continue;
		}
		for (const card of column.cards) {
			if (previousColumnIdByTaskId.get(card.id) === "review") {
				trashedTaskIds.push(card.id);
			}
		}
	}
	return trashedTaskIds;
}

interface ReadyDependentCandidate {
	taskId: string;
	/** The trashed prerequisite that unblocked this dependent. */
	prerequisiteTaskId: string;
}

function findReadyDependentCandidates(
	previousBoard: RuntimeBoardData,
	trashedTaskIds: string[],
): ReadyDependentCandidate[] {
	if (trashedTaskIds.length === 0 || previousBoard.dependencies.length === 0) {
		return [];
	}
	const candidates: ReadyDependentCandidate[] = [];
	const seen = new Set<string>();
	for (const trashedTaskId of trashedTaskIds) {
		// The previous board is the one where the task still sits in review, so the
		// dependency records are intact (reading a persisted board drops links that
		// point at Done tasks). The helper resolves the current column internally
		// and only returns backlog dependents for a review task.
		const taskReadyIds = getReadyLinkedTaskIdsForTaskInTrash(previousBoard, trashedTaskId);
		for (const taskId of taskReadyIds) {
			if (seen.has(taskId)) {
				continue;
			}
			seen.add(taskId);
			candidates.push({ taskId, prerequisiteTaskId: trashedTaskId });
		}
	}
	return candidates;
}

/**
 * Pure eligibility pass. Keeping this separate from the start loop makes the
 * "only review -> trash", "must still be backlog" and "never double-start"
 * rules unit-testable without touching the filesystem or a session manager.
 */
export function planReadyDependentTaskStarts(
	input: PlanReadyDependentTaskStartsInput,
): PlannedReadyDependentTaskStarts {
	const trashedTaskIds = findTasksMovedFromReviewToTrash(input.previousBoard, input.nextBoard);
	const candidates = findReadyDependentCandidates(input.previousBoard, trashedTaskIds);
	const inFlightTaskIds = input.inFlightTaskIds ?? new Set<string>();
	const readyTaskIds: string[] = [];
	const prerequisiteTaskIdByReadyTaskId: Record<string, string> = {};
	const skipped: SkippedReadyDependentTask[] = [];

	for (const { taskId, prerequisiteTaskId } of candidates) {
		const columnId = getTaskColumnId(input.nextBoard, taskId);
		if (columnId !== "backlog") {
			skipped.push({
				taskId,
				reason: "not_backlog",
				message: `Linked task "${taskId}" is in ${columnId ?? "an unknown column"} instead of backlog.`,
			});
			continue;
		}
		if (input.sessions?.[taskId]?.state === "running") {
			skipped.push({
				taskId,
				reason: "session_running",
				message: `Linked task "${taskId}" already has a running session.`,
			});
			continue;
		}
		if (inFlightTaskIds.has(taskId)) {
			skipped.push({
				taskId,
				reason: "already_starting",
				message: `Linked task "${taskId}" is already being started.`,
			});
			continue;
		}
		readyTaskIds.push(taskId);
		prerequisiteTaskIdByReadyTaskId[taskId] = prerequisiteTaskId;
	}

	return {
		trashedTaskIds,
		readyTaskIds,
		prerequisiteTaskIdByReadyTaskId,
		skipped,
	};
}

const inFlightTaskStartKeys = new Set<string>();

function createInFlightTaskKey(workspaceId: string, taskId: string): string {
	return `${workspaceId}\u0000${taskId}`;
}

function getInFlightTaskIds(workspaceId: string): Set<string> {
	const prefix = `${workspaceId}\u0000`;
	const taskIds = new Set<string>();
	for (const key of inFlightTaskStartKeys) {
		if (key.startsWith(prefix)) {
			const taskId = key.slice(prefix.length);
			if (taskId) {
				taskIds.add(taskId);
			}
		}
	}
	return taskIds;
}

/**
 * Moves the just-started dependent from Backlog to In Progress.
 *
 * The two no-op branches are named rather than collapsed into `false`: a start
 * that could not move its own card is exactly the state that used to go unnoticed
 * (the card stayed in backlog while the session ran a whole turn).
 */
async function moveTaskToInProgress(
	workspacePath: string,
	taskId: string,
): Promise<RuntimeWorkspaceAtomicMutationResponse<MoveTaskToInProgressOutcome>> {
	return await mutateWorkspaceState<MoveTaskToInProgressOutcome>(workspacePath, (state) => {
		const columnId = getTaskColumnId(state.board, taskId);
		if (columnId === null) {
			return {
				board: state.board,
				value: { kind: "missing_card" },
				save: false,
			};
		}
		if (columnId === "in_progress") {
			return {
				board: state.board,
				value: { kind: "already_in_progress", columnId },
				save: false,
			};
		}
		if (columnId !== "backlog") {
			return {
				board: state.board,
				value: { kind: "not_in_backlog", columnId },
				save: false,
			};
		}
		const moved = moveTaskToColumn(state.board, taskId, "in_progress");
		if (!moved.moved) {
			return {
				board: state.board,
				value: { kind: "move_failed", columnId },
				save: false,
			};
		}
		return {
			board: updateTaskDependencies(moved.board),
			value: { kind: "moved" },
		};
	});
}

function createTaskSessionStartRequest(card: RuntimeBoardCard, handoffNote: string): RuntimeTaskSessionStartRequest {
	return {
		taskId: card.id,
		// Only the kickoff request carries the note; the stored card prompt is
		// never rewritten (the board still owns the user's original text).
		prompt: prependDependencyHandoffNote(handoffNote, card.prompt),
		taskTitle: card.title,
		startInPlanMode: card.startInPlanMode,
		baseRef: card.baseRef,
		agentId: card.agentId,
		clineSettings: card.clineSettings,
	};
}

/**
 * Both automation switches come from one config read, right here, so the CLI,
 * the runtime `saveState` handler and the auto-start service cannot disagree
 * about which flags are on.
 */
async function loadDefaultAutomationGates(): Promise<LinkedTaskAutomationGates> {
	const runtimeConfig = await loadGlobalRuntimeConfig();
	return {
		dependencyHandoffContextEnabled: runtimeConfig.dependencyHandoffContextEnabled,
		linkedTaskAutostartEnabled: runtimeConfig.linkedTaskAutostartEnabled,
	};
}

async function loadAutomationGates(deps: StartReadyDependentTasksDependencies): Promise<LinkedTaskAutomationGates> {
	try {
		if (deps.loadAutomationGates) {
			return await deps.loadAutomationGates();
		}
		return await loadDefaultAutomationGates();
	} catch {
		// A config read failure must never block an auto-start; keep the defaults.
		return DEFAULT_AUTOMATION_GATES;
	}
}

/**
 * The shared wiring behind both linked-task auto-start entry points: the
 * runtime `saveState` handler and the auto-review reconciler completion path.
 * Keeping `startTaskSession`, the live-session probe, the automation gates and
 * the log sinks in one place means the two callers cannot drift apart.
 */
export interface RuntimeStartReadyDependentTasksWiring {
	getScopedTerminalManager: (scope: RuntimeTrpcWorkspaceScope) => Promise<TerminalSessionManager>;
	getScopedClineTaskSessionService: (scope: RuntimeTrpcWorkspaceScope) => Promise<ClineTaskSessionService>;
	loadScopedRuntimeConfig: (scope: RuntimeTrpcWorkspaceScope) => Promise<RuntimeConfigState>;
	listRunningTaskSessionIds: () => readonly string[];
	broadcastTaskChatCleared?: (workspaceId: string, taskId: string) => void;
	getExistingClineTaskSessionService: (workspaceId: string) => ClineTaskSessionService | null;
	log?: (message: string) => void;
	warn?: (message: string) => void;
}

export function createRuntimeStartReadyDependentTasksDependencies(
	wiring: RuntimeStartReadyDependentTasksWiring,
): StartReadyDependentTasksDependencies {
	const sessionStartDependencies: StartWorkspaceTaskSessionDependencies = {
		getScopedTerminalManager: wiring.getScopedTerminalManager,
		getScopedClineTaskSessionService: wiring.getScopedClineTaskSessionService,
		loadScopedRuntimeConfig: wiring.loadScopedRuntimeConfig,
		listRunningTaskSessionIds: wiring.listRunningTaskSessionIds,
		broadcastTaskChatCleared: wiring.broadcastTaskChatCleared,
		warn: wiring.warn,
	};
	return {
		startTaskSession: (workspaceScope, request) =>
			startWorkspaceTaskSession(sessionStartDependencies, workspaceScope, request),
		isTaskSessionRunning: async (workspaceScope, taskId) => {
			const terminalManager = await wiring.getScopedTerminalManager(workspaceScope);
			if (terminalManager.getSummary(taskId)?.state === "running") {
				return true;
			}
			// Only consult an already-created Cline service; a running Cline task
			// always has one, and creating one here would boot more machinery than a
			// running-session check needs.
			const clineTaskSessionService = wiring.getExistingClineTaskSessionService(workspaceScope.workspaceId);
			return clineTaskSessionService?.getSummary(taskId)?.state === "running";
		},
		loadAutomationGates: loadDefaultAutomationGates,
		log: wiring.log,
		warn: wiring.warn,
	};
}

interface DependencyHandoffNoteContext {
	workspaceScope: RuntimeTrpcWorkspaceScope;
	nextBoard: RuntimeBoardData;
	dependentCard: RuntimeBoardCard;
	prerequisiteTaskId: string;
}

async function buildDependencyHandoffNoteForStart(context: DependencyHandoffNoteContext): Promise<string> {
	const prerequisiteCard = findTaskCard(context.nextBoard, context.prerequisiteTaskId);
	// The dependent worktree is created from its own base ref; fall back to the
	// prerequisite's ref only when the dependent card has none.
	const baseRef = context.dependentCard.baseRef.trim() || prerequisiteCard?.baseRef.trim() || "";
	if (!baseRef) {
		return "";
	}
	const commitSha = await resolveDependencyHandoffCommit({
		workspacePath: context.workspaceScope.workspacePath,
		prerequisiteTaskId: context.prerequisiteTaskId,
		baseRef,
	});
	return buildDependencyHandoffNote({
		prerequisiteTaskId: context.prerequisiteTaskId,
		prerequisiteTitle: prerequisiteCard?.title,
		baseRef,
		commitSha,
	});
}

export async function startReadyDependentTasks(
	deps: StartReadyDependentTasksDependencies,
	input: StartReadyDependentTasksInput,
): Promise<StartReadyDependentTasksResult> {
	const { workspaceScope } = input;
	const planned = planReadyDependentTaskStarts({
		previousBoard: input.previousBoard,
		nextBoard: input.nextBoard,
		sessions: input.sessions,
		inFlightTaskIds: getInFlightTaskIds(workspaceScope.workspaceId),
	});
	const result: StartReadyDependentTasksResult = {
		trashedTaskIds: planned.trashedTaskIds,
		readyTaskIds: planned.readyTaskIds,
		started: [],
		skipped: [...planned.skipped],
	};
	if (planned.readyTaskIds.length === 0) {
		return result;
	}
	// Both gates are read together, and only once something is actually ready to
	// start, so an ordinary board save still costs no config read.
	const gates = await loadAutomationGates(deps);
	if (!gates.linkedTaskAutostartEnabled) {
		for (const taskId of planned.readyTaskIds) {
			result.skipped.push({
				taskId,
				reason: "autostart_disabled",
				message: `Linked task "${taskId}" stays in backlog because linked-task auto-start is turned off in settings.`,
			});
		}
		deps.warn?.(
			`Linked-task auto-start is turned off in settings. ${planned.readyTaskIds.length} unblocked linked task(s) stay in backlog.`,
		);
		return result;
	}
	const handoffContextEnabled = gates.dependencyHandoffContextEnabled;

	for (const taskId of planned.readyTaskIds) {
		const inFlightKey = createInFlightTaskKey(workspaceScope.workspaceId, taskId);
		// Re-check per task: a concurrent save or reconciler completion can plan
		// the same dependent before either caller registers it as in flight.
		if (inFlightTaskStartKeys.has(inFlightKey)) {
			result.skipped.push({
				taskId,
				reason: "already_starting",
				message: `Linked task "${taskId}" is already being started.`,
			});
			continue;
		}
		const card = findTaskCard(input.nextBoard, taskId);
		if (!card) {
			result.skipped.push({
				taskId,
				reason: "missing_card",
				message: `Linked task "${taskId}" is no longer on the board.`,
			});
			continue;
		}

		// Reserve before the first await: two callers that both planned this
		// dependent would otherwise pass the check while awaiting the live
		// session probe and both start it.
		inFlightTaskStartKeys.add(inFlightKey);
		try {
			if (deps.isTaskSessionRunning && (await deps.isTaskSessionRunning(workspaceScope, taskId))) {
				result.skipped.push({
					taskId,
					reason: "session_running",
					message: `Linked task "${taskId}" already has a running session.`,
				});
				continue;
			}
			const prerequisiteTaskId = planned.prerequisiteTaskIdByReadyTaskId[taskId] ?? "";
			const handoffNote =
				handoffContextEnabled && prerequisiteTaskId
					? await buildDependencyHandoffNoteForStart({
							workspaceScope,
							nextBoard: input.nextBoard,
							dependentCard: card,
							prerequisiteTaskId,
						})
					: "";
			const response = await deps.startTaskSession(workspaceScope, createTaskSessionStartRequest(card, handoffNote));
			if (!response.ok || !response.summary) {
				// A full global session cap is a deferral, not a failure: the
				// dependent stays in backlog, no slot was consumed, and the
				// prerequisite transition already happened, so nothing here is
				// half-applied. It can be started later by hand or by a later save.
				if (response.capacity) {
					const message = `Linked task "${taskId}" stays in backlog: ${describeTaskSessionCapacityLimit(response.capacity)}`;
					result.skipped.push({
						taskId,
						reason: "session_capacity",
						message,
					});
					deps.warn?.(message);
					continue;
				}
				const error = response.error ?? "Could not start task session.";
				deps.warn?.(`Could not auto-start linked task "${taskId}". ${error}`);
				result.started.push({
					taskId,
					ok: false,
					error,
				});
				continue;
			}
			let movedToInProgress = false;
			try {
				const move = await moveTaskToInProgress(workspaceScope.workspacePath, taskId);
				movedToInProgress = move.value.kind === "moved";
				// Every branch says what it did. A silent no-op here is how a card
				// was left in backlog while its session ran a full turn.
				const line = describeMoveTaskToInProgressOutcome(taskId, move.value);
				if (line.level === "warn") {
					deps.warn?.(line.message);
				} else {
					deps.log?.(line.message);
				}
				if (move.saved) {
					// Expose the latest persisted state so the caller can return a
					// response whose revision matches the board it just wrote.
					result.finalState = move.state;
				}
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				deps.warn?.(`Started linked task "${taskId}" but could not move it to in_progress. ${message}`);
			}
			result.started.push({
				taskId,
				ok: true,
				movedToInProgress,
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			deps.warn?.(`Could not auto-start linked task "${taskId}". ${message}`);
			result.started.push({
				taskId,
				ok: false,
				error: message,
			});
		} finally {
			inFlightTaskStartKeys.delete(inFlightKey);
		}
	}

	return result;
}
