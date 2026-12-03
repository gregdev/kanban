import type { BoardColumn, BoardColumnId, BoardData } from "@/types";

const columnOrder: Array<{ id: BoardColumnId; title: string }> = [
	{ id: "backlog", title: "Backlog" },
	{ id: "in_progress", title: "In Progress" },
	{ id: "review", title: "Review" },
	{ id: "trash", title: "Done" },
];

function createEmptyColumn(id: BoardColumnId, title: string): BoardColumn {
	return {
		id,
		title,
		cards: [],
	};
}

/**
 * Canonical column title. Surfaces that have to name a column without holding
 * the board (a card badge, a toast) would otherwise re-hardcode "Done"/"Review"
 * and drift from the board they are describing.
 */
export function getBoardColumnTitle(columnId: BoardColumnId): string {
	return columnOrder.find((column) => column.id === columnId)?.title ?? columnId;
}

export function createInitialBoardData(): BoardData {
	return {
		columns: columnOrder.map((column) => createEmptyColumn(column.id, column.title)),
		dependencies: [],
	};
}
