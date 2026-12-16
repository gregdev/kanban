// Reconciles auto-review state inside the runtime instead of a browser tab.
//
// The browser implementation lived in a React effect and lost pending git
// actions on unmount, reload, or project switch. This module observes durable
// state (the board card's `pendingGitAction` field) and corrects the
// difference each cycle, so auto-review keeps running with no client
// connected and recovers armed cards after a restart.
//
// Git metadata is probed on demand: each cycle selects candidate cards from
// the board first, then probes only the worktrees of those candidates. A
// workspace with no auto-review candidates costs zero git work.

import type { ClineTaskSessionService } from "../cline-sdk/cline-task-session-service";
import type {
	RuntimeAgentId,
	RuntimeBoardCard,
	RuntimeBoardColumnId,
	RuntimeBoardData,
	RuntimeTaskAutoReviewMode,
	RuntimeTaskPendingGitAction,
	RuntimeTaskSessionSummary,
	RuntimeWorkspaceStateResponse,
} from "../core/api-contract";
import { isTaskAwaitingUserInput } from "../core/task-attention";
import { isPendingGitActionStale, moveTaskToColumn } from "../core/task-board-mutations";
import type {
	RuntimeWorkspaceAtomicMutationResponse,
	RuntimeWorkspaceAtomicMutationResult,
} from "../state/workspace-state";
import type { TerminalSessionManager } from "../terminal/session-manager";
import type { RuntimeTrpcWorkspaceScope } from "../trpc/app-router";
import { probeGitCommitEvidence } from "../workspace/git-commit-evidence";
import { probeGitWorkspaceState } from "../workspace/git-sync";
import { getTaskWorkspacePathInfo } from "../workspace/task-worktree";
import type { StartReadyDependentTasksInput, StartReadyDependentTasksResult } from "./linked-task-autostart";

/**
 * Evaluation cadence. Nothing here is latency critical: a slower interval
 * bounds the git-probe cost while still advancing cards promptly.
 *
 * Deliberately not a user setting. Unlike the terminal scrollback or the
 * title cap, this is a server loop lifetime captured once when the loop is
 * armed, not a value read per tick, so making it configurable would need a
 * restart-and-rearm path for no user benefit.
 */
const AUTO_REVIEW_EVALUATION_INTERVAL_MS = 5_000;

/**
 * Delay between pasting the git action prompt into the task terminal and
 * submitting it, matching the choreography the browser used.
 */
const AUTO_REVIEW_INPUT_SUBMIT_DELAY_MS = 200;

const AUTO_REVIEW_BASE_REF_TOKEN = "{{base_ref}}";

/**
 * How many times a partial git action (worktree commit present, base ref
 * missing it) is re-prompted before the reconciler stops and leaves a visible
 * marker on the card. `pendingGitAction.attempt` counts retries: 0 is the
 * first prompt.
 */
export const AUTO_REVIEW_MAX_COMMIT_RETRIES = 2;

export interface TaskGitPromptTemplates {
	commitPromptTemplate?: string | null;
	openPrPromptTemplate?: string | null;
	commitPromptTemplateDefault?: string | null;
	openPrPromptTemplateDefault?: string | null;
}

export interface AutoReviewWorkspace {
	workspaceId: string;
	workspacePath: string | null;
	terminalManager: TerminalSessionManager | null;
}

/** Git metadata for one task worktree, probed on demand. */
export interface AutoReviewTaskProbe {
	exists: boolean;
	headCommit: string | null;
	changedFiles: number;
	/** Resolved HEAD of the card's baseRef at probe time, or null when unknown. */
	baseHeadCommit: string | null;
	/**
	 * Count of commits in `baseRef..worktreeHead` still missing from baseRef
	 * (`git cherry` `+` lines). Zero means every worktree commit is an ancestor
	 * of, or patch-equivalent in, baseRef; null means unknown.
	 */
	commitsMissingFromBaseRef: number | null;
}

export type MutateWorkspaceState = <T>(
	workspacePath: string,
	mutate: (state: RuntimeWorkspaceStateResponse) => RuntimeWorkspaceAtomicMutationResult<T>,
) => Promise<RuntimeWorkspaceAtomicMutationResponse<T>>;

export interface CreateAutoReviewReconcilerDependencies {
	listWorkspaces: () => AutoReviewWorkspace[];
	/**
	 * Reads one workspace's board. Deliberately narrower than the full workspace
	 * state: this runs for every tracked workspace on every cycle, so it must not
	 * shell out. The full state reader resolves git metadata with synchronous
	 * `git` probes, which would block the runtime's event loop every few seconds
	 * even for a workspace with no auto-review work to do.
	 */
	getBoard: (workspaceId: string) => Promise<RuntimeBoardData>;
	mutateWorkspaceState: MutateWorkspaceState;
	getPromptTemplates: (workspaceId: string, workspacePath: string) => Promise<TaskGitPromptTemplates | null>;
	/** Workspace-level default agent; cards may override it via `agentId`. */
	getSelectedAgentId?: (workspaceId: string, workspacePath: string) => Promise<RuntimeAgentId | null>;
	/** Native Cline session service for a workspace, when one exists. */
	getClineTaskSessionService?: (workspaceId: string) => ClineTaskSessionService | null;
	/**
	 * Lazily creates the workspace's native Cline session service when no
	 * browser request has done so yet (for example right after a restart).
	 * Creation must only load state; it must not start agents or kick turns.
	 */
	getOrCreateClineTaskSessionService?: (
		workspaceId: string,
		workspacePath: string,
	) => Promise<ClineTaskSessionService> | ClineTaskSessionService;
	/**
	 * Drives linked-task auto-start after the reconciler completes an armed
	 * card, using the same server wiring as the runtime `saveState` path.
	 */
	autoStartReadyDependentTasks?: (
		workspaceScope: RuntimeTrpcWorkspaceScope,
		input: Omit<StartReadyDependentTasksInput, "workspaceScope">,
	) => Promise<StartReadyDependentTasksResult>;
	/** Probes one task worktree; injected in tests to count calls. */
	probeTaskWorkspace?: (input: {
		workspacePath: string;
		taskId: string;
		baseRef: string;
	}) => Promise<AutoReviewTaskProbe>;
	/**
	 * Notified after the reconciler mutates a board so connected browsers can
	 * resync. Optional: reconciliation is correct without it, browsers just
	 * observe the change later.
	 */
	onBoardMutated?: (workspaceId: string, workspacePath: string) => Promise<void> | void;
	evaluationIntervalMs?: number;
	now?: () => number;
	warn?: (message: string) => void;
}

export interface AutoReviewReconciler {
	/** Starts the evaluation cadence for every workspace managed by the runtime. */
	start: () => Promise<void>;
	/** Ensures a newly tracked workspace is picked up without waiting for the next cycle. */
	trackWorkspace: (workspaceId: string) => void;
	/** Stops tracking a workspace that was removed from the runtime. */
	untrackWorkspace: (workspaceId: string) => void;
	/** Runs one reconciliation cycle for a workspace. */
	evaluateWorkspace: (workspaceId: string) => Promise<void>;
	close: () => void;
}

interface ReconcilerWorkspaceRuntime {
	evaluationPromise: Promise<void> | null;
	pendingEvaluation: boolean;
	gitActionInFlightTaskIds: Set<string>;
	submitTimers: Set<NodeJS.Timeout>;
	clineUnavailableLoggedTaskIds: Set<string>;
}

function createWorkspaceRuntime(): ReconcilerWorkspaceRuntime {
	return {
		evaluationPromise: null,
		pendingEvaluation: false,
		gitActionInFlightTaskIds: new Set<string>(),
		submitTimers: new Set<NodeJS.Timeout>(),
		clineUnavailableLoggedTaskIds: new Set<string>(),
	};
}

function resolveAutoReviewMode(card: RuntimeBoardCard): RuntimeTaskAutoReviewMode {
	return card.autoReviewMode === "pr" ? "pr" : "commit";
}

function resolvePromptTemplate(action: RuntimeTaskAutoReviewMode, templates: TaskGitPromptTemplates | null): string {
	if (action === "commit") {
		const template = templates?.commitPromptTemplate?.trim();
		if (template) {
			return template;
		}
		const defaultTemplate = templates?.commitPromptTemplateDefault?.trim();
		if (defaultTemplate) {
			return defaultTemplate;
		}
		return "Handle this commit action using the provided git context.";
	}
	const template = templates?.openPrPromptTemplate?.trim();
	if (template) {
		return template;
	}
	const defaultTemplate = templates?.openPrPromptTemplateDefault?.trim();
	if (defaultTemplate) {
		return defaultTemplate;
	}
	return "Handle this pull request action using the provided git context.";
}

function buildGitActionPrompt(
	action: RuntimeTaskAutoReviewMode,
	baseRef: string,
	templates: TaskGitPromptTemplates | null,
): string {
	return resolvePromptTemplate(action, templates).replaceAll(AUTO_REVIEW_BASE_REF_TOKEN, baseRef);
}

interface CardLocation {
	columnId: RuntimeBoardColumnId;
	card: RuntimeBoardCard;
}

function findCardLocation(board: RuntimeBoardData, taskId: string): CardLocation | null {
	for (const column of board.columns) {
		for (const card of column.cards) {
			if (card.id === taskId) {
				return { columnId: column.id, card };
			}
		}
	}
	return null;
}

function replaceBoardCard(board: RuntimeBoardData, taskId: string, nextCard: RuntimeBoardCard): RuntimeBoardData {
	return {
		...board,
		columns: board.columns.map((column) => {
			if (!column.cards.some((card) => card.id === taskId)) {
				return column;
			}
			return {
				...column,
				cards: column.cards.map((card) => (card.id === taskId ? nextCard : card)),
			};
		}),
	};
}

async function defaultProbeTaskWorkspace(input: {
	workspacePath: string;
	taskId: string;
	baseRef: string;
}): Promise<AutoReviewTaskProbe> {
	const pathInfo = await getTaskWorkspacePathInfo({
		cwd: input.workspacePath,
		taskId: input.taskId,
		baseRef: input.baseRef,
	});
	if (!pathInfo.exists) {
		return {
			exists: false,
			headCommit: null,
			changedFiles: 0,
			baseHeadCommit: null,
			commitsMissingFromBaseRef: null,
		};
	}
	const [probe, evidence] = await Promise.all([
		probeGitWorkspaceState(pathInfo.path),
		probeGitCommitEvidence({
			repoPath: input.workspacePath,
			worktreePath: pathInfo.path,
			baseRef: input.baseRef,
		}),
	]);
	return {
		exists: true,
		headCommit: probe.headCommit,
		changedFiles: probe.changedFiles,
		baseHeadCommit: evidence.baseHeadCommit,
		commitsMissingFromBaseRef: evidence.commitsMissingFromBaseRef,
	};
}

export function createAutoReviewReconciler(deps: CreateAutoReviewReconcilerDependencies): AutoReviewReconciler {
	const workspaceRuntimes = new Map<string, ReconcilerWorkspaceRuntime>();
	const probeTaskWorkspace = deps.probeTaskWorkspace ?? defaultProbeTaskWorkspace;
	let disposed = false;
	let evaluationTimer: NodeJS.Timeout | null = null;

	const getOrCreateRuntime = (workspaceId: string): ReconcilerWorkspaceRuntime => {
		const existing = workspaceRuntimes.get(workspaceId);
		if (existing) {
			return existing;
		}
		const created = createWorkspaceRuntime();
		workspaceRuntimes.set(workspaceId, created);
		return created;
	};

	const armPendingGitAction = async (
		workspacePath: string,
		taskId: string,
		action: RuntimeTaskAutoReviewMode,
		headCommitAtRequest: string | null,
		baseHeadCommitAtRequest: string | null,
		timestamp: number,
	): Promise<boolean> => {
		try {
			const response = await deps.mutateWorkspaceState(workspacePath, (currentState) => {
				const location = findCardLocation(currentState.board, taskId);
				if (!location || location.columnId !== "review" || location.card.autoReviewEnabled !== true) {
					return { board: currentState.board, value: "unavailable" as const, save: false };
				}
				const existing = location.card.pendingGitAction ?? null;
				if (existing && !isPendingGitActionStale(existing, timestamp)) {
					// Another actor already armed this card; the persisted field is the lock.
					return { board: currentState.board, value: "locked" as const, save: false };
				}
				const pendingGitAction: RuntimeTaskPendingGitAction = {
					action,
					requestedAt: timestamp,
					headCommitAtRequest,
					baseHeadCommitAtRequest,
					attempt: existing ? existing.attempt + 1 : 0,
				};
				return {
					board: replaceBoardCard(currentState.board, taskId, {
						...location.card,
						pendingGitAction,
						autoReviewNotice: null,
						updatedAt: timestamp,
					}),
					value: "armed" as const,
				};
			});
			return response.value === "armed";
		} catch {
			return false;
		}
	};

	const clearPendingGitAction = async (workspacePath: string, taskId: string): Promise<boolean> => {
		try {
			const response = await deps.mutateWorkspaceState(workspacePath, (currentState) => {
				const location = findCardLocation(currentState.board, taskId);
				if (
					!location ||
					((location.card.pendingGitAction ?? null) === null && (location.card.autoReviewNotice ?? null) === null)
				) {
					return { board: currentState.board, value: false, save: false };
				}
				return {
					board: replaceBoardCard(currentState.board, taskId, {
						...location.card,
						pendingGitAction: null,
						autoReviewNotice: null,
						updatedAt: deps.now?.() ?? Date.now(),
					}),
					value: true,
				};
			});
			return response.value;
		} catch {
			return false;
		}
	};

	type PendingGitActionRetryOutcome = "retried" | "exhausted" | "unavailable";

	/**
	 * A worktree commit that never reached baseRef is retried a bounded number
	 * of times using `attempt`, then turned into a durable marker on the card
	 * with the pending action cleared. The card stays in Review so the manual
	 * Commit action remains available.
	 */
	const retryOrFailPendingGitAction = async (
		workspacePath: string,
		taskId: string,
		timestamp: number,
	): Promise<PendingGitActionRetryOutcome> => {
		try {
			const response = await deps.mutateWorkspaceState(workspacePath, (currentState) => {
				const location = findCardLocation(currentState.board, taskId);
				if (
					!location ||
					location.columnId !== "review" ||
					location.card.autoReviewEnabled !== true ||
					!location.card.pendingGitAction
				) {
					return { board: currentState.board, value: "unavailable" as const, save: false };
				}
				const pendingGitAction = location.card.pendingGitAction;
				if (pendingGitAction.attempt >= AUTO_REVIEW_MAX_COMMIT_RETRIES) {
					return {
						board: replaceBoardCard(currentState.board, taskId, {
							...location.card,
							pendingGitAction: null,
							autoReviewNotice: {
								kind: "commit_not_landed",
								baseRef: location.card.baseRef,
								detectedAt: timestamp,
							},
							updatedAt: timestamp,
						}),
						value: "exhausted" as const,
					};
				}
				return {
					board: replaceBoardCard(currentState.board, taskId, {
						...location.card,
						pendingGitAction: {
							...pendingGitAction,
							requestedAt: timestamp,
							attempt: pendingGitAction.attempt + 1,
						},
						autoReviewNotice: null,
						updatedAt: timestamp,
					}),
					value: "retried" as const,
				};
			});
			return response.value;
		} catch {
			return "unavailable";
		}
	};

	interface PendingGitActionCompletion {
		previousBoard: RuntimeBoardData;
		nextBoard: RuntimeBoardData;
		sessions: Record<string, RuntimeTaskSessionSummary>;
	}

	interface PendingGitActionBoards {
		previousBoard: RuntimeBoardData;
		nextBoard: RuntimeBoardData;
	}

	const completePendingGitAction = async (
		workspacePath: string,
		taskId: string,
		timestamp: number,
	): Promise<PendingGitActionCompletion | null> => {
		try {
			const response = await deps.mutateWorkspaceState<PendingGitActionBoards | null>(
				workspacePath,
				(currentState) => {
					const location = findCardLocation(currentState.board, taskId);
					if (!location || location.columnId !== "review") {
						return { board: currentState.board, value: null, save: false };
					}
					if (location.card.autoReviewEnabled !== true || !location.card.pendingGitAction) {
						return { board: currentState.board, value: null, save: false };
					}
					const moved = moveTaskToColumn(currentState.board, taskId, "trash", timestamp);
					if (!moved.moved || !moved.task) {
						return { board: currentState.board, value: null, save: false };
					}
					const nextBoard = replaceBoardCard(moved.board, taskId, {
						...moved.task,
						pendingGitAction: null,
						autoReviewNotice: null,
					});
					return {
						board: nextBoard,
						value: { previousBoard: currentState.board, nextBoard },
					};
				},
			);
			if (!response.value) {
				return null;
			}
			return {
				previousBoard: response.value.previousBoard,
				nextBoard: response.value.nextBoard,
				sessions: response.state.sessions,
			};
		} catch {
			return null;
		}
	};

	const autoStartReadyDependentTasksAfterCompletion = async (
		workspace: AutoReviewWorkspace,
		workspacePath: string,
		completion: PendingGitActionCompletion,
	): Promise<void> => {
		if (!deps.autoStartReadyDependentTasks) {
			return;
		}
		try {
			const result = await deps.autoStartReadyDependentTasks(
				{ workspaceId: workspace.workspaceId, workspacePath },
				{
					previousBoard: completion.previousBoard,
					nextBoard: completion.nextBoard,
					sessions: completion.sessions,
				},
			);
			for (const skipped of result.skipped) {
				deps.warn?.(`Skipped linked-task auto-start. ${skipped.message}`);
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			deps.warn?.(`Linked-task auto-start failed. ${message}`);
		}
	};

	const getClineSessionSummary = async (
		service: ClineTaskSessionService,
		taskId: string,
	): Promise<RuntimeTaskSessionSummary | null> => {
		const existing = service.getSummary(taskId);
		if (existing) {
			return existing;
		}
		try {
			// A freshly created service is empty after a restart; loading the
			// persisted SDK session gives the arming guard a delivery channel
			// without starting an agent or kicking a turn.
			return await service.rebindPersistedTaskSession(taskId);
		} catch {
			return null;
		}
	};

	const resolveClineTaskSessionService = async (
		workspaceId: string,
		workspacePath: string,
	): Promise<ClineTaskSessionService | null> => {
		const existing = deps.getClineTaskSessionService?.(workspaceId) ?? null;
		if (existing) {
			return existing;
		}
		if (!deps.getOrCreateClineTaskSessionService) {
			return null;
		}
		try {
			return await deps.getOrCreateClineTaskSessionService(workspaceId, workspacePath);
		} catch {
			return null;
		}
	};

	const triggerTerminalGitAction = (
		terminalManager: TerminalSessionManager,
		card: RuntimeBoardCard,
		prompt: string,
		runtime: ReconcilerWorkspaceRuntime,
	): boolean => {
		let accepted: RuntimeTaskSessionSummary | null = null;
		try {
			accepted = terminalManager.writeInput(card.id, Buffer.from(prompt, "utf8"));
		} catch {
			accepted = null;
		}
		if (!accepted) {
			return false;
		}
		// Submit after the paste settles, mirroring the browser choreography.
		const submitTimer = setTimeout(() => {
			runtime.submitTimers.delete(submitTimer);
			try {
				terminalManager.writeInput(card.id, Buffer.from("\r", "utf8"));
			} catch {
				// The session died between prompt and submit; the failed trigger disarms.
			}
		}, AUTO_REVIEW_INPUT_SUBMIT_DELAY_MS);
		submitTimer.unref();
		runtime.submitTimers.add(submitTimer);
		return true;
	};

	const triggerClineGitAction = async (
		service: ClineTaskSessionService,
		card: RuntimeBoardCard,
		prompt: string,
	): Promise<boolean> => {
		try {
			// Mirrors the chat-send route: retry once after rebinding a persisted
			// session whose SDK handle was lost (for example across a restart).
			let summary = await service.sendTaskSessionInput(card.id, prompt, "act");
			if (!summary) {
				const rebound = await service.rebindPersistedTaskSession(card.id);
				if (rebound) {
					summary = await service.sendTaskSessionInput(card.id, prompt, "act");
				}
			}
			return summary !== null;
		} catch {
			return false;
		}
	};

	const triggerGitAction = async (input: {
		workspace: AutoReviewWorkspace;
		card: RuntimeBoardCard;
		effectiveAgent: RuntimeAgentId | null;
		clineSessionService: ClineTaskSessionService | null;
		templates: TaskGitPromptTemplates | null;
		runtime: ReconcilerWorkspaceRuntime;
	}): Promise<boolean> => {
		const action = resolveAutoReviewMode(input.card);
		const prompt = buildGitActionPrompt(action, input.card.baseRef, input.templates);
		if (input.effectiveAgent === "cline") {
			return input.clineSessionService
				? await triggerClineGitAction(input.clineSessionService, input.card, prompt)
				: false;
		}
		if (!input.workspace.terminalManager) {
			return false;
		}
		return triggerTerminalGitAction(input.workspace.terminalManager, input.card, prompt, input.runtime);
	};

	const reconcileWorkspace = async (
		workspace: AutoReviewWorkspace,
		workspacePath: string,
		board: RuntimeBoardData,
		runtime: ReconcilerWorkspaceRuntime,
	): Promise<void> => {
		const timestamp = deps.now?.() ?? Date.now();
		// Aborted mid-cycle when the workspace gets removed (project deletion or
		// shutdown); mutating a workspace that is being torn down could resurrect it.
		const stillTracked = (): boolean => workspaceRuntimes.has(workspace.workspaceId);
		let boardMutated = false;

		// Housekeeping pass first: armed cards that left review (or lost the
		// auto-review toggle) are disarmed. This needs no git work.
		const candidates: RuntimeBoardCard[] = [];
		for (const column of board.columns) {
			for (const card of column.cards) {
				const pendingGitAction = card.pendingGitAction ?? null;
				const hasAutoReviewState = pendingGitAction !== null || (card.autoReviewNotice ?? null) !== null;
				if (column.id !== "review") {
					// A card that left review while armed must not stay armed forever.
					if (hasAutoReviewState && stillTracked() && (await clearPendingGitAction(workspacePath, card.id))) {
						boardMutated = true;
					}
					continue;
				}
				if (card.autoReviewEnabled !== true) {
					if (hasAutoReviewState && stillTracked() && (await clearPendingGitAction(workspacePath, card.id))) {
						boardMutated = true;
					}
					continue;
				}
				candidates.push(card);
			}
		}

		// No candidates: nothing to probe, nothing to arm or complete. This is the
		// common case and must cost zero git work.
		if (candidates.length > 0) {
			let selectedAgentId: RuntimeAgentId | null = null;
			try {
				selectedAgentId = (await deps.getSelectedAgentId?.(workspace.workspaceId, workspacePath)) ?? null;
			} catch {
				selectedAgentId = null;
			}
			let templates: TaskGitPromptTemplates | null = null;
			try {
				templates = await deps.getPromptTemplates(workspace.workspaceId, workspacePath);
			} catch {
				templates = null;
			}
			// One probe per card per cycle, even if both the armed and unarmed
			// branches look at the same card.
			const probeCache = new Map<string, Promise<AutoReviewTaskProbe>>();
			let resolvedClineSessionService: ClineTaskSessionService | null | undefined;
			const getClineSessionServiceForCycle = async (): Promise<ClineTaskSessionService | null> => {
				if (resolvedClineSessionService !== undefined) {
					return resolvedClineSessionService;
				}
				resolvedClineSessionService = await resolveClineTaskSessionService(workspace.workspaceId, workspacePath);
				return resolvedClineSessionService;
			};
			const probeTask = (card: RuntimeBoardCard): Promise<AutoReviewTaskProbe> => {
				const cached = probeCache.get(card.id);
				if (cached) {
					return cached;
				}
				const probe = probeTaskWorkspace({
					workspacePath,
					taskId: card.id,
					baseRef: card.baseRef,
				}).catch(
					() =>
						({
							exists: false,
							headCommit: null,
							changedFiles: 0,
							baseHeadCommit: null,
							commitsMissingFromBaseRef: null,
						}) satisfies AutoReviewTaskProbe,
				);
				probeCache.set(card.id, probe);
				return probe;
			};

			for (const card of candidates) {
				if (!stillTracked()) {
					break;
				}
				const pendingGitAction = card.pendingGitAction ?? null;
				const effectiveAgent = card.agentId ?? selectedAgentId;
				const clineSessionService = effectiveAgent === "cline" ? await getClineSessionServiceForCycle() : null;
				const sessionSummary =
					clineSessionService !== null
						? await getClineSessionSummary(clineSessionService, card.id)
						: (workspace.terminalManager?.getSummary(card.id) ?? null);
				// An agent parked on a question is not finished, even when its
				// worktree already has changes: hold both arming and completion until
				// the user answers. An arming state persisted before the question is
				// kept, so the card still completes once the agent commits.
				const awaitingUserInput = isTaskAwaitingUserInput(sessionSummary);

				if (pendingGitAction) {
					if (isPendingGitActionStale(pendingGitAction, timestamp)) {
						if (await clearPendingGitAction(workspacePath, card.id)) {
							boardMutated = true;
						}
						continue;
					}
					if (awaitingUserInput) {
						continue;
					}
					// Completion is judged on evidence: the worktree gained a commit
					// AND that commit reached baseRef by patch equivalence. A moved
					// worktree HEAD alone proves nothing.
					const probe = await probeTask(card);
					const worktreeGainedCommit =
						probe.exists &&
						probe.headCommit !== null &&
						probe.headCommit !== pendingGitAction.headCommitAtRequest;
					if (!worktreeGainedCommit) {
						continue;
					}
					const baseHeadAtRequest = pendingGitAction.baseHeadCommitAtRequest ?? null;
					const baseHeadAdvanced =
						baseHeadAtRequest === null ||
						(probe.baseHeadCommit !== null && probe.baseHeadCommit !== baseHeadAtRequest);
					const commitsLanded = probe.commitsMissingFromBaseRef === 0;
					if (baseHeadAdvanced && commitsLanded) {
						if (stillTracked()) {
							const completion = await completePendingGitAction(workspacePath, card.id, timestamp);
							if (completion) {
								boardMutated = true;
								if (stillTracked()) {
									await autoStartReadyDependentTasksAfterCompletion(workspace, workspacePath, completion);
								}
							}
						}
						continue;
					}
					// Committed in the worktree, but baseRef does not contain it. Never
					// complete and never touch the worktree; re-prompt a bounded number
					// of times, then leave a durable marker in Review so the manual
					// Commit action stays available.
					if (sessionSummary?.state === "running") {
						// Let the agent finish its current turn before re-prompting it.
						continue;
					}
					if (!stillTracked()) {
						break;
					}
					const retryNumber = pendingGitAction.attempt + 1;
					const retryOutcome = await retryOrFailPendingGitAction(workspacePath, card.id, timestamp);
					if (retryOutcome === "unavailable") {
						continue;
					}
					boardMutated = true;
					if (retryOutcome === "exhausted") {
						deps.warn?.(
							`Auto-review: task "${card.id}" committed in its worktree but its commits never reached "${card.baseRef}" after ${AUTO_REVIEW_MAX_COMMIT_RETRIES + 1} attempts; leaving the card in Review.`,
						);
						continue;
					}
					deps.warn?.(
						`Auto-review: task "${card.id}" committed in its worktree but the commit is not in "${card.baseRef}"; re-prompting the agent (retry ${retryNumber} of ${AUTO_REVIEW_MAX_COMMIT_RETRIES}).`,
					);
					runtime.gitActionInFlightTaskIds.add(card.id);
					try {
						const triggered = await triggerGitAction({
							workspace,
							card,
							effectiveAgent,
							clineSessionService,
							templates,
							runtime,
						});
						if (!triggered && stillTracked() && (await clearPendingGitAction(workspacePath, card.id))) {
							boardMutated = true;
						}
					} finally {
						runtime.gitActionInFlightTaskIds.delete(card.id);
					}
					continue;
				}

				// A card whose auto-commit already exhausted its retries stays in
				// Review with a marker until the user moves it or turns auto-review
				// back on; it must not be re-armed automatically.
				if ((card.autoReviewNotice ?? null) !== null) {
					continue;
				}

				if (awaitingUserInput) {
					continue;
				}

				// Never arm a card whose delivery channel is missing: it could only
				// "complete" via the staleness timeout, which silently strands it.
				if (effectiveAgent === "cline") {
					if (!clineSessionService || !sessionSummary) {
						if (!runtime.clineUnavailableLoggedTaskIds.has(card.id)) {
							runtime.clineUnavailableLoggedTaskIds.add(card.id);
							deps.warn?.(
								`Auto-review is waiting for a native Cline session for task "${card.id}"; the card stays unarmed until one exists.`,
							);
						}
						continue;
					}
				} else if (!workspace.terminalManager || !sessionSummary) {
					// No terminal session to deliver the prompt to.
					continue;
				}

				const probe = await probeTask(card);
				// Review entries with zero changes (common during planning loops)
				// are intentionally ignored.
				if (!probe.exists || probe.changedFiles <= 0 || runtime.gitActionInFlightTaskIds.has(card.id)) {
					continue;
				}

				runtime.gitActionInFlightTaskIds.add(card.id);
				try {
					const armed = await armPendingGitAction(
						workspacePath,
						card.id,
						resolveAutoReviewMode(card),
						probe.headCommit,
						probe.baseHeadCommit,
						timestamp,
					);
					if (!armed || !stillTracked()) {
						continue;
					}
					boardMutated = true;
					const triggered = await triggerGitAction({
						workspace,
						card,
						effectiveAgent,
						clineSessionService,
						templates,
						runtime,
					});
					if (!triggered && stillTracked() && (await clearPendingGitAction(workspacePath, card.id))) {
						boardMutated = true;
					}
				} finally {
					runtime.gitActionInFlightTaskIds.delete(card.id);
				}
			}
		}

		if (boardMutated && stillTracked()) {
			try {
				await deps.onBoardMutated?.(workspace.workspaceId, workspacePath);
			} catch {
				// Broadcast is best-effort; the persisted board is already correct.
			}
		}
	};

	const evaluateWorkspaceOnce = async (workspaceId: string, runtime: ReconcilerWorkspaceRuntime): Promise<void> => {
		const workspace = deps.listWorkspaces().find((candidate) => candidate.workspaceId === workspaceId) ?? null;
		const workspacePath = workspace?.workspacePath ?? null;
		if (!workspace || !workspacePath) {
			workspaceRuntimes.delete(workspaceId);
			return;
		}

		let board: RuntimeBoardData;
		try {
			board = await deps.getBoard(workspace.workspaceId);
		} catch (error) {
			deps.warn?.(`Auto-review could not read the board for ${workspace.workspaceId}: ${String(error)}`);
			return;
		}
		// The workspace may have been untracked while its board was being read.
		if (!workspaceRuntimes.has(workspaceId)) {
			return;
		}

		await reconcileWorkspace(workspace, workspacePath, board, runtime);
	};

	const evaluateWorkspace = async (workspaceId: string): Promise<void> => {
		if (disposed) {
			return;
		}
		const runtime = getOrCreateRuntime(workspaceId);
		// One evaluation chain per workspace. Late callers mark a pending cycle and
		// wait for the running chain, then run their own cycle, so every caller
		// observes a settled state.
		while (runtime.evaluationPromise) {
			runtime.pendingEvaluation = true;
			await runtime.evaluationPromise;
			if (disposed) {
				return;
			}
		}
		const chain = (async () => {
			do {
				runtime.pendingEvaluation = false;
				await evaluateWorkspaceOnce(workspaceId, runtime);
			} while (runtime.pendingEvaluation && !disposed);
		})()
			.catch((error) => {
				deps.warn?.(`Auto-review evaluation failed for ${workspaceId}: ${String(error)}`);
			})
			.finally(() => {
				runtime.evaluationPromise = null;
			});
		runtime.evaluationPromise = chain;
		await chain;
	};

	const evaluateAllWorkspaces = (): void => {
		for (const workspace of deps.listWorkspaces()) {
			if (workspace.workspacePath) {
				void evaluateWorkspace(workspace.workspaceId);
			}
		}
	};

	return {
		start: async () => {
			if (disposed) {
				return;
			}
			const intervalMs = deps.evaluationIntervalMs ?? AUTO_REVIEW_EVALUATION_INTERVAL_MS;
			if (!evaluationTimer) {
				evaluationTimer = setInterval(() => {
					if (!disposed) {
						evaluateAllWorkspaces();
					}
				}, intervalMs);
				evaluationTimer.unref();
			}
			evaluateAllWorkspaces();
		},
		trackWorkspace: (workspaceId: string) => {
			void evaluateWorkspace(workspaceId);
		},
		untrackWorkspace: (workspaceId: string) => {
			const runtime = workspaceRuntimes.get(workspaceId);
			if (runtime) {
				for (const timer of runtime.submitTimers) {
					clearTimeout(timer);
				}
			}
			workspaceRuntimes.delete(workspaceId);
		},
		evaluateWorkspace,
		close: () => {
			disposed = true;
			if (evaluationTimer) {
				clearInterval(evaluationTimer);
				evaluationTimer = null;
			}
			for (const runtime of workspaceRuntimes.values()) {
				for (const timer of runtime.submitTimers) {
					clearTimeout(timer);
				}
				runtime.submitTimers.clear();
				runtime.gitActionInFlightTaskIds.clear();
				runtime.clineUnavailableLoggedTaskIds.clear();
			}
			workspaceRuntimes.clear();
		},
	};
}
