import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	MAX_PROGRAMMATIC_CARD_MOVE_RETRIES,
	PROGRAMMATIC_CARD_MOVE_TIMEOUT_MS,
	useProgrammaticCardMoves,
} from "@/hooks/use-programmatic-card-moves";

type ProgrammaticCardMovesApi = ReturnType<typeof useProgrammaticCardMoves>;

function MovesHarness({ onApi }: { onApi: (api: ProgrammaticCardMovesApi) => void }): null {
	const api = useProgrammaticCardMoves();
	useEffect(() => {
		onApi(api);
	}, [api, onApi]);
	return null;
}

describe("useProgrammaticCardMoves", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;
	let api: ProgrammaticCardMovesApi | null;

	beforeEach(() => {
		vi.useFakeTimers();
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		api = null;
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		vi.restoreAllMocks();
		vi.useRealTimers();
		container.remove();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	const renderHarness = async (): Promise<ProgrammaticCardMovesApi> => {
		await act(async () => {
			root.render(
				<MovesHarness
					onApi={(nextApi) => {
						api = nextApi;
					}}
				/>,
			);
		});
		if (!api) {
			throw new Error("Expected the hook api.");
		}
		return api;
	};

	it("runs the move without the animation when the dnd system stays blocked", async () => {
		const moves = await renderHarness();
		const requestMoveTaskToTrash = vi.fn(async () => {});
		moves.setRequestMoveTaskToTrashHandler(requestMoveTaskToTrash);
		moves.handleProgrammaticCardMoveReady(() => true);

		await act(async () => {
			// Park another programmatic move in flight so every retry is blocked.
			expect(moves.tryProgrammaticCardMove("blocker", "in_progress", "review")).toBe("started");
			void moves.requestMoveTaskToTrashWithAnimation("task-1", "review");
			await vi.advanceTimersByTimeAsync(
				PROGRAMMATIC_CARD_MOVE_TIMEOUT_MS * (MAX_PROGRAMMATIC_CARD_MOVE_RETRIES + 1),
			);
		});

		expect(requestMoveTaskToTrash).toHaveBeenCalledTimes(1);
		expect(requestMoveTaskToTrash).toHaveBeenCalledWith("task-1", "review", undefined);
	});

	it("runs the move without the animation when the drop never lands", async () => {
		const moves = await renderHarness();
		const requestMoveTaskToTrash = vi.fn(async () => {});
		moves.setRequestMoveTaskToTrashHandler(requestMoveTaskToTrash);
		moves.handleProgrammaticCardMoveReady(() => true);

		let settled = false;
		await act(async () => {
			void moves.requestMoveTaskToTrashWithAnimation("task-1", "review").then(() => {
				settled = true;
			});
		});
		expect(requestMoveTaskToTrash).not.toHaveBeenCalled();

		await act(async () => {
			await vi.advanceTimersByTimeAsync(PROGRAMMATIC_CARD_MOVE_TIMEOUT_MS);
		});

		expect(requestMoveTaskToTrash).toHaveBeenCalledTimes(1);
		expect(requestMoveTaskToTrash).toHaveBeenCalledWith("task-1", "review", undefined);
		expect(settled).toBe(true);
	});

	it("leaves the workflow to the drag end once the drop landed", async () => {
		const moves = await renderHarness();
		const requestMoveTaskToTrash = vi.fn(async () => {});
		moves.setRequestMoveTaskToTrashHandler(requestMoveTaskToTrash);
		moves.handleProgrammaticCardMoveReady(() => true);

		let settled = false;
		await act(async () => {
			void moves.requestMoveTaskToTrashWithAnimation("task-1", "review").then(() => {
				settled = true;
			});
			// The animated drop landed, so the drag end takes over the workflow.
			moves.markProgrammaticTrashMoveConsumed("task-1");
		});

		await act(async () => {
			await vi.advanceTimersByTimeAsync(PROGRAMMATIC_CARD_MOVE_TIMEOUT_MS);
		});

		// The drag end owns the trash workflow; the watchdog must not run it twice.
		expect(requestMoveTaskToTrash).not.toHaveBeenCalled();
		expect(settled).toBe(false);

		await act(async () => {
			moves.resolvePendingProgrammaticTrashMove("task-1");
			await vi.advanceTimersByTimeAsync(0);
		});
		expect(settled).toBe(true);
	});
});
