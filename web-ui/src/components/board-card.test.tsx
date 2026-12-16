import type { ReactNode } from "react";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BoardCard } from "@/components/board-card";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import type { ReviewTaskWorkspaceSnapshot } from "@/types";

let mockWorkspaceSnapshot: ReviewTaskWorkspaceSnapshot | undefined;
let mockMeasureWidths = [240, 240, 240];
let mockMeasureCallCount = 0;
let mockIsMobile = false;
let mockCanHover = true;

vi.mock("@/hooks/use-is-mobile", () => ({
	useIsMobile: () => mockIsMobile,
	useCanHover: () => mockCanHover,
}));

vi.mock("@hello-pangea/dnd", () => ({
	Draggable: ({
		children,
	}: {
		children: (
			provided: {
				innerRef: (element: HTMLDivElement | null) => void;
				draggableProps: object;
				dragHandleProps: object;
			},
			snapshot: { isDragging: boolean },
		) => ReactNode;
	}): React.ReactElement => (
		<>{children({ innerRef: () => {}, draggableProps: {}, dragHandleProps: {} }, { isDragging: false })}</>
	),
}));

vi.mock("@/stores/workspace-metadata-store", () => ({
	useTaskWorkspaceSnapshotValue: () => mockWorkspaceSnapshot,
}));

vi.mock("@/utils/react-use", () => ({
	useMedia: () => false,
	useMeasure: () => {
		mockMeasureCallCount += 1;
		const width = mockMeasureWidths[(mockMeasureCallCount - 1) % mockMeasureWidths.length] ?? 240;
		return [
			() => {},
			{
				width,
				height: 0,
				top: 0,
				left: 0,
				bottom: 0,
				right: 0,
				x: 0,
				y: 0,
				toJSON: () => ({}),
			},
		];
	},
}));

vi.mock("@/utils/text-measure", () => ({
	DEFAULT_TEXT_MEASURE_FONT: "400 14px sans-serif",
	measureTextWidth: (value: string) => value.length * 8,
	readElementFontShorthand: () => "400 14px sans-serif",
}));

vi.mock("@/utils/task-prompt", async () => {
	const actual = await vi.importActual<typeof import("@/utils/task-prompt")>("@/utils/task-prompt");
	return {
		...actual,
		truncateTaskPromptLabel: (prompt: string) => prompt.split("||")[0]?.trim() ?? "",
		normalizePromptForDisplay: (value: string) => value.split("||")[0]?.trim() ?? value.trim(),
		getTaskPromptDescription: (prompt: string, title: string) => {
			const normalized = prompt.trim();
			if (!normalized.startsWith(title)) {
				return normalized;
			}
			return normalized.slice(title.length).replace(/^\|\|/, "").trim();
		},
	};
});

function createCard(overrides?: Partial<Parameters<typeof BoardCard>[0]["card"]>) {
	return {
		id: "task-1",
		title: "Review API changes",
		prompt: "Review API changes",
		startInPlanMode: false,
		autoReviewEnabled: false,
		autoReviewMode: "commit" as const,
		baseRef: "main",
		createdAt: 1,
		updatedAt: 1,
		...overrides,
	};
}

function createSummary(
	state: RuntimeTaskSessionSummary["state"],
	overrides?: Partial<RuntimeTaskSessionSummary>,
): RuntimeTaskSessionSummary {
	return {
		taskId: "task-1",
		state,
		agentId: "cline",
		workspacePath: "/tmp/worktree",
		pid: null,
		startedAt: 1,
		updatedAt: 1,
		lastOutputAt: 1,
		reviewReason: null,
		exitCode: null,
		lastHookAt: 1,
		latestHookActivity: null,
		latestTurnCheckpoint: null,
		previousTurnCheckpoint: null,
		...overrides,
	};
}

function getTaskActionsButton(container: HTMLElement): HTMLButtonElement | null {
	return container.querySelector('button[aria-label="Task actions"]');
}

function getMenuItemLabels(): string[] {
	return Array.from(document.body.querySelectorAll('[role="menuitem"]')).map((item) => item.textContent?.trim() ?? "");
}

function findMenuItem(label: string): HTMLElement | undefined {
	return Array.from(document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
		(item) => item.textContent?.trim() === label,
	);
}

/** Radix dropdown triggers open from the trigger's pointerdown, not a click. */
async function openTaskActionsMenu(container: HTMLElement): Promise<void> {
	await act(async () => {
		getTaskActionsButton(container)?.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
	});
}

/**
 * Retries an assertion until it passes or the deadline expires, for behaviour
 * that lands in a later task (an animation frame, Radix's deferred focus).
 * Throwing the original assertion error keeps the failure readable.
 */
async function waitFor(assertion: () => void, timeoutMs = 500): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		try {
			assertion();
			return;
		} catch (error) {
			if (Date.now() >= deadline) {
				throw error;
			}
		}
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 15));
		});
	}
}

function Harness(): React.ReactElement {
	const [card, setCard] = useState(
		createCard({
			autoReviewEnabled: true,
			autoReviewMode: "pr",
		}),
	);

	return (
		<BoardCard
			card={card}
			index={0}
			columnId="backlog"
			onCancelAutomaticAction={() => {
				setCard((currentCard) => ({
					...currentCard,
					autoReviewEnabled: false,
				}));
			}}
		/>
	);
}

describe("BoardCard", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		mockWorkspaceSnapshot = undefined;
		mockMeasureWidths = [240, 240, 240];
		mockMeasureCallCount = 0;
		mockIsMobile = false;
		mockCanHover = true;
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => ({
			x: 0,
			y: 0,
			left: 0,
			top: 0,
			width: 240,
			height: 32,
			right: 240,
			bottom: 32,
			toJSON: () => ({}),
		}));
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		vi.restoreAllMocks();
		container.remove();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	/**
	 * Every card renders a Radix tooltip for its title, and Radix requires the
	 * app-level `TooltipProvider` (`main.tsx`), so each render goes through the
	 * provider here instead of repeating it in every test.
	 */
	function renderCard(ui: ReactNode): void {
		root.render(<TooltipProvider>{ui}</TooltipProvider>);
	}

	it("shows a mode-specific cancel button and hides it after canceling auto review", async () => {
		await act(async () => {
			renderCard(<Harness />);
		});

		const cancelButton = Array.from(container.querySelectorAll("button")).find(
			(button) => button.textContent?.trim() === "Cancel Auto-PR",
		);
		expect(cancelButton).toBeDefined();

		await act(async () => {
			cancelButton?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
			cancelButton?.click();
		});

		const nextCancelButton = Array.from(container.querySelectorAll("button")).find((button) =>
			button.textContent?.includes("Cancel Auto-"),
		);
		expect(nextCancelButton).toBeUndefined();
	});

	it("shows a loading state on the review done button while moving to done", async () => {
		await act(async () => {
			renderCard(<BoardCard card={createCard()} index={0} columnId="review" isMoveToTrashLoading />);
		});

		const trashButton = container.querySelector('button[aria-label="Move task to done"]');
		expect(trashButton).toBeInstanceOf(HTMLButtonElement);
		expect((trashButton as HTMLButtonElement | null)?.disabled).toBe(true);
		expect(trashButton?.querySelector("svg.animate-spin")).toBeTruthy();
	});

	it("shows the linked tasks that will run next", async () => {
		await act(async () => {
			renderCard(
				<TooltipProvider>
					<BoardCard
						card={createCard()}
						index={0}
						columnId="review"
						nextUpTasks={[
							createCard({
								id: "task-2",
								title: "Follow-up task",
								prompt: "Follow-up task",
							}),
						]}
					/>
				</TooltipProvider>,
			);
		});

		expect(container.textContent).toContain("Up next");
		expect(container.textContent).toContain("Follow-up task");
	});

	it("shows what a queued backlog card is waiting on", async () => {
		await act(async () => {
			renderCard(
				<TooltipProvider>
					<BoardCard
						card={createCard()}
						index={0}
						columnId="backlog"
						waitingOnTasks={[
							{
								card: createCard({ id: "task-2", title: "Prerequisite task", prompt: "Prerequisite task" }),
								columnId: "in_progress",
							},
						]}
					/>
				</TooltipProvider>,
			);
		});

		expect(container.textContent).toContain("Waiting on");
		expect(container.textContent).toContain("Prerequisite task");
		expect(container.textContent).toContain("(running)");
	});

	it("shows inline see more and less controls for long descriptions", async () => {
		const description =
			"Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau final hidden segment";

		await act(async () => {
			renderCard(
				<BoardCard card={createCard({ prompt: `Task title||${description}` })} index={0} columnId="backlog" />,
			);
		});

		const findButton = (label: string) =>
			Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.trim() === label);

		const seeMoreButton = findButton("See more");
		expect(seeMoreButton).toBeDefined();
		expect(container.textContent).not.toContain("final hidden segment");

		await act(async () => {
			seeMoreButton?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
			seeMoreButton?.click();
		});

		expect(findButton("See more")).toBeUndefined();
		expect(findButton("Less")).toBeDefined();
		expect(container.textContent).toContain(description);

		const lessButton = findButton("Less");
		await act(async () => {
			lessButton?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
			lessButton?.click();
		});

		expect(findButton("See more")).toBeDefined();
		expect(container.textContent).not.toContain("final hidden segment");
	});

	it("reconstructs and shows trashed worktree path when workspace metadata is not tracked", async () => {
		await act(async () => {
			renderCard(
				<TooltipProvider>
					<BoardCard
						card={createCard({ id: "trash-task-1" })}
						index={0}
						columnId="trash"
						workspacePath="/Users/alice/projects/kanban"
					/>
				</TooltipProvider>,
			);
		});

		expect(container.textContent).toContain("~/.cline/worktrees/trash-task-1/kanban");
	});

	it("shows formatted agent override details with model name and reasoning effort", async () => {
		mockWorkspaceSnapshot = {
			taskId: "task-1",
			path: "/tmp/worktrees/task-1",
			branch: "feature/override",
			isDetached: false,
			headCommit: "1234567890abcdef",
			changedFiles: 2,
			additions: 5,
			deletions: 1,
		};

		await act(async () => {
			renderCard(
				<BoardCard
					card={createCard({
						agentId: "cline",
						clineSettings: {
							modelId: "openai/gpt-5.5",
							reasoningEffort: "low",
						},
					})}
					index={0}
					columnId="review"
				/>,
			);
		});

		expect(container.textContent).toContain("Cline");
		expect(container.textContent).toContain("GPT-5.5 (Low)");
		expect(container.textContent).not.toContain("openai/gpt-5.5");
	});

	it("shows the task-level indicator for reasoning-only overrides", async () => {
		await act(async () => {
			renderCard(
				<BoardCard
					card={createCard({
						clineSettings: {
							reasoningEffort: "low",
						},
					})}
					index={0}
					columnId="backlog"
					defaultClineModelId="openai/gpt-5.5"
				/>,
			);
		});

		expect(container.textContent).toContain("GPT-5.5 (Low)");
	});

	it("shows a fallback indicator for reasoning-only overrides without a resolved default model", async () => {
		await act(async () => {
			renderCard(
				<BoardCard
					card={createCard({
						clineSettings: {
							reasoningEffort: "low",
						},
					})}
					index={0}
					columnId="backlog"
				/>,
			);
		});

		expect(container.textContent).toContain("Default model (Low)");
	});

	it("shows explicit default reasoning metadata for reasoning-only task overrides", async () => {
		await act(async () => {
			renderCard(
				<BoardCard
					card={createCard({
						agentId: "cline",
						clineSettings: {},
					})}
					index={0}
					columnId="backlog"
					defaultClineModelId="openai/gpt-5.5"
				/>,
			);
		});

		expect(container.textContent).toContain("GPT-5.5 (Default)");
		expect(container.textContent).not.toContain("GPT-5.5 (High)");
	});

	it("does not mislabel provider-only overrides as the global default model", async () => {
		await act(async () => {
			renderCard(
				<BoardCard
					card={createCard({
						clineSettings: {
							providerId: "groq",
						},
					})}
					index={0}
					columnId="backlog"
					defaultClineModelId="openai/gpt-5.5"
				/>,
			);
		});

		expect(container.textContent).toContain("Provider: groq");
		expect(container.textContent).not.toContain("GPT-5.5");
	});

	it("does not show inherited global reasoning for explicit model overrides using default effort", async () => {
		await act(async () => {
			renderCard(
				<BoardCard
					card={createCard({
						agentId: "cline",
						clineSettings: {
							modelId: "openai/gpt-5.5",
						},
					})}
					index={0}
					columnId="backlog"
				/>,
			);
		});

		expect(container.textContent).toContain("GPT-5.5");
		expect(container.textContent).not.toContain("GPT-5.5 (High)");
	});

	it("shows tool input details in the session preview text", async () => {
		await act(async () => {
			renderCard(
				<BoardCard
					card={createCard()}
					index={0}
					columnId="in_progress"
					sessionSummary={{
						taskId: "task-1",
						state: "running",
						agentId: "cline",
						workspacePath: "/tmp/worktree",
						pid: null,
						startedAt: Date.now(),
						updatedAt: Date.now(),
						lastOutputAt: Date.now(),
						reviewReason: null,
						exitCode: null,
						lastHookAt: Date.now(),
						latestHookActivity: {
							activityText: "Using Read",
							toolName: "Read",
							toolInputSummary: "src/index.ts",
							finalMessage: null,
							hookEventName: "tool_call",
							notificationType: null,
							source: "cline-sdk",
						},
						latestTurnCheckpoint: null,
						previousTurnCheckpoint: null,
					}}
				/>,
			);
		});

		expect(container.textContent).toContain("Read(src/index.ts)");
		expect(container.textContent).not.toContain("Using Read");
	});

	it("shows non-cline tool activity in the compact tool label format", async () => {
		await act(async () => {
			renderCard(
				<BoardCard
					card={createCard()}
					index={0}
					columnId="in_progress"
					sessionSummary={createSummary("running", {
						agentId: "claude",
						latestHookActivity: {
							activityText: "Completed Read: src/index.ts",
							toolName: "Read",
							toolInputSummary: null,
							finalMessage: null,
							hookEventName: "tool_result",
							notificationType: null,
							source: "claude",
						},
					})}
				/>,
			);
		});

		expect(container.textContent).toContain("Read(src/index.ts)");
		expect(container.textContent).not.toContain("Completed Read");
	});

	it("keeps canonical tool names in the session preview label", async () => {
		await act(async () => {
			renderCard(
				<BoardCard
					card={createCard()}
					index={0}
					columnId="in_progress"
					sessionSummary={createSummary("running", {
						agentId: "kiro",
						latestHookActivity: {
							activityText: "Using fs_write: src/index.ts",
							toolName: "fs_write",
							toolInputSummary: null,
							finalMessage: null,
							hookEventName: "preToolUse",
							notificationType: null,
							source: "kiro",
						},
					})}
				/>,
			);
		});

		expect(container.textContent).toContain("fs_write(src/index.ts)");
	});

	it("parses codex tool activity into the compact tool label format", async () => {
		await act(async () => {
			renderCard(
				<BoardCard
					card={createCard()}
					index={0}
					columnId="in_progress"
					sessionSummary={createSummary("running", {
						agentId: "codex",
						latestHookActivity: {
							activityText: "Calling Read: src/index.ts",
							toolName: null,
							toolInputSummary: null,
							finalMessage: null,
							hookEventName: "raw_response_item",
							notificationType: null,
							source: "codex",
						},
					})}
				/>,
			);
		});

		expect(container.textContent).toContain("Read(src/index.ts)");
		expect(container.textContent).not.toContain("Calling Read");
	});

	it("does not show a stale bare tool name for non-tool review updates", async () => {
		await act(async () => {
			renderCard(
				<BoardCard
					card={createCard()}
					index={0}
					columnId="review"
					sessionSummary={createSummary("awaiting_review", {
						agentId: "kiro",
						latestHookActivity: {
							activityText: "Waiting for review",
							toolName: "fs_write",
							toolInputSummary: null,
							finalMessage: null,
							hookEventName: "stop",
							notificationType: null,
							source: "kiro",
						},
					})}
				/>,
			);
		});

		expect(container.textContent).toContain("Waiting for review");
		expect(container.textContent).not.toContain("fs_write");
	});

	it("keeps showing the last cline tool label during assistant streaming", async () => {
		await act(async () => {
			renderCard(
				<BoardCard
					card={createCard()}
					index={0}
					columnId="in_progress"
					sessionSummary={{
						taskId: "task-1",
						state: "running",
						agentId: "cline",
						workspacePath: "/tmp/worktree",
						pid: null,
						startedAt: Date.now(),
						updatedAt: Date.now(),
						lastOutputAt: Date.now(),
						reviewReason: null,
						exitCode: null,
						lastHookAt: Date.now(),
						latestHookActivity: {
							activityText: "Agent active",
							toolName: "Read",
							toolInputSummary: "src/index.ts",
							finalMessage: "Looking at the file now",
							hookEventName: "assistant_delta",
							notificationType: null,
							source: "cline-sdk",
						},
						latestTurnCheckpoint: null,
						previousTurnCheckpoint: null,
					}}
				/>,
			);
		});

		expect(container.textContent).toContain("Read(src/index.ts)");
		expect(container.textContent).not.toContain("Thinking...");
	});

	it("renders a new card description before the async measure observer reports width", async () => {
		mockMeasureWidths = [0, 0, 0];

		await act(async () => {
			renderCard(
				<BoardCard
					card={createCard({ prompt: "Task title||Freshly created task description" })}
					index={0}
					columnId="backlog"
				/>,
			);
		});

		expect(container.textContent).toContain("Freshly created task description");
	});

	it("renders session activity as single-line truncated text on trash cards", async () => {
		const preview =
			"Reviewing the archived implementation details and collecting the final notes for the handoff before cleanup hidden tail";

		await act(async () => {
			renderCard(
				<TooltipProvider>
					<BoardCard
						card={createCard()}
						index={0}
						columnId="trash"
						sessionSummary={createSummary("awaiting_review", {
							latestHookActivity: {
								activityText: null,
								toolName: null,
								toolInputSummary: null,
								finalMessage: preview,
								hookEventName: "assistant_delta",
								notificationType: null,
								source: "cline-sdk",
							},
						})}
					/>
				</TooltipProvider>,
			);
		});

		const findButton = (label: string) =>
			Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.trim() === label);

		// Session activity uses CSS truncation with no See more / Less buttons
		expect(findButton("See more")).toBeUndefined();
		expect(findButton("Less")).toBeUndefined();

		// The full text is in the DOM (CSS handles visual truncation)
		expect(container.textContent).toContain(preview);
	});

	it("opens the completed task transcript when a Done card is clicked", async () => {
		const onClick = vi.fn();

		await act(async () => {
			renderCard(
				<TooltipProvider>
					<BoardCard card={createCard()} index={0} columnId="trash" onClick={onClick} />
				</TooltipProvider>,
			);
		});

		const cardShell = container.querySelector('[data-task-id="task-1"]');
		expect(cardShell).toBeInstanceOf(HTMLElement);
		if (!(cardShell instanceof HTMLElement)) {
			throw new Error("Expected a card shell.");
		}

		await act(async () => {
			cardShell.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		});

		expect(onClick).toHaveBeenCalledTimes(1);
	});

	it("renders session activity as single-line truncated text for running tasks", async () => {
		const preview =
			"Reviewing the archived implementation details and collecting the final notes for the handoff before cleanup hidden tail";

		await act(async () => {
			renderCard(
				<BoardCard
					card={createCard()}
					index={0}
					columnId="in_progress"
					sessionSummary={createSummary("running", {
						latestHookActivity: {
							activityText: null,
							toolName: null,
							toolInputSummary: null,
							finalMessage: preview,
							hookEventName: "assistant_delta",
							notificationType: null,
							source: "cline-sdk",
						},
					})}
				/>,
			);
		});

		const findButton = (label: string) =>
			Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.trim() === label);

		// Session activity uses CSS truncation with no See more / Less buttons
		expect(findButton("See more")).toBeUndefined();
		expect(findButton("Less")).toBeUndefined();

		// The full text is in the DOM (CSS handles visual truncation)
		expect(container.textContent).toContain(preview);
	});

	it("shows the latest assistant preview on active task cards", async () => {
		await act(async () => {
			renderCard(
				<BoardCard
					card={createCard()}
					index={0}
					columnId="in_progress"
					sessionSummary={createSummary("running", {
						latestHookActivity: {
							activityText: "Reviewing the final diff",
							toolName: null,
							toolInputSummary: null,
							finalMessage: "Reviewing the final diff",
							hookEventName: "assistant_delta",
							notificationType: null,
							source: "cline-sdk",
						},
					})}
				/>,
			);
		});

		expect(container.textContent).toContain("Reviewing the final diff");
		expect(container.textContent).not.toContain("Thinking...");
	});

	it("shows normal agent messages without the agent prefix", async () => {
		await act(async () => {
			renderCard(
				<BoardCard
					card={createCard()}
					index={0}
					columnId="in_progress"
					sessionSummary={createSummary("running", {
						agentId: "codex",
						latestHookActivity: {
							activityText: "Agent: checking the next file",
							toolName: null,
							toolInputSummary: null,
							finalMessage: null,
							hookEventName: "agent_message",
							notificationType: null,
							source: "codex",
						},
					})}
				/>,
			);
		});

		expect(container.textContent).toContain("checking the next file");
		expect(container.textContent).not.toContain("Agent:");
	});

	it("shows a needs input badge and the pending question for user_attention review cards", async () => {
		await act(async () => {
			renderCard(
				<BoardCard
					card={createCard()}
					index={0}
					columnId="review"
					sessionSummary={createSummary("awaiting_review", {
						latestHookActivity: {
							activityText: "Using ask_followup_question(Need approval?)",
							toolName: "ask_followup_question",
							toolInputSummary: "Need approval?",
							finalMessage: null,
							hookEventName: "tool_call",
							notificationType: "user_attention",
							source: "cline-sdk",
						},
					})}
				/>,
			);
		});

		expect(container.textContent).toContain("Needs input");
		expect(container.textContent).toContain("Need approval?");
	});

	it("does not show a needs input badge for a regular review card", async () => {
		await act(async () => {
			renderCard(
				<BoardCard
					card={createCard()}
					index={0}
					columnId="review"
					sessionSummary={createSummary("awaiting_review", {
						latestHookActivity: {
							activityText: "Waiting for review",
							toolName: null,
							toolInputSummary: null,
							finalMessage: "Finished the implementation",
							hookEventName: "agent_end",
							notificationType: null,
							source: "cline-sdk",
						},
					})}
				/>,
			);
		});

		expect(container.textContent).not.toContain("Needs input");
	});

	it("offers column-aware actions in the card context menu", async () => {
		const onStart = vi.fn();
		const onMoveToTrash = vi.fn();
		const onSaveTitle = vi.fn();

		await act(async () => {
			renderCard(
				<BoardCard
					card={createCard()}
					index={0}
					columnId="backlog"
					onClick={() => {}}
					onSaveTitle={onSaveTitle}
					onStart={onStart}
					onMoveToTrash={onMoveToTrash}
				/>,
			);
		});

		const card = container.querySelector('[data-task-id="task-1"]');
		expect(card).toBeInstanceOf(HTMLElement);

		await act(async () => {
			card?.dispatchEvent(
				new MouseEvent("contextmenu", {
					bubbles: true,
					cancelable: true,
					clientX: 10,
					clientY: 10,
				}),
			);
		});

		const menuItemLabels = Array.from(document.body.querySelectorAll('[role="menuitem"]')).map((item) =>
			item.textContent?.trim(),
		);
		expect(menuItemLabels).toContain("Edit task details");
		expect(menuItemLabels).toContain("Rename task");
		expect(menuItemLabels).toContain("Start task");
		expect(menuItemLabels).toContain("Move to Done");
		expect(menuItemLabels).not.toContain("Open PR");
	});

	it("starts a click-to-link from the card context menu", async () => {
		const onBeginDependencyLink = vi.fn();

		await act(async () => {
			renderCard(
				<BoardCard
					card={createCard()}
					index={0}
					columnId="backlog"
					onBeginDependencyLink={onBeginDependencyLink}
					canBeginDependencyLink
				/>,
			);
		});

		const card = container.querySelector('[data-task-id="task-1"]');
		expect(card).toBeInstanceOf(HTMLElement);

		await act(async () => {
			card?.dispatchEvent(
				new MouseEvent("contextmenu", {
					bubbles: true,
					cancelable: true,
					clientX: 10,
					clientY: 10,
				}),
			);
		});

		const linkItem = Array.from(document.body.querySelectorAll('[role="menuitem"]')).find(
			(item) => item.textContent?.trim() === "Link to Task",
		);
		expect(linkItem).toBeInstanceOf(HTMLElement);

		await act(async () => {
			(linkItem as HTMLElement).click();
		});

		expect(onBeginDependencyLink).toHaveBeenCalledWith("task-1");
	});

	it("hides Link to Task when no other task can be linked", async () => {
		await act(async () => {
			renderCard(<BoardCard card={createCard()} index={0} columnId="backlog" onBeginDependencyLink={() => {}} />);
		});

		const card = container.querySelector('[data-task-id="task-1"]');
		await act(async () => {
			card?.dispatchEvent(
				new MouseEvent("contextmenu", {
					bubbles: true,
					cancelable: true,
					clientX: 10,
					clientY: 10,
				}),
			);
		});

		const menuItemLabels = Array.from(document.body.querySelectorAll('[role="menuitem"]')).map((item) =>
			item.textContent?.trim(),
		);
		expect(menuItemLabels).not.toContain("Link to Task");
	});

	it("completes an armed link when the card is clicked instead of opening it", async () => {
		const onClick = vi.fn();
		const onDependencyLinkSelect = vi.fn();

		await act(async () => {
			renderCard(
				<BoardCard
					card={createCard({ id: "task-2" })}
					index={0}
					columnId="review"
					isDependencyLinking
					onClick={onClick}
					onDependencyLinkSelect={onDependencyLinkSelect}
				/>,
			);
		});

		const card = container.querySelector('[data-task-id="task-2"]');
		await act(async () => {
			card?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		});

		expect(onDependencyLinkSelect).toHaveBeenCalledWith("task-2");
		expect(onClick).not.toHaveBeenCalled();
	});

	it("renders the overflow button with an accessible name that advertises its menu", async () => {
		await act(async () => {
			renderCard(<BoardCard card={createCard()} index={0} columnId="backlog" onClick={() => {}} />);
		});

		const overflowButton = getTaskActionsButton(container);
		expect(overflowButton).toBeInstanceOf(HTMLButtonElement);
		expect(overflowButton?.getAttribute("aria-haspopup")).toBe("menu");
		expect(overflowButton?.getAttribute("aria-expanded")).toBe("false");
	});

	it("opens the same actions from the overflow button as from the context menu", async () => {
		await act(async () => {
			renderCard(
				<BoardCard
					card={createCard()}
					index={0}
					columnId="backlog"
					onClick={() => {}}
					onSaveTitle={() => {}}
					onStart={() => {}}
					onMoveToTrash={() => {}}
					onBeginDependencyLink={() => {}}
					canBeginDependencyLink
				/>,
			);
		});

		await openTaskActionsMenu(container);
		const overflowLabels = getMenuItemLabels();
		expect(overflowLabels).toEqual([
			"Edit task details",
			"Rename task",
			"Start task",
			"Link to Task",
			"Move to Done",
		]);
		expect(getTaskActionsButton(container)?.getAttribute("aria-expanded")).toBe("true");

		await act(async () => {
			document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		});
		expect(document.body.querySelector('[role="menu"]')).toBeNull();
		expect(getTaskActionsButton(container)?.getAttribute("aria-expanded")).toBe("false");

		const card = container.querySelector('[data-task-id="task-1"]');
		await act(async () => {
			card?.dispatchEvent(
				new MouseEvent("contextmenu", {
					bubbles: true,
					cancelable: true,
					clientX: 10,
					clientY: 10,
				}),
			);
		});

		expect(getMenuItemLabels()).toEqual(overflowLabels);
	});

	it("runs the same handler from the overflow button as from the context menu", async () => {
		const onStart = vi.fn();

		await act(async () => {
			renderCard(<BoardCard card={createCard()} index={0} columnId="backlog" onStart={onStart} />);
		});

		await openTaskActionsMenu(container);
		await act(async () => {
			findMenuItem("Start task")?.click();
		});
		expect(onStart).toHaveBeenCalledTimes(1);
		expect(onStart).toHaveBeenCalledWith("task-1");

		const card = container.querySelector('[data-task-id="task-1"]');
		await act(async () => {
			card?.dispatchEvent(
				new MouseEvent("contextmenu", {
					bubbles: true,
					cancelable: true,
					clientX: 10,
					clientY: 10,
				}),
			);
		});
		await act(async () => {
			findMenuItem("Start task")?.click();
		});
		expect(onStart).toHaveBeenCalledTimes(2);
	});

	it("does not open the card when the overflow button is pressed", async () => {
		const onClick = vi.fn();

		await act(async () => {
			renderCard(
				<BoardCard card={createCard()} index={0} columnId="backlog" onClick={onClick} onStart={() => {}} />,
			);
		});

		const overflowButton = getTaskActionsButton(container);
		await act(async () => {
			overflowButton?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
			overflowButton?.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
			overflowButton?.click();
		});
		expect(onClick).not.toHaveBeenCalled();

		// A tap/click opens the menu through the trigger's pointerdown, and must
		// still leave the card itself untouched.
		await openTaskActionsMenu(container);
		expect(document.body.querySelector('[role="menu"]')).toBeInstanceOf(HTMLElement);
		expect(onClick).not.toHaveBeenCalled();
	});

	it("hides the overflow button until the card is hovered on desktop", async () => {
		await act(async () => {
			renderCard(<BoardCard card={createCard()} index={0} columnId="backlog" onClick={() => {}} />);
		});

		const overflowButton = getTaskActionsButton(container);
		expect(overflowButton?.className).toContain("opacity-0");
		expect(overflowButton?.className).toContain("group-hover/card:opacity-100");
		expect(overflowButton?.className).toContain("focus-visible:opacity-100");
	});

	it("always shows a larger tap target for the overflow button on mobile", async () => {
		mockIsMobile = true;

		await act(async () => {
			renderCard(<BoardCard card={createCard()} index={0} columnId="backlog" onClick={() => {}} />);
		});

		const overflowButton = getTaskActionsButton(container);
		expect(overflowButton).toBeInstanceOf(HTMLButtonElement);
		expect(overflowButton?.className).not.toContain("opacity-0");
		expect(overflowButton?.className).toContain("h-9");
		expect(overflowButton?.className).toContain("w-9");
	});

	it("keeps inline rename in the overflow menu instead of on the card", async () => {
		await act(async () => {
			renderCard(
				<BoardCard card={createCard()} index={0} columnId="backlog" onClick={() => {}} onSaveTitle={() => {}} />,
			);
		});

		expect(container.querySelector('button[aria-label="Edit task title"]')).toBeNull();

		getTaskActionsButton(container)?.focus();
		await openTaskActionsMenu(container);
		await act(async () => {
			findMenuItem("Rename task")?.click();
		});

		const titleInput = container.querySelector("input");
		expect(titleInput).toBeInstanceOf(HTMLInputElement);
		expect((titleInput as HTMLInputElement).value).toBe("Review API changes");
		// A menu that restored focus to its trigger here would blur the input and
		// cancel the rename, so the editor has to end up focused. It focuses
		// itself from an animation frame, hence the retry.
		await waitFor(() => expect(document.activeElement).toBe(titleInput));
	});

	it("gives the open-the-task and rename menu entries distinct icons", async () => {
		await act(async () => {
			renderCard(
				<BoardCard card={createCard()} index={0} columnId="backlog" onClick={() => {}} onSaveTitle={() => {}} />,
			);
		});

		await openTaskActionsMenu(container);
		const openIconClass = findMenuItem("Edit task details")?.querySelector("svg")?.getAttribute("class") ?? "";
		const renameIconClass = findMenuItem("Rename task")?.querySelector("svg")?.getAttribute("class") ?? "";

		expect(openIconClass).toContain("lucide-square-pen");
		expect(renameIconClass).toContain("lucide-pencil");
		expect(openIconClass).not.toBe(renameIconClass);
	});

	it("always shows the overflow button when the device cannot hover", async () => {
		mockCanHover = false;

		await act(async () => {
			renderCard(<BoardCard card={createCard()} index={0} columnId="backlog" onClick={() => {}} />);
		});

		const overflowButton = getTaskActionsButton(container);
		expect(overflowButton).toBeInstanceOf(HTMLButtonElement);
		expect(overflowButton?.className).not.toContain("opacity-0");
		expect(overflowButton?.className).not.toContain("group-hover/card:opacity-100");
	});

	it("reaches the overflow menu from the keyboard while the card is not hovered", async () => {
		await act(async () => {
			renderCard(<BoardCard card={createCard()} index={0} columnId="backlog" onClick={() => {}} />);
		});

		const overflowButton = getTaskActionsButton(container);
		expect(overflowButton?.className).toContain("group-focus-within/card:opacity-100");

		await act(async () => {
			overflowButton?.focus();
		});
		expect(document.activeElement).toBe(overflowButton);

		await act(async () => {
			overflowButton?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 13, bubbles: true }));
		});
		expect(document.body.querySelector('[role="menu"]')).toBeInstanceOf(HTMLElement);
	});

	it("omits the overflow button when the card has no actions", async () => {
		await act(async () => {
			renderCard(<BoardCard card={createCard()} index={0} columnId="backlog" />);
		});

		expect(getTaskActionsButton(container)).toBeNull();
	});

	it("badges an interrupted card with the reason and retention state", async () => {
		await act(async () => {
			renderCard(
				<TooltipProvider>
					<BoardCard
						card={createCard()}
						index={0}
						columnId="review"
						sessionSummary={createSummary("interrupted", {
							reviewReason: "interrupted",
							interruption: {
								interruptedAt: Date.parse("2026-01-02T03:04:05.000Z"),
								cause: "runtime_restart",
								previousState: "running",
								worktreeRetained: true,
							},
						})}
					/>
				</TooltipProvider>,
			);
		});

		const badge = Array.from(container.querySelectorAll("span")).find((element) =>
			element.textContent?.trim().startsWith("Interrupted"),
		);
		expect(badge).toBeDefined();
		const tooltip = badge?.getAttribute("title") ?? "";
		expect(tooltip).toContain("Interrupted");
		expect(tooltip).toContain("the Kanban runtime stopped while this task was running");
		expect(tooltip).toContain("worktree was kept");
	});

	it("marks a card whose column disagrees with the session the client holds", async () => {
		// Task e2877: backlog card, `awaiting_review` session. Rendering the stale
		// column silently is what hid the disagreement for a whole agent turn.
		await act(async () => {
			renderCard(
				<TooltipProvider>
					<BoardCard
						card={createCard()}
						index={0}
						columnId="backlog"
						sessionSummary={createSummary("awaiting_review")}
					/>
				</TooltipProvider>,
			);
		});

		const badge = Array.from(container.querySelectorAll("span")).find(
			(element) => element.getAttribute("title")?.includes("belongs in Review") ?? false,
		);
		expect(badge).toBeDefined();
		// The visible label is the session-derived column; the sr-only sentence
		// carries the explanation, so assert on the prefix.
		expect(badge?.textContent).toContain("Review");
		expect(badge?.textContent).toContain("waiting for review");
	});

	it("does not mark a card whose column already matches its session", async () => {
		await act(async () => {
			renderCard(
				<TooltipProvider>
					<BoardCard
						card={createCard()}
						index={0}
						columnId="review"
						sessionSummary={createSummary("awaiting_review")}
					/>
				</TooltipProvider>,
			);
		});

		const mismatchBadge = Array.from(container.querySelectorAll("span")).find(
			(element) => element.getAttribute("title")?.includes("belongs in") ?? false,
		);
		expect(mismatchBadge).toBeUndefined();
	});

	it("offers to resume an interrupted card that is not in Done", async () => {
		const onResumeSession = vi.fn();
		await act(async () => {
			renderCard(
				<TooltipProvider>
					<BoardCard
						card={createCard()}
						index={0}
						columnId="review"
						sessionSummary={createSummary("interrupted", { reviewReason: "interrupted" })}
						onResumeSession={onResumeSession}
					/>
				</TooltipProvider>,
			);
		});

		const resumeButton = container.querySelector<HTMLButtonElement>('button[aria-label="Resume interrupted task"]');
		expect(resumeButton).not.toBeNull();
		await act(async () => {
			resumeButton?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
			resumeButton?.click();
		});
		expect(onResumeSession).toHaveBeenCalledWith("task-1");

		await openTaskActionsMenu(container);
		expect(getMenuItemLabels()).toContain("Resume interrupted session");
	});

	it("shows a compact context-usage badge for a session that reported usage", async () => {
		await act(async () => {
			renderCard(
				<BoardCard
					card={createCard()}
					index={0}
					columnId="review"
					sessionSummary={createSummary("awaiting_review", {
						usage: {
							inputTokens: 40_000,
							outputTokens: 120,
							cacheReadTokens: 8_000,
							cacheWriteTokens: 0,
							totalCost: 0,
							contextTokens: 40_000,
							contextWindowTokens: 200_000,
						},
					})}
				/>,
			);
		});

		expect(container.querySelector("[aria-label='Context usage 20%']")).toBeTruthy();
	});

	it("omits the context-usage badge when the session has no recorded usage", async () => {
		await act(async () => {
			renderCard(
				<BoardCard
					card={createCard()}
					index={0}
					columnId="review"
					sessionSummary={createSummary("awaiting_review")}
				/>,
			);
		});

		expect(container.querySelector("[aria-label^='Context usage']")).toBeNull();
	});

	it("marks a Review card whose auto-commit never reached its base ref", async () => {
		await act(async () => {
			renderCard(
				<BoardCard
					card={createCard({
						autoReviewNotice: {
							kind: "commit_not_landed",
							baseRef: "main",
							detectedAt: 123,
						},
					})}
					index={0}
					columnId="review"
					sessionSummary={createSummary("awaiting_review")}
				/>,
			);
		});

		expect(container.textContent).toContain("Commit did not reach main");
	});
});
