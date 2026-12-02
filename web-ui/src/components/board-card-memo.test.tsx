import type { ReactNode } from "react";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BoardColumn } from "@/components/board-column";
import { TooltipProvider } from "@/components/ui/tooltip";
import { updateTaskTitle } from "@/state/board-state";
import type { BoardCard as BoardCardModel, BoardData } from "@/types";

/**
 * `BoardCard` is memoized, and the only way to observe whether React actually
 * skipped the render is to count from inside the card. Every card renders
 * exactly one `Draggable`, so counting `Draggable` renders counts card renders.
 */
const renderCounter = vi.hoisted(() => ({ draggableIds: [] as string[] }));

vi.mock("@hello-pangea/dnd", () => ({
	Droppable: ({ children }: { children: (provided: object) => ReactNode }) => (
		<>{children({ innerRef: () => {}, droppableProps: {}, placeholder: null })}</>
	),
	Draggable: ({
		draggableId,
		children,
	}: {
		draggableId: string;
		children: (provided: object, snapshot: { isDragging: boolean }) => ReactNode;
	}) => {
		renderCounter.draggableIds.push(draggableId);
		return <>{children({ innerRef: () => {}, draggableProps: {}, dragHandleProps: {} }, { isDragging: false })}</>;
	},
}));

// The menu surfaces are Radix portals that mount for every card and have their
// own tests; mounting 48 of them only makes this file slow.
vi.mock("@/components/ui/context-menu", () => ({
	ContextMenuArea: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

vi.mock("@/components/board-card-overflow-menu", () => ({
	BoardCardOverflowMenu: () => null,
}));

const CARD_COUNT = 48;
const RENAMED_TASK_ID = "task-24";
const NOOP = () => {};

function createCard(index: number): BoardCardModel {
	return {
		id: `task-${index + 1}`,
		title: `Task ${index + 1}`,
		prompt: `Task ${index + 1}`,
		startInPlanMode: false,
		autoReviewEnabled: false,
		autoReviewMode: "commit",
		baseRef: "main",
		createdAt: index,
		updatedAt: index,
	};
}

function createBoard(): BoardData {
	return {
		columns: [
			{
				id: "backlog",
				title: "Backlog",
				cards: Array.from({ length: CARD_COUNT }, (_, index) => createCard(index)),
			},
			{ id: "in_progress", title: "In Progress", cards: [] },
			{ id: "review", title: "Review", cards: [] },
			{ id: "trash", title: "Done", cards: [] },
		],
		dependencies: [],
	};
}

/**
 * Re-renders the whole board the way the app does - a new `BoardData` with one
 * card changed - while every handler stays a stable module-level function, as
 * `kanban-board.tsx` now guarantees for the real handlers.
 */
function Harness({ initialBoard }: { initialBoard: BoardData }): React.ReactElement {
	const [board, setBoard] = useState(initialBoard);
	return (
		<>
			<button
				type="button"
				aria-label="Rename a card"
				data-testid="rename-card"
				onClick={() => {
					setBoard((current) => updateTaskTitle(current, RENAMED_TASK_ID, "Renamed task").board);
				}}
			/>
			<BoardColumn
				column={board.columns[0] as BoardData["columns"][number]}
				taskSessions={{}}
				onCardClick={NOOP}
				onEditTask={NOOP}
				onSaveTitle={NOOP}
			/>
		</>
	);
}

describe("BoardCard memoization", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		renderCounter.draggableIds = [];
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	it("skips cards that an unrelated card change did not touch", async () => {
		await act(async () => {
			// Each card renders a Radix title tooltip, which needs the app-level
			// `TooltipProvider` that `main.tsx` supplies in the real app.
			root.render(
				<TooltipProvider>
					<Harness initialBoard={createBoard()} />
				</TooltipProvider>,
			);
		});
		expect(renderCounter.draggableIds).toHaveLength(CARD_COUNT);
		renderCounter.draggableIds = [];

		await act(async () => {
			container.querySelector<HTMLButtonElement>('[data-testid="rename-card"]')?.click();
		});

		// Only the renamed card renders. It renders more than once because its own
		// title/description state settles afterwards; what matters is that no other
		// card re-rendered at all.
		expect([...new Set(renderCounter.draggableIds)]).toEqual([RENAMED_TASK_ID]);
		expect(renderCounter.draggableIds.length).toBeLessThan(5);
		expect(container.textContent).toContain("Renamed task");
	});
});
