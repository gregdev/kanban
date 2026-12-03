import { useCallback, useEffect, useRef, useState } from "react";

import { showAppToast } from "@/components/app-toaster";
import type { RequestProgrammaticCardMove } from "@/components/kanban-board";
import type { ProgrammaticCardMoveInFlight } from "@/state/drag-rules";
import type { BoardColumnId } from "@/types";

/**
 * How many times a programmatic move that lost the dnd lock to another one is
 * retried before the caller gives up on the animation. Each retry waits up to
 * the availability watchdog below, so the whole budget stays in the seconds
 * range. Without a bound a permanently blocked dnd system makes the request
 * retry forever, which is how a Start click could produce no visible change at
 * all.
 */
export const MAX_PROGRAMMATIC_CARD_MOVE_RETRIES = 2;

/**
 * Watchdog for "the animated drop never landed".
 *
 * A lift that never becomes active (or a backgrounded tab, where
 * requestAnimationFrame and the drag timers do not run) leaves the programmatic
 * move in flight without ever firing a drag end.
 */
export const PROGRAMMATIC_CARD_MOVE_TIMEOUT_MS = 5000;

interface RequestMoveTaskToTrashOptions {
	optimisticMoveApplied?: boolean;
	skipWorkingChangeWarning?: boolean;
}

type RequestMoveTaskToTrash = (
	taskId: string,
	fromColumnId: BoardColumnId,
	options?: RequestMoveTaskToTrashOptions,
) => Promise<void>;

export interface ProgrammaticCardMoveBehavior {
	skipKickoff?: boolean;
	skipTrashWorkflow?: boolean;
	skipWorkingChangeWarning?: boolean;
	insertAtTop?: boolean;
}

interface PendingProgrammaticTrashMoveCompletion {
	resolve: () => void;
	timeoutId: number;
	/**
	 * Set once dnd consumed the animation, so the watchdog must not fall back to
	 * a non-animated move behind the drag end that is already running.
	 */
	consumed: boolean;
}

interface ConsumedProgrammaticCardMove {
	behavior?: ProgrammaticCardMoveBehavior;
	programmaticCardMoveInFlight?: ProgrammaticCardMoveInFlight;
}

interface PendingProgrammaticCardMoveAvailability {
	resolve: () => void;
	timeoutId: number;
}

export type ProgrammaticCardMoveAttemptResult = "started" | "blocked" | "unavailable";

export function useProgrammaticCardMoves(): {
	handleProgrammaticCardMoveReady: (requestMove: RequestProgrammaticCardMove | null) => void;
	setRequestMoveTaskToTrashHandler: (handler: RequestMoveTaskToTrash) => void;
	tryProgrammaticCardMove: (
		taskId: string,
		fromColumnId: BoardColumnId,
		targetColumnId: BoardColumnId,
		behavior?: ProgrammaticCardMoveBehavior,
	) => ProgrammaticCardMoveAttemptResult;
	consumeProgrammaticCardMove: (taskId: string) => ConsumedProgrammaticCardMove;
	resolvePendingProgrammaticTrashMove: (taskId: string) => void;
	/**
	 * Marks a pending animated trash move as landed, so its watchdog stops
	 * waiting for a drop that already happened.
	 */
	markProgrammaticTrashMoveConsumed: (taskId: string) => void;
	waitForProgrammaticCardMoveAvailability: () => Promise<void>;
	resetProgrammaticCardMoves: () => void;
	requestMoveTaskToTrashWithAnimation: RequestMoveTaskToTrash;
	programmaticCardMoveCycle: number;
} {
	const requestProgrammaticCardMoveRef = useRef<RequestProgrammaticCardMove | null>(null);
	const programmaticCardMoveInFlightRef = useRef<ProgrammaticCardMoveInFlight | null>(null);
	const programmaticCardMoveBehaviorByTaskIdRef = useRef<Record<string, ProgrammaticCardMoveBehavior>>({});
	const pendingProgrammaticTrashMoveCompletionByTaskIdRef = useRef<
		Record<string, PendingProgrammaticTrashMoveCompletion>
	>({});
	const requestMoveTaskToTrashRef = useRef<RequestMoveTaskToTrash | null>(null);
	const pendingProgrammaticCardMoveAvailabilityRef = useRef<PendingProgrammaticCardMoveAvailability[]>([]);
	const [programmaticCardMoveCycle, setProgrammaticCardMoveCycle] = useState(0);

	const handleProgrammaticCardMoveReady = useCallback((requestMove: RequestProgrammaticCardMove | null) => {
		requestProgrammaticCardMoveRef.current = requestMove;
	}, []);

	const setRequestMoveTaskToTrashHandler = useCallback((handler: RequestMoveTaskToTrash) => {
		requestMoveTaskToTrashRef.current = handler;
	}, []);

	const clearProgrammaticCardMoveInFlight = useCallback((taskId?: string) => {
		if (taskId && programmaticCardMoveInFlightRef.current?.taskId !== taskId) {
			return;
		}
		if (!programmaticCardMoveInFlightRef.current) {
			return;
		}
		programmaticCardMoveInFlightRef.current = null;
		setProgrammaticCardMoveCycle((current) => current + 1);
		const pendingAvailability = pendingProgrammaticCardMoveAvailabilityRef.current.splice(0);
		for (const pending of pendingAvailability) {
			window.clearTimeout(pending.timeoutId);
			pending.resolve();
		}
	}, []);

	const tryProgrammaticCardMove = useCallback(
		(
			taskId: string,
			fromColumnId: BoardColumnId,
			targetColumnId: BoardColumnId,
			behavior?: ProgrammaticCardMoveBehavior,
		): ProgrammaticCardMoveAttemptResult => {
			const requestMove = requestProgrammaticCardMoveRef.current;
			if (!requestMove) {
				return "unavailable";
			}
			if (programmaticCardMoveInFlightRef.current) {
				return "blocked";
			}
			const programmaticCardMoveInFlight: ProgrammaticCardMoveInFlight = {
				taskId,
				fromColumnId,
				toColumnId: targetColumnId,
				insertAtTop: behavior?.insertAtTop ?? true,
			};
			if (behavior) {
				programmaticCardMoveBehaviorByTaskIdRef.current[taskId] = behavior;
			} else {
				delete programmaticCardMoveBehaviorByTaskIdRef.current[taskId];
			}
			programmaticCardMoveInFlightRef.current = programmaticCardMoveInFlight;
			const started = requestMove(programmaticCardMoveInFlight);
			if (!started) {
				clearProgrammaticCardMoveInFlight(taskId);
				delete programmaticCardMoveBehaviorByTaskIdRef.current[taskId];
				return "unavailable";
			}
			return "started";
		},
		[clearProgrammaticCardMoveInFlight],
	);

	const consumeProgrammaticCardMove = useCallback(
		(taskId: string): ConsumedProgrammaticCardMove => {
			const behavior = programmaticCardMoveBehaviorByTaskIdRef.current[taskId];
			delete programmaticCardMoveBehaviorByTaskIdRef.current[taskId];
			const programmaticCardMoveInFlight =
				programmaticCardMoveInFlightRef.current?.taskId === taskId
					? programmaticCardMoveInFlightRef.current
					: undefined;
			clearProgrammaticCardMoveInFlight(taskId);
			return {
				behavior,
				programmaticCardMoveInFlight,
			};
		},
		[clearProgrammaticCardMoveInFlight],
	);

	const resolvePendingProgrammaticTrashMove = useCallback((taskId: string) => {
		const pending = pendingProgrammaticTrashMoveCompletionByTaskIdRef.current[taskId];
		if (!pending) {
			return;
		}
		window.clearTimeout(pending.timeoutId);
		delete pendingProgrammaticTrashMoveCompletionByTaskIdRef.current[taskId];
		pending.resolve();
	}, []);

	/**
	 * Marks the pending animated trash move for a task as landed. A drag end that
	 * takes over the move owns the outcome, so the timeout below must not also
	 * run the non-animated path.
	 */
	const markProgrammaticTrashMoveConsumed = useCallback((taskId: string) => {
		const pending = pendingProgrammaticTrashMoveCompletionByTaskIdRef.current[taskId];
		if (!pending) {
			return;
		}
		pending.consumed = true;
		window.clearTimeout(pending.timeoutId);
	}, []);

	/**
	 * Waits for the animated drop to land and its follow-up work to finish. The
	 * watchdog never simply drops the request: if the drop never lands, the
	 * caller's non-animated fallback runs instead, so the move the user asked for
	 * still happens.
	 */
	const waitForProgrammaticTrashMoveCompletion = useCallback(
		(taskId: string, fallback: () => Promise<void>): Promise<void> => {
			resolvePendingProgrammaticTrashMove(taskId);

			let resolveCompletion: (() => void) | null = null;
			const completionPromise = new Promise<void>((resolve) => {
				resolveCompletion = resolve;
			});
			const timeoutId = window.setTimeout(() => {
				const pending = pendingProgrammaticTrashMoveCompletionByTaskIdRef.current[taskId];
				if (!pending || pending.consumed) {
					return;
				}
				resolvePendingProgrammaticTrashMove(taskId);
				void fallback();
			}, PROGRAMMATIC_CARD_MOVE_TIMEOUT_MS);
			pendingProgrammaticTrashMoveCompletionByTaskIdRef.current[taskId] = {
				resolve: () => {
					resolveCompletion?.();
					resolveCompletion = null;
				},
				timeoutId,
				consumed: false,
			};

			return completionPromise;
		},
		[resolvePendingProgrammaticTrashMove],
	);

	const waitForProgrammaticCardMoveAvailability = useCallback(async (): Promise<void> => {
		if (!programmaticCardMoveInFlightRef.current) {
			return;
		}
		await new Promise<void>((resolve) => {
			const timeoutId = window.setTimeout(() => {
				pendingProgrammaticCardMoveAvailabilityRef.current =
					pendingProgrammaticCardMoveAvailabilityRef.current.filter((pending) => pending.timeoutId !== timeoutId);
				resolve();
			}, 5000);
			pendingProgrammaticCardMoveAvailabilityRef.current.push({
				resolve,
				timeoutId,
			});
		});
	}, []);

	const resetProgrammaticCardMoves = useCallback(() => {
		clearProgrammaticCardMoveInFlight();
		programmaticCardMoveBehaviorByTaskIdRef.current = {};
		for (const taskId of Object.keys(pendingProgrammaticTrashMoveCompletionByTaskIdRef.current)) {
			resolvePendingProgrammaticTrashMove(taskId);
		}
		const pendingAvailability = pendingProgrammaticCardMoveAvailabilityRef.current.splice(0);
		for (const pending of pendingAvailability) {
			window.clearTimeout(pending.timeoutId);
			pending.resolve();
		}
	}, [clearProgrammaticCardMoveInFlight, resolvePendingProgrammaticTrashMove]);

	useEffect(() => {
		return () => {
			resetProgrammaticCardMoves();
		};
	}, [resetProgrammaticCardMoves]);

	const requestMoveTaskToTrashWithAnimation = useCallback<RequestMoveTaskToTrash>(
		async (taskId, fromColumnId, options) => {
			const requestMoveTaskToTrash = requestMoveTaskToTrashRef.current;
			if (!requestMoveTaskToTrash) {
				// Nothing is wired up yet, so the move would otherwise be dropped
				// without a trace.
				showAppToast({
					intent: "danger",
					icon: "warning-sign",
					message: "Could not move the task because the board is still loading. Try again.",
					timeout: 7000,
				});
				return;
			}
			if (fromColumnId !== "review") {
				await requestMoveTaskToTrash(taskId, fromColumnId, options);
				return;
			}

			let programmaticMoveAttempt: ProgrammaticCardMoveAttemptResult = "blocked";
			for (let attempt = 0; attempt <= MAX_PROGRAMMATIC_CARD_MOVE_RETRIES; attempt += 1) {
				programmaticMoveAttempt = tryProgrammaticCardMove(taskId, fromColumnId, "trash", {
					skipWorkingChangeWarning: options?.skipWorkingChangeWarning,
				});
				if (programmaticMoveAttempt !== "blocked" || attempt === MAX_PROGRAMMATIC_CARD_MOVE_RETRIES) {
					break;
				}
				await waitForProgrammaticCardMoveAvailability();
			}

			if (programmaticMoveAttempt === "started") {
				await waitForProgrammaticTrashMoveCompletion(taskId, () =>
					requestMoveTaskToTrash(taskId, fromColumnId, options),
				);
				return;
			}

			// "unavailable" (no dnd wiring) or "blocked" for the whole retry budget:
			// losing the animation must never lose the move, so run it directly.
			await requestMoveTaskToTrash(taskId, fromColumnId, options);
		},
		[tryProgrammaticCardMove, waitForProgrammaticCardMoveAvailability, waitForProgrammaticTrashMoveCompletion],
	);

	return {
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
	};
}
