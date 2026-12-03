import type { DropResult } from "@hello-pangea/dnd";
import { findSessionColumnMismatch, resolveSessionColumnId } from "@runtime-task-session-column";
import pLimit from "p-limit";
import type { Dispatch, SetStateAction } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { notifyError, showAppToast } from "@/components/app-toaster";
import { getBoardColumnTitle } from "@/data/board-data";
import { useLinkedBacklogTaskActions } from "@/hooks/use-linked-backlog-task-actions";
import { formatStartAllQueueMessage } from "@/hooks/use-task-start-actions";
import {
	MAX_PROGRAMMATIC_CARD_MOVE_RETRIES,
	type ProgrammaticCardMoveAttemptResult,
	PROGRAMMATIC_CARD_MOVE_TIMEOUT_MS,
	useProgrammaticCardMoves,
} from "@/hooks/use-programmatic-card-moves";
import type { UseTaskSessionsResult } from "@/hooks/use-task-sessions";
import type {
	RuntimeTaskSessionSummary,
	RuntimeTaskWorkspaceInfoResponse,
	RuntimeWorktreeDeleteResponse,
} from "@/runtime/types";
import { clearTaskWorktreeRetained, markTaskWorktreeRetained } from "@/stores/retained-worktrees-store";
import {
	applyDragResult,
	clearColumnTasks,
	disableTaskAutoReview,
	findCardSelection,
	getTaskColumnId,
	moveTaskToColumn,
	updateTask,
} from "@/state/board-state";
import { setQueuedTaskStartIds } from "@/stores/queued-task-starts-store";
import {
	clearTaskRestoreFailure,
	resetTaskRestoreFailures,
	setTaskRestoreFailure,
} from "@/stores/task-restore-failure-store";
import { clearTaskWorkspaceInfo, setTaskWorkspaceInfo } from "@/stores/workspace-metadata-store";
import type { SendTerminalInputOptions } from "@/terminal/terminal-input";
import type { BoardCard, BoardColumnId, BoardData } from "@/types";
import { resolveTaskAutoReviewMode } from "@/types";
import {
	getBrowserNotificationPermission,
	hasPromptedForBrowserNotificationPermission,
	requestBrowserNotificationPermission,
} from "@/utils/notification-permission";
import { useLatestRef } from "@/utils/react-use";
import {
	describeTaskStartSkipMessage,
	getTaskSessionState,
	hasLiveTaskSession,
	isLiveTaskSessionState,
	shouldSkipTaskStartRollback,
} from "@/utils/task-start-guards";

// Clearing the Done column fires stopTaskSession + cleanupTaskWorkspace per task.
// The tRPC client batches same-tick calls into one request, so an unbounded
// Promise.all makes the server run every stop/worktree-delete concurrently —
// with a large column that means 100+ simultaneous git operations against the
// shared repo, which can freeze or crash the runtime. Bound the fan-out instead.
const CLEAR_TRASH_CLEANUP_CONCURRENCY = 4;

/**
 * Where "Restore session in new worktree" puts the card. Kept as a constant so
 * the optimistic move, the revert, and the messages that name the destination
 * cannot drift apart.
 */
const RESTORE_TARGET_COLUMN_ID: BoardColumnId = "review";

/**
 * Confirms the worktree the runtime reported really is on disk.
 *
 * `ensureWorktree` can only describe what it believes it created, and the
 * incident this guards against is a restore that reported a path the filesystem
 * did not have: the session then started with a dead cwd, and every command in it
 * failed with a misleading `spawn /bin/bash ENOENT`. The runtime is the only
 * party that can stat the directory, so ask it, and refuse to start on a
 * definite "missing". An unanswerable query (`null`) is not proof either way, so
 * the ensured path is used.
 */
async function verifyRestoredWorkspacePath(input: {
	task: BoardCard;
	ensuredPath: string | null;
	fetchTaskWorkspaceInfo: UseBoardInteractionsInput["fetchTaskWorkspaceInfo"];
}): Promise<{ ok: true; workspacePath: string } | { ok: false; reason: string }> {
	if (!input.ensuredPath) {
		return { ok: false, reason: "the runtime did not report a worktree path." };
	}
	const workspaceInfo = await input.fetchTaskWorkspaceInfo(input.task);
	if (!workspaceInfo) {
		return { ok: true, workspacePath: input.ensuredPath };
	}
	if (!workspaceInfo.exists) {
		return { ok: false, reason: `the task worktree is missing at ${workspaceInfo.path || input.ensuredPath}.` };
	}
	return { ok: true, workspacePath: workspaceInfo.path || input.ensuredPath };
}

interface SelectedBoardCard {
	card: BoardCard;
	column: {
		id: BoardColumnId;
	};
}

interface PendingProgrammaticStartMoveCompletion {
	resolve: (started: boolean) => void;
	timeoutId: number;
	/**
	 * Set once dnd consumed the animation. The kickoff then owns the outcome, so
	 * the watchdog must not start a second copy of the task behind it.
	 */
	consumed: boolean;
}

/**
 * A user-visible start that is still working (waiting for the card height to
 * settle, for a programmatic move to free up, or for the animated drop).
 *
 * The runtime can start the same task by another path while a flow is parked -
 * the linked-task auto-start does exactly that - so every flow can be cancelled
 * by task id and must then stop without moving or starting anything.
 */
interface PendingTaskStartFlow {
	taskId: string;
	cancelled: boolean;
}

interface UseBoardInteractionsInput {
	board: BoardData;
	setBoard: Dispatch<SetStateAction<BoardData>>;
	sessions: Record<string, RuntimeTaskSessionSummary>;
	setSessions: Dispatch<SetStateAction<Record<string, RuntimeTaskSessionSummary>>>;
	selectedCard: SelectedBoardCard | null;
	selectedTaskId: string | null;
	currentProjectId: string | null;
	setSelectedTaskId: Dispatch<SetStateAction<string | null>>;
	setIsClearTrashDialogOpen: Dispatch<SetStateAction<boolean>>;
	setIsGitHistoryOpen: Dispatch<SetStateAction<boolean>>;
	stopTaskSession: (taskId: string) => Promise<void>;
	cleanupTaskWorkspace: (taskId: string) => Promise<RuntimeWorktreeDeleteResponse | null>;
	/** Explicit cleanup of a worktree retained on Done. */
	cleanupRetainedWorktree: (
		taskId: string,
		options?: { confirmDirty?: boolean },
	) => Promise<RuntimeWorktreeDeleteResponse | null>;
	/** Opens the "remove a dirty worktree anyway" confirmation for one task. */
	setPendingDirtyWorktreeCleanupTaskId: Dispatch<SetStateAction<string | null>>;
	ensureTaskWorkspace: UseTaskSessionsResult["ensureTaskWorkspace"];
	startTaskSession: UseTaskSessionsResult["startTaskSession"];
	startTaskSessions: UseTaskSessionsResult["startTaskSessions"];
	cancelQueuedTaskStart: UseTaskSessionsResult["cancelQueuedTaskStart"];
	fetchTaskWorkspaceInfo: (task: BoardCard) => Promise<RuntimeTaskWorkspaceInfoResponse | null>;
	sendTaskSessionInput: (
		taskId: string,
		input: string,
		options?: SendTerminalInputOptions,
	) => Promise<{ ok: boolean; message?: string }>;
	readyForReviewNotificationsEnabled: boolean;
}

export interface UseBoardInteractionsResult {
	handleProgrammaticCardMoveReady: ReturnType<typeof useProgrammaticCardMoves>["handleProgrammaticCardMoveReady"];
	confirmMoveTaskToTrash: (task: BoardCard, currentBoard?: BoardData) => Promise<void>;
	handleCreateDependency: (fromTaskId: string, toTaskId: string) => void;
	handleDeleteDependency: (dependencyId: string) => void;
	handleDragEnd: (result: DropResult, options?: { selectDroppedTask?: boolean }) => void;
	handleStartTask: (taskId: string) => void;
	handleStartAllBacklogTasks: (taskIds?: string[]) => void;
	handleDetailTaskDragEnd: (result: DropResult) => void;
	handleCardSelect: (taskId: string) => void;
	handleMoveToTrash: () => void;
	handleMoveCardToTrash: (taskId: string) => void;
	/** Removes a Done card's retained worktree; a dirty one asks for confirmation. */
	handleCleanupRetainedWorktree: (taskId: string) => void;
	/** Second step for a worktree with uncommitted tracked changes. */
	handleConfirmDirtyRetainedWorktreeCleanup: (taskId: string) => void;
	handleResumeTaskSession: (taskId: string) => void;
	/** Drop a card from the "start when a slot frees" queue. */
	handleCancelQueuedTaskStart: (taskId: string) => void;
	handleCancelAutomaticTaskAction: (taskId: string) => void;
	handleOpenClearTrash: () => void;
	handleConfirmClearTrash: () => void;
	handleAddReviewComments: (taskId: string, text: string) => Promise<void>;
	handleSendReviewComments: (taskId: string, text: string) => Promise<void>;
	moveToTrashLoadingById: Record<string, boolean>;
	trashTaskCount: number;
}

export function useBoardInteractions({
	board,
	setBoard,
	sessions,
	setSessions,
	selectedCard,
	selectedTaskId,
	currentProjectId,
	setSelectedTaskId,
	setIsClearTrashDialogOpen,
	setIsGitHistoryOpen,
	stopTaskSession,
	cleanupTaskWorkspace,
	cleanupRetainedWorktree,
	setPendingDirtyWorktreeCleanupTaskId,
	ensureTaskWorkspace,
	startTaskSession,
	startTaskSessions,
	cancelQueuedTaskStart,
	fetchTaskWorkspaceInfo,
	sendTaskSessionInput,
	readyForReviewNotificationsEnabled,
}: UseBoardInteractionsInput): UseBoardInteractionsResult {
	const previousSessionsRef = useRef<Record<string, RuntimeTaskSessionSummary>>({});
	const notificationPermissionPromptInFlightRef = useRef(false);
	const moveToTrashLoadingByIdRef = useRef<Record<string, true>>({});
	const pendingProgrammaticStartMoveCompletionByTaskIdRef = useRef<
		Record<string, PendingProgrammaticStartMoveCompletion>
	>({});
	const pendingTaskStartFlowByTaskIdRef = useRef<Record<string, PendingTaskStartFlow>>({});
	const startingTaskIdsRef = useRef<Record<string, true>>({});
	/** Task ids with a trash restore in flight (see `resumeTaskSession`). */
	const restoringTaskIdRef = useRef<Record<string, true>>({});
	const [moveToTrashLoadingById, setMoveToTrashLoadingById] = useState<Record<string, boolean>>({});
	// Handlers below are passed down to every board card, so they must keep their
	// identity across board changes or `React.memo` on the card is defeated and
	// all ~50 cards re-render on every state update. They read the latest board
	// (and selection) from refs instead of closing over it.
	const latestBoardRef = useLatestRef(board);
	const latestSessionsRef = useLatestRef(sessions);
	const latestSelectedCardRef = useLatestRef(selectedCard);
	const latestSelectedTaskIdRef = useLatestRef(selectedTaskId);
	const {
		handleProgrammaticCardMoveReady,
		setRequestMoveTaskToTrashHandler,
		tryProgrammaticCardMove,
		consumeProgrammaticCardMove,
		resolvePendingProgrammaticTrashMove,
		markProgrammaticTrashMoveConsumed,
		waitForProgrammaticCardMoveAvailability,
		resetProgrammaticCardMoves,
		requestMoveTaskToTrashWithAnimation,
		programmaticCardMoveCycle,
	} = useProgrammaticCardMoves();

	const resolvePendingProgrammaticStartMove = useCallback((taskId: string, started: boolean) => {
		const pending = pendingProgrammaticStartMoveCompletionByTaskIdRef.current[taskId];
		if (!pending) {
			return;
		}
		window.clearTimeout(pending.timeoutId);
		delete pendingProgrammaticStartMoveCompletionByTaskIdRef.current[taskId];
		pending.resolve(started);
	}, []);

	/**
	 * Marks the animated start drop as landed. From here the kickoff owns the
	 * outcome, so the watchdog must not run the non-animated path behind it (the
	 * two would race into a duplicate `startTaskSession`).
	 */
	const markProgrammaticStartMoveConsumed = useCallback((taskId: string) => {
		const pending = pendingProgrammaticStartMoveCompletionByTaskIdRef.current[taskId];
		if (!pending) {
			return;
		}
		pending.consumed = true;
	}, []);

	const beginTaskStartFlow = useCallback((taskId: string): PendingTaskStartFlow => {
		// A newer click supersedes an older flow for the same card instead of
		// racing it; only one of them may move the card and start the session.
		const previous = pendingTaskStartFlowByTaskIdRef.current[taskId];
		if (previous) {
			previous.cancelled = true;
		}
		const flow: PendingTaskStartFlow = { taskId, cancelled: false };
		pendingTaskStartFlowByTaskIdRef.current[taskId] = flow;
		return flow;
	}, []);

	const finishTaskStartFlow = useCallback((flow: PendingTaskStartFlow) => {
		if (pendingTaskStartFlowByTaskIdRef.current[flow.taskId] === flow) {
			delete pendingTaskStartFlowByTaskIdRef.current[flow.taskId];
		}
	}, []);

	/**
	 * Stops a pending client start because the runtime already started the task
	 * by another path (linked-task auto-start, another viewer, a retry). Without
	 * this a parked flow keeps retrying and can later roll the card back over the
	 * move the runtime made.
	 */
	const supersedeTaskStartFlow = useCallback(
		(taskId: string) => {
			const pending = pendingTaskStartFlowByTaskIdRef.current[taskId];
			if (pending) {
				pending.cancelled = true;
				delete pendingTaskStartFlowByTaskIdRef.current[taskId];
			}
			resolvePendingProgrammaticStartMove(taskId, true);
		},
		[resolvePendingProgrammaticStartMove],
	);

	/**
	 * Reverts the optimistic backlog -> in_progress move after a failed start.
	 *
	 * It refuses to run once a session owns the task: a start flow parked earlier
	 * can outlive the runtime auto-starting the same card, and rolling it back
	 * would strand a running task in backlog (tasks e2877/be604).
	 */
	const revertOptimisticTaskStartMove = useCallback(
		(taskId: string, fromColumnId: BoardColumnId) => {
			setBoard((currentBoard) => {
				if (getTaskColumnId(currentBoard, taskId) !== "in_progress") {
					return currentBoard;
				}
				// Checked inside the updater on purpose: that is when the ref holds the
				// freshest session state, which is what a deferred board update races.
				if (shouldSkipTaskStartRollback(latestSessionsRef.current, taskId)) {
					return currentBoard;
				}
				const reverted = moveTaskToColumn(currentBoard, taskId, fromColumnId);
				return reverted.moved ? reverted.board : currentBoard;
			});
		},
		[latestSessionsRef, setBoard],
	);

	/**
	 * Puts a card in the column its live session belongs to.
	 *
	 * A card can sit in backlog while the runtime already runs it (the linked-task
	 * auto-start used to leave tasks e2877/be604 exactly there), and a start flow
	 * parked earlier can outlive the runtime's own move. Starting such a card again
	 * would restart the agent, so the click's visible outcome is the card agreeing
	 * with the session it already has - through `findSessionColumnMismatch`, the
	 * same mapping the runtime repairs the persisted board with (including the
	 * Done exemption), so the two cannot disagree.
	 */
	const agreeCardWithLiveSession = useCallback(
		(taskId: string, fromColumnId: BoardColumnId) => {
			setBoard((currentBoard) => {
				if (getTaskColumnId(currentBoard, taskId) !== fromColumnId) {
					return currentBoard;
				}
				const targetColumnId = findSessionColumnMismatch({
					columnId: fromColumnId,
					sessionState: getTaskSessionState(latestSessionsRef.current, taskId),
				});
				if (!targetColumnId) {
					return currentBoard;
				}
				const moved = moveTaskToColumn(currentBoard, taskId, targetColumnId, { insertAtTop: true });
				return moved.moved ? moved.board : currentBoard;
			});
		},
		[latestSessionsRef, setBoard],
	);

	/**
	 * Every branch that declines to start a card ends here, so a click always has
	 * a visible outcome. Returns true when the task already has a live session
	 * (the start is satisfied rather than skipped).
	 */
	const resolveStartSkippedOutcome = useCallback(
		(taskId: string): boolean => {
			const sessionsSnapshot = latestSessionsRef.current;
			const columnId = getTaskColumnId(latestBoardRef.current, taskId);
			const message = describeTaskStartSkipMessage(sessionsSnapshot, taskId, columnId);
			if (message) {
				showAppToast({
					intent: "warning",
					icon: "warning-sign",
					message,
					timeout: 6000,
				});
			}
			return hasLiveTaskSession(sessionsSnapshot, taskId);
		},
		[latestBoardRef, latestSessionsRef],
	);

	const getPrimaryBoardTaskElement = useCallback((taskId: string): HTMLElement | null => {
		const boardElement = document.querySelector<HTMLElement>(".kb-board");
		if (!boardElement) {
			return null;
		}
		for (const element of boardElement.querySelectorAll<HTMLElement>("[data-task-id]")) {
			if (element.dataset.taskId === taskId) {
				return element;
			}
		}
		return null;
	}, []);

	const waitForBacklogCardHeightToSettle = useCallback(
		async (taskId: string): Promise<void> => {
			if (!getPrimaryBoardTaskElement(taskId)) {
				return;
			}

			await new Promise<void>((resolve) => {
				let previousHeight = 0;
				let stableFrameCount = 0;
				let framesRemaining = 8;

				const measure = () => {
					const cardElement = getPrimaryBoardTaskElement(taskId);
					const nextHeight = cardElement?.getBoundingClientRect().height ?? 0;
					if (nextHeight > 0 && previousHeight > 0 && Math.abs(nextHeight - previousHeight) < 0.5) {
						stableFrameCount += 1;
					} else {
						stableFrameCount = 0;
					}
					previousHeight = nextHeight;

					if (stableFrameCount >= 1 || framesRemaining <= 0) {
						resolve();
						return;
					}

					framesRemaining -= 1;
					window.requestAnimationFrame(measure);
				};

				window.requestAnimationFrame(measure);
			});
		},
		[getPrimaryBoardTaskElement],
	);

	const setTaskMoveToTrashLoading = useCallback((taskId: string, isLoading: boolean) => {
		if (isLoading) {
			moveToTrashLoadingByIdRef.current[taskId] = true;
			setMoveToTrashLoadingById((current) => {
				if (current[taskId]) {
					return current;
				}
				return {
					...current,
					[taskId]: true,
				};
			});
			return;
		}

		delete moveToTrashLoadingByIdRef.current[taskId];
		setMoveToTrashLoadingById((current) => {
			if (!current[taskId]) {
				return current;
			}
			const next = { ...current };
			delete next[taskId];
			return next;
		});
	}, []);

	const handleAddReviewComments = useCallback(
		async (taskId: string, text: string) => {
			const typed = await sendTaskSessionInput(taskId, text, { appendNewline: false, mode: "paste" });
			if (!typed.ok) {
				showAppToast({
					intent: "danger",
					icon: "warning-sign",
					message: typed.message ?? "Could not add review comments to the task session.",
					timeout: 7000,
				});
			}
		},
		[sendTaskSessionInput],
	);

	const handleSendReviewComments = useCallback(
		async (taskId: string, text: string) => {
			const typed = await sendTaskSessionInput(taskId, text, { appendNewline: false, mode: "paste" });
			if (!typed.ok) {
				showAppToast({
					intent: "danger",
					icon: "warning-sign",
					message: typed.message ?? "Could not send review comments to the task session.",
					timeout: 7000,
				});
				return;
			}
			await new Promise<void>((resolve) => {
				setTimeout(resolve, 200);
			});
			const submitted = await sendTaskSessionInput(taskId, "\r", { appendNewline: false });
			if (!submitted.ok) {
				showAppToast({
					intent: "danger",
					icon: "warning-sign",
					message: submitted.message ?? "Could not submit review comments to the task session.",
					timeout: 7000,
				});
			}
		},
		[sendTaskSessionInput],
	);

	const trashTaskIds = useMemo(() => {
		const trashColumn = board.columns.find((column) => column.id === "trash");
		return trashColumn ? trashColumn.cards.map((card) => card.id) : [];
	}, [board.columns]);
	const trashTaskCount = trashTaskIds.length;

	const maybeRequestNotificationPermissionForTaskStart = useCallback(() => {
		const shouldPromptForNotificationPermission =
			readyForReviewNotificationsEnabled &&
			getBrowserNotificationPermission() === "default" &&
			!hasPromptedForBrowserNotificationPermission() &&
			!notificationPermissionPromptInFlightRef.current;
		if (!shouldPromptForNotificationPermission) {
			return;
		}
		notificationPermissionPromptInFlightRef.current = true;
		void requestBrowserNotificationPermission().finally(() => {
			notificationPermissionPromptInFlightRef.current = false;
		});
	}, [readyForReviewNotificationsEnabled]);

	/**
	 * The one place a card is started: worktree preparation, the session start,
	 * and the optimistic column bookkeeping around both.
	 */
	const startTaskSessionAndMoveCard = useCallback(
		async (
			task: BoardCard,
			taskId: string,
			fromColumnId: BoardColumnId,
			optimisticMove: boolean,
		): Promise<boolean> => {
			const ensured = await ensureTaskWorkspace(task);
			if (!ensured.ok) {
				notifyError(ensured.message ?? "Could not set up task workspace.");
				if (optimisticMove) {
					revertOptimisticTaskStartMove(taskId, fromColumnId);
				}
				return false;
			}
			if (ensured.response?.warning) {
				showAppToast({
					intent: "warning",
					icon: "warning-sign",
					message: ensured.response.warning,
					timeout: 7000,
				});
			}
			if (latestSelectedTaskIdRef.current === taskId) {
				if (ensured.response) {
					setTaskWorkspaceInfo({
						taskId,
						path: ensured.response.path,
						exists: true,
						baseRef: ensured.response.baseRef,
						branch: null,
						isDetached: true,
						headCommit: ensured.response.baseCommit,
					});
				}
				const infoAfterEnsure = await fetchTaskWorkspaceInfo(task);
				if (infoAfterEnsure) {
					setTaskWorkspaceInfo(infoAfterEnsure);
				}
			}
			const started = await startTaskSession(task);
			if (!started.ok) {
				if (started.queued) {
					// Explicit user start that hit the cap: the runtime queued it, so the
					// card goes back to backlog and the badge takes over.
					showAppToast({
						intent: "primary",
						message: "Task queued: it starts as soon as a session slot frees.",
						timeout: 6000,
					});
				} else {
					notifyError(started.message ?? "Could not start task session.");
				}
				if (optimisticMove) {
					revertOptimisticTaskStartMove(taskId, fromColumnId);
				}
				return false;
			}
			if (!optimisticMove) {
				setBoard((currentBoard) => {
					const currentColumnId = getTaskColumnId(currentBoard, taskId);
					if (currentColumnId !== fromColumnId) {
						return currentBoard;
					}
					const moved = moveTaskToColumn(currentBoard, taskId, "in_progress", { insertAtTop: true });
					return moved.moved ? moved.board : currentBoard;
				});
			}
			// The task is running again, so an earlier "restore failed" marker is
			// obsolete however the user got here.
			clearTaskRestoreFailure(taskId);
			return true;
		},
		[
			ensureTaskWorkspace,
			fetchTaskWorkspaceInfo,
			latestSelectedTaskIdRef,
			revertOptimisticTaskStartMove,
			setBoard,
			startTaskSession,
		],
	);

	const kickoffTaskInProgress = useCallback(
		async (
			task: BoardCard,
			taskId: string,
			fromColumnId: BoardColumnId,
			options?: { optimisticMove?: boolean },
		): Promise<boolean> => {
			const optimisticMove = options?.optimisticMove ?? true;
			// A session may already own the task: another start flow is mid-kickoff,
			// or the runtime started it by another path (linked-task auto-start,
			// another viewer). Starting again would restart that agent, so the
			// existing session is the outcome - and the card is moved to agree
			// with it rather than left in the backlog.
			if (hasLiveTaskSession(latestSessionsRef.current, taskId)) {
				agreeCardWithLiveSession(taskId, fromColumnId);
				return true;
			}
			if (startingTaskIdsRef.current[taskId]) {
				return true;
			}
			startingTaskIdsRef.current[taskId] = true;
			try {
				return await startTaskSessionAndMoveCard(task, taskId, fromColumnId, optimisticMove);
			} finally {
				delete startingTaskIdsRef.current[taskId];
			}
		},
		[agreeCardWithLiveSession, latestSessionsRef, startTaskSessionAndMoveCard],
	);

	const startBacklogTaskImmediately = useCallback(
		async (task: BoardCard): Promise<boolean> => {
			const selection = findCardSelection(latestBoardRef.current, task.id);
			if (!selection || selection.column.id !== "backlog") {
				// Something already moved the card out of the backlog. Report it so the
				// click cannot end as a silent no-op.
				return resolveStartSkippedOutcome(task.id);
			}

			setBoard((currentBoard) => {
				const currentSelection = findCardSelection(currentBoard, task.id);
				if (!currentSelection || currentSelection.column.id !== "backlog") {
					return currentBoard;
				}
				const moved = moveTaskToColumn(currentBoard, task.id, "in_progress", { insertAtTop: true });
				return moved.moved ? moved.board : currentBoard;
			});

			return kickoffTaskInProgress(task, task.id, "backlog", {
				optimisticMove: true,
			});
		},
		[kickoffTaskInProgress, latestBoardRef, resolveStartSkippedOutcome, setBoard],
	);

	/**
	 * Waits for the animated drop to land. The watchdog never abandons the start:
	 * if the drop never lands (a lift that never becomes active, or a backgrounded
	 * tab where requestAnimationFrame does not run) the non-animated path runs and
	 * the user is told the animation was skipped.
	 */
	const waitForProgrammaticStartMoveCompletion = useCallback(
		(task: BoardCard): Promise<boolean> => {
			let resolveCompletion: ((started: boolean) => void) | null = null;
			const completionPromise = new Promise<boolean>((resolve) => {
				resolveCompletion = resolve;
			});
			const timeoutId = window.setTimeout(() => {
				const pending = pendingProgrammaticStartMoveCompletionByTaskIdRef.current[task.id];
				if (!pending) {
					return;
				}
				if (pending.consumed) {
					// The drop landed and the kickoff owns the outcome. Release the flow
					// so a slow follow-up cannot keep it parked forever.
					resolvePendingProgrammaticStartMove(task.id, false);
					return;
				}
				consumeProgrammaticCardMove(task.id);
				showAppToast({
					intent: "warning",
					icon: "warning-sign",
					message: "The card animation timed out, so the task was started without it.",
					timeout: 7000,
				});
				void startBacklogTaskImmediately(task).then((started) => {
					resolvePendingProgrammaticStartMove(task.id, started);
				});
			}, PROGRAMMATIC_CARD_MOVE_TIMEOUT_MS);
			pendingProgrammaticStartMoveCompletionByTaskIdRef.current[task.id] = {
				resolve: (started) => {
					resolveCompletion?.(started);
					resolveCompletion = null;
				},
				timeoutId,
				consumed: false,
			};
			return completionPromise;
		},
		[consumeProgrammaticCardMove, resolvePendingProgrammaticStartMove, startBacklogTaskImmediately],
	);

	const startBacklogTaskWithAnimation = useCallback(
		async (task: BoardCard): Promise<boolean> => {
			const flow = beginTaskStartFlow(task.id);
			try {
				if (latestSelectedCardRef.current) {
					// The detail view is open, so there is no card to animate.
					return await startBacklogTaskImmediately(task);
				}

				await waitForBacklogCardHeightToSettle(task.id);
				if (flow.cancelled) {
					return true;
				}
				if (getTaskColumnId(latestBoardRef.current, task.id) !== "backlog") {
					return resolveStartSkippedOutcome(task.id);
				}

				let programmaticMoveAttempt: ProgrammaticCardMoveAttemptResult = "blocked";
				for (let attempt = 0; attempt <= MAX_PROGRAMMATIC_CARD_MOVE_RETRIES; attempt += 1) {
					programmaticMoveAttempt = tryProgrammaticCardMove(task.id, "backlog", "in_progress");
					if (programmaticMoveAttempt !== "blocked" || attempt === MAX_PROGRAMMATIC_CARD_MOVE_RETRIES) {
						break;
					}
					// Blocked: another programmatic move owns the dnd system right now.
					await waitForProgrammaticCardMoveAvailability();
					if (flow.cancelled) {
						return true;
					}
				}

				if (programmaticMoveAttempt === "started") {
					return await waitForProgrammaticStartMoveCompletion(task);
				}
				if (programmaticMoveAttempt === "blocked") {
					// The dnd system stayed busy for the whole budget. Losing the
					// animation must never lose the start, so run the non-animated path
					// instead of recursing forever.
					showAppToast({
						intent: "warning",
						icon: "warning-sign",
						message: "The card animation stayed busy, so the task was started without it.",
						timeout: 7000,
					});
					return await startBacklogTaskImmediately(task);
				}
				if (getTaskColumnId(latestBoardRef.current, task.id) !== "backlog") {
					return resolveStartSkippedOutcome(task.id);
				}
				return await kickoffTaskInProgress(task, task.id, "backlog", {
					optimisticMove: false,
				});
			} finally {
				finishTaskStartFlow(flow);
			}
		},
		[
			beginTaskStartFlow,
			finishTaskStartFlow,
			kickoffTaskInProgress,
			latestBoardRef,
			latestSelectedCardRef,
			resolveStartSkippedOutcome,
			startBacklogTaskImmediately,
			tryProgrammaticCardMove,
			waitForBacklogCardHeightToSettle,
			waitForProgrammaticCardMoveAvailability,
			waitForProgrammaticStartMoveCompletion,
		],
	);

	useEffect(() => {
		// A live session owns the task's column from now on. Any client start still
		// parked for it (an animation waiting for the dnd lock, a slow worktree
		// setup) must stop: it would otherwise retry forever, and its optimistic
		// rollback could undo the move the runtime just made.
		for (const summary of Object.values(sessions)) {
			if (isLiveTaskSessionState(summary.state)) {
				supersedeTaskStartFlow(summary.taskId);
			}
		}
		setBoard((currentBoard) => {
			let nextBoard = currentBoard;
			const previousSessions = previousSessionsRef.current;
			for (const summary of Object.values(sessions)) {
				const previous = previousSessions[summary.taskId];
				if (previous && previous.updatedAt > summary.updatedAt) {
					continue;
				}
				const columnId = getTaskColumnId(nextBoard, summary.taskId);
				// The session the client holds is authoritative for liveness. A stale
				// board can leave a started card in backlog (a later save carrying the
				// pre-start card replaced the server's move), so converge on the column
				// the session implies instead of rendering the stale one. The runtime
				// repairs the persisted board the same way; `@runtime-task-session-column`
				// is the one mapping both sides use.
				const sessionColumnId = resolveSessionColumnId(summary.state);
				if (sessionColumnId && columnId === "backlog") {
					const moved = moveTaskToColumn(nextBoard, summary.taskId, sessionColumnId, { insertAtTop: true });
					if (moved.moved) {
						nextBoard = moved.board;
					}
					continue;
				}
				if (summary.state === "awaiting_review" && columnId === "in_progress") {
					const programmaticMoveAttempt = tryProgrammaticCardMove(summary.taskId, columnId, "review");
					if (programmaticMoveAttempt === "started" || programmaticMoveAttempt === "blocked") {
						continue;
					}
					const moved = moveTaskToColumn(nextBoard, summary.taskId, "review", { insertAtTop: true });
					if (moved.moved) {
						nextBoard = moved.board;
					}
					continue;
				}
				if (summary.state === "running" && columnId === "review") {
					const programmaticMoveAttempt = tryProgrammaticCardMove(summary.taskId, columnId, "in_progress", {
						skipKickoff: true,
					});
					if (programmaticMoveAttempt === "started" || programmaticMoveAttempt === "blocked") {
						continue;
					}
					const moved = moveTaskToColumn(nextBoard, summary.taskId, "in_progress", { insertAtTop: true });
					if (moved.moved) {
						nextBoard = moved.board;
					}
					continue;
				}
				// Interrupted sessions are deliberately NOT moved anywhere. The runtime
				// going away is not completion: moving the card to Done used to run the
				// Done cleanup and delete the worktree, which destroyed work that had
				// never reached the base ref. The card stays in review/in_progress with
				// an interruption badge, and the user resumes it from the card.
			}
			previousSessionsRef.current = { ...sessions };
			return nextBoard;
		});
	}, [programmaticCardMoveCycle, sessions, setBoard, supersedeTaskStartFlow, tryProgrammaticCardMove]);

	const { confirmMoveTaskToTrash, handleCreateDependency, handleDeleteDependency, requestMoveTaskToTrash } =
		useLinkedBacklogTaskActions({
			board,
			setBoard,
			setSelectedTaskId,
			stopTaskSession,
			cleanupTaskWorkspace,
			maybeRequestNotificationPermissionForTaskStart,
		});

	useEffect(() => {
		setRequestMoveTaskToTrashHandler(requestMoveTaskToTrash);
	}, [requestMoveTaskToTrash, setRequestMoveTaskToTrashHandler]);

	/**
	 * Forgets the session summary a restore would otherwise inherit.
	 *
	 * A Done card's session died with the worktree it ran in, but its summary
	 * outlives it: it can still claim `running` with `pid: null`, and its
	 * `workspacePath` points at the directory the restore is replacing. Dropping
	 * it (client state and runtime) is what stops a restore from resuming the
	 * corpse - or from having the board effect treat the freshly restored card as
	 * a live session and bounce it straight back out of Review.
	 *
	 * The state drop is deliberately synchronous - it runs before the first
	 * `await`, so it lands in the same React batch as the card's move to Review -
	 * and only the runtime-side stop is awaited.
	 */
	const forgetStaleTaskSessionSummary = useCallback(
		async (taskId: string): Promise<void> => {
			setSessions((currentSessions) => {
				if (!(taskId in currentSessions)) {
					return currentSessions;
				}
				const nextSessions = { ...currentSessions };
				delete nextSessions[taskId];
				return nextSessions;
			});
			await stopTaskSession(taskId);
		},
		[setSessions, stopTaskSession],
	);

	const resumeTaskSession = useCallback(
		async (task: BoardCard, taskId: string, options?: { restoreFromTrash?: boolean }): Promise<void> => {
			const restoreFromTrash = options?.restoreFromTrash ?? false;
			// Only a restore moves the card optimistically (trash -> review), so it is
			// the only case that needs a revert. An interrupted card is resumed where
			// it already sits, which is the whole point of not trashing it.
			const revertOptimisticRestore = () => {
				if (!restoreFromTrash) {
					return;
				}
				setBoard((currentBoard) => {
					const currentColumnId = getTaskColumnId(currentBoard, taskId);
					if (currentColumnId !== "review") {
						return currentBoard;
					}
					const reverted = moveTaskToColumn(currentBoard, taskId, "trash", {
						insertAtTop: true,
					});
					return reverted.moved ? reverted.board : currentBoard;
				});
			};
			// A restore can be triggered twice: the click falls back to the immediate
			// path while the dnd animation of the first attempt is still running, and
			// its drop handler restores again. Two starts would race two sessions onto
			// one card, so the second one is dropped.
			if (restoreFromTrash) {
				if (restoringTaskIdRef.current[taskId]) {
					return;
				}
				restoringTaskIdRef.current[taskId] = true;
			}

			try {
				// Durable failure report. A toast alone is easy to miss, and a card that
				// silently snaps back to Done is indistinguishable from a dead button.
				const failRestore = (reason: string) => {
					setTaskRestoreFailure({
						taskId,
						reason,
						columnId: "trash",
						targetColumnId: RESTORE_TARGET_COLUMN_ID,
						recordedAt: Date.now(),
					});
					notifyError(`Could not restore the task: ${reason}`);
					revertOptimisticRestore();
				};

				if (restoreFromTrash) {
					await forgetStaleTaskSessionSummary(taskId);
				}

				const ensured = await ensureTaskWorkspace(task);
				if (!ensured.ok) {
					const message = ensured.message ?? "Could not set up task workspace.";
					if (restoreFromTrash) {
						failRestore(message);
						return;
					}
					notifyError(message);
					revertOptimisticRestore();
					return;
				}
				if (ensured.response?.warning) {
					showAppToast({
						intent: "warning",
						icon: "warning-sign",
						message: ensured.response.warning,
						timeout: 7000,
					});
				}

				let restoredWorkspacePath: string | null = null;
				if (restoreFromTrash) {
					const verification = await verifyRestoredWorkspacePath({
						task,
						ensuredPath: ensured.response?.path ?? null,
						fetchTaskWorkspaceInfo,
					});
					if (!verification.ok) {
						failRestore(verification.reason);
						return;
					}
					restoredWorkspacePath = verification.workspacePath;
				}

				const resumed = await startTaskSession(task, {
					resumeFromTrash: true,
					...(restoredWorkspacePath ? { workspacePath: restoredWorkspacePath } : {}),
				});
				if (resumed.ok) {
					clearTaskRestoreFailure(taskId);
					setBoard((currentBoard) => {
						const disabledAutoReview = disableTaskAutoReview(currentBoard, taskId);
						return disabledAutoReview.updated ? disabledAutoReview.board : currentBoard;
					});
					if (restoreFromTrash) {
						// Say where the card went: the incident report was "the card never
						// moved at all", which is impossible to disprove without naming it.
						showAppToast({
							intent: "primary",
							message: `Task restored to ${getBoardColumnTitle(RESTORE_TARGET_COLUMN_ID)}.`,
							timeout: 6000,
						});
					}
					return;
				}

				const reason = resumed.message ?? "Could not resume task session.";
				if (restoreFromTrash) {
					failRestore(reason);
					return;
				}
				notifyError(reason);
				revertOptimisticRestore();
			} finally {
				if (restoreFromTrash) {
					delete restoringTaskIdRef.current[taskId];
				}
			}
		},
		[ensureTaskWorkspace, fetchTaskWorkspaceInfo, forgetStaleTaskSessionSummary, setBoard, startTaskSession],
	);

	const handleDragEnd = useCallback(
		(result: DropResult, options?: { selectDroppedTask?: boolean }) => {
			if (options?.selectDroppedTask && result.type.startsWith("CARD") && result.destination) {
				setSelectedTaskId(result.draggableId);
			}
			const { behavior: programmaticMoveBehavior, programmaticCardMoveInFlight } = consumeProgrammaticCardMove(
				result.draggableId,
			);

			const applied = applyDragResult(latestBoardRef.current, result, { programmaticCardMoveInFlight });

			const moveEvent = applied.moveEvent;
			if (!moveEvent) {
				resolvePendingProgrammaticStartMove(result.draggableId, false);
				setBoard(applied.board);
				return;
			}

			if (moveEvent.toColumnId === "trash") {
				setBoard(applied.board);
				// The drop landed, so the animated-move watchdog must not run the
				// non-animated path behind this trash workflow.
				markProgrammaticTrashMoveConsumed(moveEvent.taskId);
				if (programmaticMoveBehavior?.skipTrashWorkflow) {
					resolvePendingProgrammaticTrashMove(moveEvent.taskId);
					return;
				}
				const requestPromise = requestMoveTaskToTrash(moveEvent.taskId, moveEvent.fromColumnId, {
					optimisticMoveApplied: true,
					skipWorkingChangeWarning: programmaticMoveBehavior?.skipWorkingChangeWarning,
				});
				void requestPromise.finally(() => {
					resolvePendingProgrammaticTrashMove(moveEvent.taskId);
				});
				return;
			}

			if (moveEvent.fromColumnId === "trash" && moveEvent.toColumnId === "review") {
				setBoard(applied.board);
				const movedSelection = findCardSelection(applied.board, moveEvent.taskId);
				if (!movedSelection) {
					return;
				}
				void resumeTaskSession(movedSelection.card, moveEvent.taskId, { restoreFromTrash: true });
				return;
			}

			setBoard(applied.board);

			if (
				moveEvent.toColumnId === "in_progress" &&
				moveEvent.fromColumnId === "backlog" &&
				!programmaticMoveBehavior?.skipKickoff
			) {
				maybeRequestNotificationPermissionForTaskStart();
				// The drop landed: from here the kickoff owns the outcome, so the
				// animated-start watchdog must not fire a second start behind it.
				markProgrammaticStartMoveConsumed(moveEvent.taskId);
				const movedSelection = findCardSelection(applied.board, moveEvent.taskId);
				if (movedSelection) {
					void kickoffTaskInProgress(movedSelection.card, moveEvent.taskId, moveEvent.fromColumnId)
						.then((started) => {
							resolvePendingProgrammaticStartMove(moveEvent.taskId, started);
						})
						.catch(() => {
							resolvePendingProgrammaticStartMove(moveEvent.taskId, false);
						});
					return;
				}
				resolvePendingProgrammaticStartMove(moveEvent.taskId, false);
				return;
			}
			resolvePendingProgrammaticStartMove(moveEvent.taskId, false);
		},
		[
			consumeProgrammaticCardMove,
			kickoffTaskInProgress,
			latestBoardRef,
			markProgrammaticStartMoveConsumed,
			markProgrammaticTrashMoveConsumed,
			maybeRequestNotificationPermissionForTaskStart,
			requestMoveTaskToTrash,
			resumeTaskSession,
			resolvePendingProgrammaticStartMove,
			resolvePendingProgrammaticTrashMove,
			setBoard,
			setSelectedTaskId,
		],
	);

	const handleStartTask = useCallback(
		(taskId: string) => {
			const selection = findCardSelection(latestBoardRef.current, taskId);
			if (!selection || selection.column.id !== "backlog") {
				// The card was moved (or removed) by someone else, or was never in the
				// backlog. Say so instead of ending in a silent no-op.
				resolveStartSkippedOutcome(taskId);
				return;
			}
			maybeRequestNotificationPermissionForTaskStart();
			void startBacklogTaskWithAnimation(selection.card);
		},
		[
			latestBoardRef,
			maybeRequestNotificationPermissionForTaskStart,
			resolveStartSkippedOutcome,
			startBacklogTaskWithAnimation,
		],
	);

	const handleStartAllBacklogTasks = useCallback(
		(taskIds?: string[]) => {
			const requestedTaskIds =
				taskIds ??
				latestBoardRef.current.columns.find((column) => column.id === "backlog")?.cards.map((card) => card.id) ??
				[];
			if (requestedTaskIds.length === 0) {
				return;
			}

			let nextBoard = latestBoardRef.current;
			const pendingStarts: BoardCard[] = [];
			const startedTaskIds = new Set<string>();

			for (const taskId of requestedTaskIds) {
				if (!taskId || startedTaskIds.has(taskId)) {
					continue;
				}
				const selection = findCardSelection(nextBoard, taskId);
				if (!selection || selection.column.id !== "backlog") {
					continue;
				}
				const moved = moveTaskToColumn(nextBoard, taskId, "in_progress", { insertAtTop: true });
				if (!moved.moved) {
					continue;
				}
				nextBoard = moved.board;
				const movedSelection = findCardSelection(nextBoard, taskId);
				if (!movedSelection) {
					continue;
				}
				pendingStarts.push(movedSelection.card);
				startedTaskIds.add(taskId);
			}

			if (pendingStarts.length === 0) {
				return;
			}

			setBoard(nextBoard);
			maybeRequestNotificationPermissionForTaskStart();

			// One server request owns the batch: it starts what the global session cap
			// allows and queues the rest, so the client never guesses a budget and the
			// deferred cards are retried when slots free instead of being stranded.
			const requestedCardIds = pendingStarts.map((task) => task.id);
			void startTaskSessions(requestedCardIds).then((result) => {
				const startedTaskIds = new Set(result.started.map((started) => started.taskId));
				// Anything the runtime did not start (queued or failed) goes back to
				// backlog: the card must agree with the session state.
				const notStartedTaskIds = requestedCardIds.filter((taskId) => !startedTaskIds.has(taskId));
				if (notStartedTaskIds.length > 0) {
					setBoard((currentBoard) => {
						let revertedBoard = currentBoard;
						for (const taskId of notStartedTaskIds) {
							if (getTaskColumnId(revertedBoard, taskId) !== "in_progress") {
								continue;
							}
							if (shouldSkipTaskStartRollback(latestSessionsRef.current, taskId)) {
								continue;
							}
							const reverted = moveTaskToColumn(revertedBoard, taskId, "backlog");
							if (reverted.moved) {
								revertedBoard = reverted.board;
							}
						}
						return revertedBoard;
					});
				}
				for (const started of result.started) {
					if (started.warning) {
						showAppToast({ intent: "warning", icon: "warning-sign", message: started.warning, timeout: 7000 });
					}
				}
				for (const failure of result.failed) {
					notifyError(failure.error);
				}
				const message = formatStartAllQueueMessage({
					startedCount: result.started.length,
					queuedCount: result.queued.length,
					limit: result.capacity?.limit ?? 0,
				});
				if (message) {
					showAppToast({ intent: "primary", message, timeout: 8000 });
				}
			});
		},
		[latestBoardRef, latestSessionsRef, maybeRequestNotificationPermissionForTaskStart, setBoard, startTaskSessions],
	);

	const handleCancelQueuedTaskStart = useCallback(
		(taskId: string) => {
			void cancelQueuedTaskStart(taskId).then((remaining) => {
				// Apply the server's answer immediately; the runtime also broadcasts the
				// new queue, so another viewer sees it without this hint.
				setQueuedTaskStartIds(remaining);
			});
		},
		[cancelQueuedTaskStart],
	);

	const handleDetailTaskDragEnd = useCallback(
		(result: DropResult) => {
			handleDragEnd(result);
		},
		[handleDragEnd],
	);

	const handleCardSelect = useCallback(
		(taskId: string) => {
			const selection = findCardSelection(latestBoardRef.current, taskId);
			if (!selection) {
				return;
			}
			setSelectedTaskId(taskId);
			setIsGitHistoryOpen(false);
		},
		[latestBoardRef, setIsGitHistoryOpen, setSelectedTaskId],
	);

	const handleMoveToTrash = useCallback(() => {
		if (!selectedCard) {
			return;
		}
		if (moveToTrashLoadingByIdRef.current[selectedCard.card.id]) {
			return;
		}
		setTaskMoveToTrashLoading(selectedCard.card.id, true);
		void requestMoveTaskToTrashWithAnimation(selectedCard.card.id, selectedCard.column.id).finally(() => {
			setTaskMoveToTrashLoading(selectedCard.card.id, false);
		});
	}, [requestMoveTaskToTrashWithAnimation, selectedCard, setTaskMoveToTrashLoading]);

	const handleMoveCardToTrash = useCallback(
		(taskId: string) => {
			if (moveToTrashLoadingByIdRef.current[taskId]) {
				return;
			}
			const columnId = getTaskColumnId(latestBoardRef.current, taskId);
			if (!columnId || columnId === "trash") {
				return;
			}
			setTaskMoveToTrashLoading(taskId, true);
			void requestMoveTaskToTrashWithAnimation(taskId, columnId).finally(() => {
				setTaskMoveToTrashLoading(taskId, false);
			});
		},
		[latestBoardRef, requestMoveTaskToTrashWithAnimation, setTaskMoveToTrashLoading],
	);

	const handleResumeTaskSession = useCallback(
		(taskId: string) => {
			const selection = findCardSelection(latestBoardRef.current, taskId);
			if (!selection) {
				return;
			}

			if (selection.column.id !== "trash") {
				// Interrupted cards stay in review/in_progress, so the session is
				// resumed in place: no column move, and the retained worktree is
				// reused instead of being replaced.
				void resumeTaskSession(selection.card, taskId);
				return;
			}

			const programmaticMoveAttempt = tryProgrammaticCardMove(taskId, "trash", RESTORE_TARGET_COLUMN_ID);
			if (programmaticMoveAttempt === "started") {
				// Only dnd can finish this one: its drop handler moves the card and
				// resumes the session, so returning here is not a silent no-op.
				return;
			}

			// "blocked" (another programmatic card move was still animating) and
			// "unavailable" (no dnd surface) both take the immediate path. Treating
			// "blocked" as a no-op is what made the click look dead: the card stayed
			// in Done with no session and no message.
			const moved = moveTaskToColumn(latestBoardRef.current, taskId, RESTORE_TARGET_COLUMN_ID, {
				insertAtTop: true,
			});
			if (!moved.moved) {
				notifyError(
					`Could not restore the task: it is no longer in ${getBoardColumnTitle("trash")}. Open it from the board and try again.`,
				);
				return;
			}
			setBoard(moved.board);
			const movedSelection = findCardSelection(moved.board, taskId);
			if (!movedSelection) {
				return;
			}
			void resumeTaskSession(movedSelection.card, taskId, { restoreFromTrash: true });
		},
		[latestBoardRef, resumeTaskSession, setBoard, tryProgrammaticCardMove],
	);

	const applyRetainedWorktreeCleanupResult = useCallback(
		(taskId: string, result: RuntimeWorktreeDeleteResponse | null) => {
			if (!result) {
				notifyError("Could not clean up the task worktree.");
				return;
			}
			if (result.dirty) {
				// The server refused because tracked files are modified; the App
				// opens the explicit "remove anyway" confirmation.
				setPendingDirtyWorktreeCleanupTaskId(taskId);
				return;
			}
			if (!result.ok) {
				notifyError(result.error ?? "Could not clean up the task worktree.");
				return;
			}
			if (result.retained) {
				markTaskWorktreeRetained(taskId);
				return;
			}
			clearTaskWorktreeRetained(taskId);
			showAppToast({ intent: "success", message: "Task worktree cleaned up." });
		},
		[setPendingDirtyWorktreeCleanupTaskId],
	);

	const handleCleanupRetainedWorktree = useCallback(
		(taskId: string) => {
			void (async () => {
				const result = await cleanupRetainedWorktree(taskId);
				applyRetainedWorktreeCleanupResult(taskId, result);
			})();
		},
		[applyRetainedWorktreeCleanupResult, cleanupRetainedWorktree],
	);

	const handleConfirmDirtyRetainedWorktreeCleanup = useCallback(
		(taskId: string) => {
			void (async () => {
				const result = await cleanupRetainedWorktree(taskId, { confirmDirty: true });
				applyRetainedWorktreeCleanupResult(taskId, result);
			})();
		},
		[applyRetainedWorktreeCleanupResult, cleanupRetainedWorktree],
	);

	const handleCancelAutomaticTaskAction = useCallback(
		(taskId: string) => {
			setBoard((currentBoard) => {
				const selection = findCardSelection(currentBoard, taskId);
				if (!selection || selection.card.autoReviewEnabled !== true) {
					return currentBoard;
				}
				const updated = updateTask(currentBoard, taskId, {
					prompt: selection.card.prompt,
					startInPlanMode: selection.card.startInPlanMode,
					autoReviewEnabled: false,
					autoReviewMode: resolveTaskAutoReviewMode(selection.card.autoReviewMode),
					images: selection.card.images,
					agentId: selection.card.agentId,
					clineSettings: selection.card.clineSettings,
					baseRef: selection.card.baseRef,
				});
				return updated.updated ? updated.board : currentBoard;
			});
		},
		[setBoard],
	);

	const handleOpenClearTrash = useCallback(() => {
		if (trashTaskCount === 0) {
			return;
		}
		setIsClearTrashDialogOpen(true);
	}, [setIsClearTrashDialogOpen, trashTaskCount]);

	const handleConfirmClearTrash = useCallback(() => {
		const taskIds = [...trashTaskIds];
		setIsClearTrashDialogOpen(false);
		if (taskIds.length === 0) {
			return;
		}

		setBoard((currentBoard) => clearColumnTasks(currentBoard, "trash").board);
		setSessions((currentSessions) => {
			const nextSessions = { ...currentSessions };
			for (const taskId of taskIds) {
				delete nextSessions[taskId];
			}
			return nextSessions;
		});
		// The card is gone, so its restore-failure marker must not linger.
		for (const taskId of taskIds) {
			clearTaskRestoreFailure(taskId);
		}
		if (selectedTaskId && taskIds.includes(selectedTaskId)) {
			setSelectedTaskId(null);
			clearTaskWorkspaceInfo(selectedTaskId);
		}

		const limitCleanup = pLimit(CLEAR_TRASH_CLEANUP_CONCURRENCY);
		void (async () => {
			await Promise.all(
				taskIds.map((taskId) =>
					limitCleanup(async () => {
						await stopTaskSession(taskId);
						// Clearing Done is an explicit permanent delete, so it bypasses the
						// keep policy and its confirmation is this dialog.
						await cleanupRetainedWorktree(taskId, { confirmDirty: true });
						clearTaskWorktreeRetained(taskId);
					}),
				),
			);
		})();
	}, [
		cleanupRetainedWorktree,
		selectedTaskId,
		setBoard,
		setIsClearTrashDialogOpen,
		setSelectedTaskId,
		setSessions,
		stopTaskSession,
		trashTaskIds,
	]);

	const resetBoardInteractionsState = useCallback(() => {
		previousSessionsRef.current = {};
		moveToTrashLoadingByIdRef.current = {};
		restoringTaskIdRef.current = {};
		setMoveToTrashLoadingById({});
		pendingTaskStartFlowByTaskIdRef.current = {};
		startingTaskIdsRef.current = {};
		for (const taskId of Object.keys(pendingProgrammaticStartMoveCompletionByTaskIdRef.current)) {
			resolvePendingProgrammaticStartMove(taskId, false);
		}
		resetProgrammaticCardMoves();
		// Restore failures are per task id, and the ids belong to one project.
		resetTaskRestoreFailures();
		setIsClearTrashDialogOpen(false);
	}, [resetProgrammaticCardMoves, resolvePendingProgrammaticStartMove, setIsClearTrashDialogOpen]);

	useEffect(() => {
		resetBoardInteractionsState();
	}, [currentProjectId, resetBoardInteractionsState]);

	return {
		handleProgrammaticCardMoveReady,
		confirmMoveTaskToTrash,
		handleCreateDependency,
		handleDeleteDependency,
		handleDragEnd,
		handleStartTask,
		handleStartAllBacklogTasks,
		handleDetailTaskDragEnd,
		handleCardSelect,
		handleMoveToTrash,
		handleMoveCardToTrash,
		handleCleanupRetainedWorktree,
		handleConfirmDirtyRetainedWorktreeCleanup,
		handleResumeTaskSession,
		handleCancelQueuedTaskStart,
		handleCancelAutomaticTaskAction,
		handleOpenClearTrash,
		handleConfirmClearTrash,
		handleAddReviewComments,
		handleSendReviewComments,
		moveToTrashLoadingById,
		trashTaskCount,
	};
}
