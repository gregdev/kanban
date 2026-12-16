import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClineTaskSessionService } from "../../../src/cline-sdk/cline-task-session-service";
import type {
	RuntimeAgentId,
	RuntimeBoardCard,
	RuntimeBoardColumnId,
	RuntimeBoardData,
	RuntimeTaskSessionSummary,
	RuntimeWorkspaceStateResponse,
} from "../../../src/core/api-contract";
import type {
	AutoReviewTaskProbe,
	CreateAutoReviewReconcilerDependencies,
	TaskGitPromptTemplates,
} from "../../../src/server/auto-review-reconciler";
import { AUTO_REVIEW_MAX_COMMIT_RETRIES, createAutoReviewReconciler } from "../../../src/server/auto-review-reconciler";
import type { TerminalSessionManager } from "../../../src/terminal/session-manager";

interface StoredWorkspaceState {
	board: RuntimeBoardData;
	sessions: Record<string, RuntimeTaskSessionSummary>;
	revision: number;
}

function createCard(overrides: Partial<RuntimeBoardCard> & { id: string }): RuntimeBoardCard {
	return {
		title: `Task ${overrides.id}`,
		prompt: `Do work for ${overrides.id}`,
		startInPlanMode: false,
		baseRef: "main",
		createdAt: 0,
		updatedAt: 0,
		...overrides,
	};
}

function createProbe(overrides: Partial<AutoReviewTaskProbe> = {}): AutoReviewTaskProbe {
	return {
		exists: true,
		headCommit: null,
		changedFiles: 0,
		baseHeadCommit: null,
		commitsMissingFromBaseRef: null,
		...overrides,
	};
}

function createArmedCard(overrides: Partial<RuntimeBoardCard> = {}): RuntimeBoardCard {
	return createCard({
		id: "task-1",
		autoReviewEnabled: true,
		pendingGitAction: {
			action: "commit",
			requestedAt: Date.now(),
			headCommitAtRequest: "commit-1",
			baseHeadCommitAtRequest: "base-1",
			attempt: 0,
		},
		...overrides,
	});
}

function createBoard(
	cardsByColumn: Partial<Record<RuntimeBoardColumnId, RuntimeBoardCard[]>>,
	dependencies: RuntimeBoardData["dependencies"] = [],
): RuntimeBoardData {
	const columnIds: RuntimeBoardColumnId[] = ["backlog", "in_progress", "review", "trash"];
	return {
		columns: columnIds.map((columnId) => ({
			id: columnId,
			title: columnId,
			cards: cardsByColumn[columnId] ?? [],
		})),
		dependencies,
	};
}

/**
 * A session summary in the state the runtime reports when an agent pauses to ask
 * the user a question (`isTaskAwaitingUserInput`).
 */
function createUserAttentionSummary(taskId: string): RuntimeTaskSessionSummary {
	return {
		taskId,
		state: "awaiting_review",
		latestHookActivity: {
			activityText: "Using ask_followup_question(Need approval?)",
			toolName: "ask_followup_question",
			toolInputSummary: "Need approval?",
			finalMessage: null,
			hookEventName: "tool_call",
			notificationType: "user_attention",
			source: "cline-sdk",
		},
	} as unknown as RuntimeTaskSessionSummary;
}

/**
 * In-memory stand-in for the workspace state files. `getWorkspaceState` and
 * `mutateWorkspaceState` mirror the read-modify-write semantics of
 * src/state/workspace-state.ts, including the revision bump on save and the
 * ability to refuse a save (`save: false`).
 */
function createWorkspaceStateStore(initial: StoredWorkspaceState) {
	const stored = initial;

	const toResponse = (): RuntimeWorkspaceStateResponse =>
		({
			repoPath: "/repo",
			statePath: "/repo/.cline",
			git: { root: "/repo", currentBranch: "main", defaultBranch: "main" },
			board: structuredClone(stored.board),
			sessions: structuredClone(stored.sessions),
			revision: stored.revision,
		}) as unknown as RuntimeWorkspaceStateResponse;

	return {
		stored,
		getWorkspaceState: async (): Promise<RuntimeWorkspaceStateResponse> => toResponse(),
		mutateWorkspaceState: async <T>(
			_cwd: string,
			mutate: (state: RuntimeWorkspaceStateResponse) => {
				board: RuntimeBoardData;
				sessions?: Record<string, RuntimeTaskSessionSummary>;
				value: T;
				save?: boolean;
			},
		): Promise<{ value: T; state: RuntimeWorkspaceStateResponse; saved: boolean }> => {
			const current = toResponse();
			const result = mutate(current);
			if (result.save === false) {
				return { value: result.value, state: current, saved: false };
			}
			stored.board = result.board;
			if (result.sessions) {
				stored.sessions = result.sessions;
			}
			stored.revision += 1;
			return { value: result.value, state: toResponse(), saved: true };
		},
	};
}

function createFakeTerminalManager() {
	const unavailableTaskIds = new Set<string>();
	const summaryByTaskId = new Map<string, RuntimeTaskSessionSummary>();
	const writeInput = vi.fn((taskId: string, _data: Buffer) => ({ taskId }) as unknown as RuntimeTaskSessionSummary);
	const getSummary = vi.fn((taskId: string): RuntimeTaskSessionSummary | null => {
		if (unavailableTaskIds.has(taskId)) {
			return null;
		}
		return summaryByTaskId.get(taskId) ?? ({ taskId } as unknown as RuntimeTaskSessionSummary);
	});
	return {
		writeInput,
		getSummary,
		dropSession: (taskId: string) => {
			unavailableTaskIds.add(taskId);
		},
		setSummary: (taskId: string, summary: RuntimeTaskSessionSummary) => {
			summaryByTaskId.set(taskId, summary);
		},
		manager: { writeInput, getSummary } as unknown as TerminalSessionManager,
	};
}

function createFakeClineService() {
	const sendTaskSessionInput = vi.fn(async (taskId: string, _text: string, _mode?: string) => {
		await Promise.resolve();
		return { taskId } as unknown as RuntimeTaskSessionSummary;
	});
	const rebindPersistedTaskSession = vi.fn(async () => null);
	const getSummary = vi.fn((taskId: string) => ({ taskId }) as unknown as RuntimeTaskSessionSummary);
	return {
		sendTaskSessionInput,
		rebindPersistedTaskSession,
		getSummary,
		service: {
			sendTaskSessionInput,
			rebindPersistedTaskSession,
			getSummary,
		} as unknown as ClineTaskSessionService,
	};
}

interface HarnessOptions {
	board: RuntimeBoardData;
	sessions?: Record<string, RuntimeTaskSessionSummary>;
	selectedAgentId?: RuntimeAgentId;
	clineService?: ClineTaskSessionService;
	promptTemplates?: TaskGitPromptTemplates;
	now?: () => number;
	autoStartReadyDependentTasks?: NonNullable<CreateAutoReviewReconcilerDependencies["autoStartReadyDependentTasks"]>;
	getOrCreateClineTaskSessionService?: NonNullable<
		CreateAutoReviewReconcilerDependencies["getOrCreateClineTaskSessionService"]
	>;
}

function createHarness(options: HarnessOptions) {
	const store = createWorkspaceStateStore({
		board: options.board,
		sessions: options.sessions ?? {},
		revision: 1,
	});
	const probeResults = new Map<string, AutoReviewTaskProbe>();
	const probeTaskWorkspace = vi.fn(async ({ taskId }: { taskId: string }) => {
		await Promise.resolve();
		return (
			probeResults.get(taskId) ??
			createProbe({
				exists: false,
				headCommit: null,
				changedFiles: 0,
				baseHeadCommit: null,
				commitsMissingFromBaseRef: null,
			})
		);
	});
	const terminal = createFakeTerminalManager();
	const onBoardMutated = vi.fn();
	const warn = vi.fn();
	let staleSnapshot: RuntimeWorkspaceStateResponse | null = null;
	let currentClineService = options.clineService ?? null;

	const getBoard = vi.fn(async () => (staleSnapshot ?? (await store.getWorkspaceState())).board);
	const getPromptTemplates = vi.fn(
		async (_workspaceId: string, _workspacePath: string): Promise<TaskGitPromptTemplates> =>
			options.promptTemplates ?? {
				commitPromptTemplate: "Commit the working changes onto {{base_ref}}.",
				openPrPromptTemplate: "Open a pull request against {{base_ref}}.",
				commitPromptTemplateDefault: null,
				openPrPromptTemplateDefault: null,
			},
	);
	const getSelectedAgentId = vi.fn(
		async (_workspaceId: string, _workspacePath: string) => options.selectedAgentId ?? null,
	);
	const getClineTaskSessionService = vi.fn((_workspaceId: string) => currentClineService);
	const getOrCreateClineTaskSessionService = options.getOrCreateClineTaskSessionService
		? vi.fn(async (workspaceId: string, workspacePath: string) => {
				const service = await options.getOrCreateClineTaskSessionService!(workspaceId, workspacePath);
				currentClineService = service;
				return service;
			})
		: undefined;
	const autoStartReadyDependentTasks = options.autoStartReadyDependentTasks
		? vi.fn(options.autoStartReadyDependentTasks)
		: undefined;

	const dependencies: CreateAutoReviewReconcilerDependencies = {
		listWorkspaces: () => [
			{
				workspaceId: "ws-1",
				workspacePath: "/repo",
				terminalManager: terminal.manager,
			},
		],
		getBoard,
		mutateWorkspaceState: store.mutateWorkspaceState,
		getPromptTemplates,
		getSelectedAgentId,
		getClineTaskSessionService,
		...(getOrCreateClineTaskSessionService ? { getOrCreateClineTaskSessionService } : {}),
		...(autoStartReadyDependentTasks ? { autoStartReadyDependentTasks } : {}),
		probeTaskWorkspace,
		onBoardMutated,
		...(options.now ? { now: options.now } : {}),
		warn,
	};

	const reconciler = createAutoReviewReconciler(dependencies);

	return {
		reconciler,
		store,
		terminal,
		probeTaskWorkspace,
		getBoard,
		getPromptTemplates,
		getSelectedAgentId,
		getClineTaskSessionService,
		getOrCreateClineTaskSessionService,
		autoStartReadyDependentTasks,
		onBoardMutated,
		warn,
		setProbe(taskId: string, probe: AutoReviewTaskProbe) {
			probeResults.set(taskId, probe);
		},
		setStaleSnapshot(snapshot: RuntimeWorkspaceStateResponse | null) {
			staleSnapshot = snapshot;
		},
		async evaluate() {
			await reconciler.evaluateWorkspace("ws-1");
		},
	};
}

describe("auto-review reconciler", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("advances a review card with no browser client connected", async () => {
		const card = createCard({ id: "task-1", autoReviewEnabled: true });
		const harness = createHarness({ board: createBoard({ review: [card] }) });
		harness.setProbe(
			"task-1",
			createProbe({
				headCommit: "commit-1",
				changedFiles: 3,
				baseHeadCommit: "base-1",
				commitsMissingFromBaseRef: 0,
			}),
		);

		await harness.evaluate();

		const armed = findCardInBoard(harness.store.stored.board, "task-1");
		expect(armed?.columnId).toBe("review");
		expect(armed?.card.pendingGitAction).toEqual({
			action: "commit",
			requestedAt: expect.any(Number),
			headCommitAtRequest: "commit-1",
			baseHeadCommitAtRequest: "base-1",
			attempt: 0,
		});
		expect(harness.terminal.writeInput).toHaveBeenCalledTimes(1);
		const [promptTaskId, promptData] = harness.terminal.writeInput.mock.calls[0];
		expect(promptTaskId).toBe("task-1");
		expect(promptData?.toString("utf8")).toBe("Commit the working changes onto main.");

		// The submit keystroke follows the prompt after the paste settles.
		await vi.advanceTimersByTimeAsync(250);
		expect(harness.terminal.writeInput).toHaveBeenCalledTimes(2);
		expect(harness.terminal.writeInput.mock.calls[1]?.[1]?.toString("utf8")).toBe("\r");

		// HEAD moves and the patch lands in baseRef: the card completes.
		harness.setProbe(
			"task-1",
			createProbe({
				headCommit: "commit-2",
				changedFiles: 0,
				baseHeadCommit: "base-2",
				commitsMissingFromBaseRef: 0,
			}),
		);
		await harness.evaluate();

		const completed = findCardInBoard(harness.store.stored.board, "task-1");
		expect(completed?.columnId).toBe("trash");
		expect(completed?.card.pendingGitAction ?? null).toBeNull();
		expect(harness.onBoardMutated).toHaveBeenCalled();
	});

	it("completes an armed card from persisted state after a runtime restart", async () => {
		const armedCard = createCard({
			id: "task-1",
			autoReviewEnabled: true,
			pendingGitAction: {
				action: "commit",
				requestedAt: Date.now(),
				headCommitAtRequest: "commit-1",
				baseHeadCommitAtRequest: "base-1",
				attempt: 0,
			},
		});
		const harness = createHarness({ board: createBoard({ review: [armedCard] }) });
		harness.setProbe(
			"task-1",
			createProbe({
				headCommit: "commit-2",
				changedFiles: 0,
				baseHeadCommit: "base-2",
				commitsMissingFromBaseRef: 0,
			}),
		);

		// A fresh reconciler instance sees only the persisted arming state and
		// completes the action once the commit landed in baseRef.
		await harness.evaluate();

		const completed = findCardInBoard(harness.store.stored.board, "task-1");
		expect(completed?.columnId).toBe("trash");
		expect(completed?.card.pendingGitAction ?? null).toBeNull();
		expect(harness.terminal.writeInput).not.toHaveBeenCalled();
	});

	it("triggers linked-task auto-start with the completion's before and after boards", async () => {
		const armedCard = createArmedCard();
		const dependentCard = createCard({ id: "task-2" });
		const dependency = {
			id: "task-2-task-1",
			fromTaskId: "task-2",
			toTaskId: "task-1",
			createdAt: 0,
		};
		const autoStartReadyDependentTasks = vi.fn<
			NonNullable<CreateAutoReviewReconcilerDependencies["autoStartReadyDependentTasks"]>
		>(async () => ({
			trashedTaskIds: ["task-1"],
			readyTaskIds: ["task-2"],
			started: [{ taskId: "task-2", ok: true, movedToInProgress: true }],
			skipped: [],
		}));
		const harness = createHarness({
			board: createBoard({ review: [armedCard], backlog: [dependentCard] }, [dependency]),
			autoStartReadyDependentTasks,
		});
		harness.setProbe(
			"task-1",
			createProbe({
				headCommit: "commit-2",
				changedFiles: 0,
				baseHeadCommit: "base-2",
				commitsMissingFromBaseRef: 0,
			}),
		);

		await harness.evaluate();

		expect(autoStartReadyDependentTasks).toHaveBeenCalledTimes(1);
		const [workspaceScope, autostartInput] = autoStartReadyDependentTasks.mock.calls[0] ?? [];
		expect(workspaceScope).toEqual({ workspaceId: "ws-1", workspacePath: "/repo" });
		expect(findCardInBoard(autostartInput.previousBoard, "task-1")?.columnId).toBe("review");
		expect(findCardInBoard(autostartInput.previousBoard, "task-2")?.columnId).toBe("backlog");
		expect(findCardInBoard(autostartInput.nextBoard, "task-1")?.columnId).toBe("trash");
		expect(findCardInBoard(autostartInput.nextBoard, "task-2")?.columnId).toBe("backlog");
		expect(autostartInput.previousBoard.dependencies).toEqual([dependency]);
		expect(autostartInput.sessions).toEqual(harness.store.stored.sessions);
	});

	it("does not sweep interrupted tasks or worktrees on boot", async () => {
		const interruptedCards = [
			createCard({ id: "task-1" }),
			createCard({ id: "task-2" }),
			createCard({ id: "task-3" }),
		];
		const sessions: Record<string, RuntimeTaskSessionSummary> = {};
		for (const card of interruptedCards) {
			sessions[card.id] = { taskId: card.id, state: "interrupted" } as unknown as RuntimeTaskSessionSummary;
		}
		const harness = createHarness({
			board: createBoard({ in_progress: interruptedCards }),
			sessions,
		});
		for (const card of interruptedCards) {
			harness.setProbe(
				card.id,
				createProbe({
					headCommit: "commit-1",
					changedFiles: 2,
					baseHeadCommit: "base-1",
					commitsMissingFromBaseRef: 0,
				}),
			);
		}

		await harness.evaluate();

		const boardAfter = harness.store.stored.board;
		for (const card of interruptedCards) {
			const found = findCardInBoard(boardAfter, card.id);
			expect(found?.columnId).toBe("in_progress");
		}
		expect(harness.store.stored.sessions).toEqual(sessions);
		// Three interrupted tasks in, three worktrees out: nothing was probed,
		// stopped, restarted, trashed, or cleaned up.
		expect(harness.probeTaskWorkspace).not.toHaveBeenCalled();
		expect(harness.terminal.writeInput).not.toHaveBeenCalled();
		expect(harness.store.stored.revision).toBe(1);
	});

	it("performs zero git probes for a workspace with no auto-review candidates", async () => {
		const getOrCreateClineTaskSessionService = vi.fn(async () => createFakeClineService().service);
		const autoStartReadyDependentTasks = vi.fn<
			NonNullable<CreateAutoReviewReconcilerDependencies["autoStartReadyDependentTasks"]>
		>(async () => ({
			trashedTaskIds: [],
			readyTaskIds: [],
			started: [],
			skipped: [],
		}));
		const harness = createHarness({
			board: createBoard({
				backlog: [createCard({ id: "task-backlog" })],
				in_progress: [createCard({ id: "task-running" })],
				// Enabled=false and missing auto-review config are both non-candidates.
				review: [
					createCard({ id: "task-review-disabled", autoReviewEnabled: false }),
					createCard({ id: "task-review-default" }),
				],
			}),
			getOrCreateClineTaskSessionService,
			autoStartReadyDependentTasks,
		});
		harness.setProbe(
			"task-running",
			createProbe({
				headCommit: "commit-1",
				changedFiles: 4,
				baseHeadCommit: "base-1",
				commitsMissingFromBaseRef: 0,
			}),
		);
		harness.setProbe(
			"task-review-default",
			createProbe({
				headCommit: "commit-1",
				changedFiles: 4,
				baseHeadCommit: "base-1",
				commitsMissingFromBaseRef: 0,
			}),
		);

		await harness.evaluate();

		expect(harness.probeTaskWorkspace).not.toHaveBeenCalled();
		expect(harness.terminal.writeInput).not.toHaveBeenCalled();
		expect(harness.store.stored.revision).toBe(1);
		// The cycle does read the board (that is how candidates are found), but it
		// must not touch a richer state reader that resolves git metadata.
		expect(harness.getBoard).toHaveBeenCalledTimes(1);
		expect(harness.getBoard).toHaveBeenCalledWith("ws-1");
		// No review candidates means no session service creation, no prompt/config
		// reads and no autostart work on any of the every-5s ticks.
		expect(harness.getClineTaskSessionService).not.toHaveBeenCalled();
		expect(harness.getOrCreateClineTaskSessionService).not.toHaveBeenCalled();
		expect(harness.getPromptTemplates).not.toHaveBeenCalled();
		expect(harness.getSelectedAgentId).not.toHaveBeenCalled();
		expect(harness.autoStartReadyDependentTasks).not.toHaveBeenCalled();
	});

	it("starts exactly one git action when two evaluations race", async () => {
		const card = createCard({ id: "task-1", autoReviewEnabled: true });
		const harness = createHarness({ board: createBoard({ review: [card] }) });
		harness.setProbe(
			"task-1",
			createProbe({
				headCommit: "commit-1",
				changedFiles: 3,
				baseHeadCommit: "base-1",
				commitsMissingFromBaseRef: 0,
			}),
		);

		// Both evaluations observed the unarmed board before either persisted the
		// arming state. The compare-and-set mutation must let only one through.
		const staleSnapshot = await harness.store.getWorkspaceState();
		harness.setStaleSnapshot(staleSnapshot);

		await Promise.all([harness.reconciler.evaluateWorkspace("ws-1"), harness.reconciler.evaluateWorkspace("ws-1")]);

		expect(harness.terminal.writeInput).toHaveBeenCalledTimes(1);
		const armed = findCardInBoard(harness.store.stored.board, "task-1");
		expect(armed?.card.pendingGitAction).not.toBeNull();
		expect(armed?.card.pendingGitAction?.attempt).toBe(0);
	});

	it("delivers git actions through the native Cline session service", async () => {
		const cline = createFakeClineService();
		const card = createCard({ id: "task-1", autoReviewEnabled: true });
		const harness = createHarness({
			board: createBoard({ review: [card] }),
			selectedAgentId: "cline",
			clineService: cline.service,
		});
		harness.setProbe(
			"task-1",
			createProbe({
				headCommit: "commit-1",
				changedFiles: 3,
				baseHeadCommit: "base-1",
				commitsMissingFromBaseRef: 0,
			}),
		);

		await harness.evaluate();

		const armed = findCardInBoard(harness.store.stored.board, "task-1");
		expect(armed?.card.pendingGitAction).not.toBeNull();
		expect(cline.sendTaskSessionInput).toHaveBeenCalledTimes(1);
		expect(cline.sendTaskSessionInput).toHaveBeenCalledWith("task-1", "Commit the working changes onto main.", "act");
		// The terminal path must not be used for native Cline sessions.
		expect(harness.terminal.writeInput).not.toHaveBeenCalled();

		// Completion still works once HEAD moves and the patch lands in baseRef.
		harness.setProbe(
			"task-1",
			createProbe({
				headCommit: "commit-2",
				changedFiles: 0,
				baseHeadCommit: "base-2",
				commitsMissingFromBaseRef: 0,
			}),
		);
		await harness.evaluate();

		const completed = findCardInBoard(harness.store.stored.board, "task-1");
		expect(completed?.columnId).toBe("trash");
		expect(completed?.card.pendingGitAction ?? null).toBeNull();
	});

	it("obtains a Cline session service on startup without a browser request", async () => {
		const cline = createFakeClineService();
		let persistedSummary: RuntimeTaskSessionSummary | null = null;
		const getSummary = vi.fn(() => persistedSummary);
		const rebindPersistedTaskSession = vi.fn(async () => {
			persistedSummary = { taskId: "task-1", state: "awaiting_review" } as unknown as RuntimeTaskSessionSummary;
			return persistedSummary;
		});
		const service = {
			sendTaskSessionInput: cline.sendTaskSessionInput,
			rebindPersistedTaskSession,
			getSummary,
		} as unknown as ClineTaskSessionService;
		const card = createCard({ id: "task-1", autoReviewEnabled: true });
		const createClineService = vi.fn(async () => service);
		const harness = createHarness({
			board: createBoard({ review: [card] }),
			selectedAgentId: "cline",
			getOrCreateClineTaskSessionService: createClineService,
		});
		harness.setProbe(
			"task-1",
			createProbe({
				headCommit: "commit-1",
				changedFiles: 3,
				baseHeadCommit: "base-1",
				commitsMissingFromBaseRef: 0,
			}),
		);

		await harness.evaluate();

		expect(createClineService).toHaveBeenCalledTimes(1);
		expect(createClineService).toHaveBeenCalledWith("ws-1", "/repo");
		// The freshly created service starts empty; loading the persisted session
		// gives the card a delivery channel without starting an agent.
		expect(rebindPersistedTaskSession).toHaveBeenCalledWith("task-1");
		expect(cline.sendTaskSessionInput).toHaveBeenCalledTimes(1);
		expect(findCardInBoard(harness.store.stored.board, "task-1")?.card.pendingGitAction).not.toBeNull();
		expect(harness.warn).not.toHaveBeenCalledWith(expect.stringContaining("waiting for a native Cline session"));

		// The newly created service is reused on later ticks instead of being
		// created again.
		await harness.evaluate();
		expect(createClineService).toHaveBeenCalledTimes(1);
	});

	it("never arms a native Cline card while no Cline session exists", async () => {
		const card = createCard({ id: "task-1", autoReviewEnabled: true });
		const harness = createHarness({
			board: createBoard({ review: [card] }),
			selectedAgentId: "cline",
			// No Cline service exists for the workspace yet.
		});
		harness.setProbe(
			"task-1",
			createProbe({
				headCommit: "commit-1",
				changedFiles: 3,
				baseHeadCommit: "base-1",
				commitsMissingFromBaseRef: 0,
			}),
		);

		await harness.evaluate();

		expect(findCardInBoard(harness.store.stored.board, "task-1")?.card.pendingGitAction ?? null).toBeNull();
		expect(harness.warn).toHaveBeenCalledTimes(1);
		expect(harness.store.stored.revision).toBe(1);

		// The skip is logged once per task, not once per cycle.
		await harness.evaluate();
		expect(harness.warn).toHaveBeenCalledTimes(1);
		expect(findCardInBoard(harness.store.stored.board, "task-1")?.card.pendingGitAction ?? null).toBeNull();
	});

	it("does not arm a card while the agent is waiting on user input", async () => {
		const card = createCard({ id: "task-1", autoReviewEnabled: true });
		const harness = createHarness({ board: createBoard({ review: [card] }) });
		harness.terminal.setSummary("task-1", createUserAttentionSummary("task-1"));
		harness.setProbe(
			"task-1",
			createProbe({
				headCommit: "commit-1",
				changedFiles: 3,
				baseHeadCommit: "base-1",
				commitsMissingFromBaseRef: 0,
			}),
		);

		await harness.evaluate();

		// Working changes exist, but the agent asked a question: nothing may ship
		// until the user answers.
		expect(harness.probeTaskWorkspace).not.toHaveBeenCalled();
		expect(harness.terminal.writeInput).not.toHaveBeenCalled();
		expect(findCardInBoard(harness.store.stored.board, "task-1")?.card.pendingGitAction ?? null).toBeNull();
		expect(harness.store.stored.revision).toBe(1);

		// Once the user answers and the agent is running again, auto-review resumes.
		harness.terminal.setSummary("task-1", {
			taskId: "task-1",
			state: "running",
		} as unknown as RuntimeTaskSessionSummary);
		await harness.evaluate();

		expect(findCardInBoard(harness.store.stored.board, "task-1")?.card.pendingGitAction).not.toBeNull();
		expect(harness.terminal.writeInput).toHaveBeenCalledTimes(1);
	});

	it("does not complete an armed card while the agent is waiting on user input", async () => {
		const armedCard = createArmedCard();
		const harness = createHarness({ board: createBoard({ review: [armedCard] }) });
		harness.terminal.setSummary("task-1", createUserAttentionSummary("task-1"));
		harness.setProbe(
			"task-1",
			createProbe({
				headCommit: "commit-2",
				changedFiles: 0,
				baseHeadCommit: "base-2",
				commitsMissingFromBaseRef: 0,
			}),
		);

		await harness.evaluate();

		// HEAD moved and the patch landed, but the agent is still parked on a
		// question: keep the card in review and keep its arming state so it can
		// complete later.
		const held = findCardInBoard(harness.store.stored.board, "task-1");
		expect(held?.columnId).toBe("review");
		expect(held?.card.pendingGitAction ?? null).not.toBeNull();

		harness.terminal.setSummary("task-1", {
			taskId: "task-1",
			state: "running",
		} as unknown as RuntimeTaskSessionSummary);
		await harness.evaluate();

		expect(findCardInBoard(harness.store.stored.board, "task-1")?.columnId).toBe("trash");
	});

	it("clears a pending git action once it goes stale", async () => {
		let currentTime = 1_000_000;
		const armedCard = createArmedCard({
			pendingGitAction: {
				action: "commit",
				requestedAt: 0,
				headCommitAtRequest: "commit-1",
				baseHeadCommitAtRequest: "base-1",
				attempt: 2,
			},
		});
		const harness = createHarness({
			board: createBoard({ review: [armedCard] }),
			now: () => currentTime,
		});
		harness.setProbe(
			"task-1",
			createProbe({
				headCommit: "commit-1",
				changedFiles: 0,
				baseHeadCommit: "base-1",
				commitsMissingFromBaseRef: 0,
			}),
		);

		// Just inside the staleness window the card stays armed.
		currentTime = 14 * 60_000;
		await harness.evaluate();
		expect(findCardInBoard(harness.store.stored.board, "task-1")?.card.pendingGitAction).not.toBeNull();

		// Past the window the stale arming state is cleared so the card can re-arm.
		currentTime = 16 * 60_000;
		await harness.evaluate();
		expect(findCardInBoard(harness.store.stored.board, "task-1")?.card.pendingGitAction ?? null).toBeNull();
		expect(harness.terminal.writeInput).not.toHaveBeenCalled();
	});

	it("does not complete when the worktree HEAD moved but baseRef did not", async () => {
		const armedCard = createArmedCard();
		const harness = createHarness({ board: createBoard({ review: [armedCard] }) });
		harness.setProbe(
			"task-1",
			createProbe({
				headCommit: "commit-2",
				changedFiles: 0,
				baseHeadCommit: "base-1",
				commitsMissingFromBaseRef: 1,
			}),
		);

		await harness.evaluate();

		const held = findCardInBoard(harness.store.stored.board, "task-1");
		expect(held?.columnId).toBe("review");
		expect(held?.card.pendingGitAction ?? null).not.toBeNull();
	});

	it("does not complete when worktree and baseRef both moved but the patch is absent", async () => {
		const armedCard = createArmedCard();
		const harness = createHarness({ board: createBoard({ review: [armedCard] }) });
		harness.setProbe(
			"task-1",
			createProbe({
				headCommit: "commit-2",
				changedFiles: 0,
				baseHeadCommit: "base-2",
				commitsMissingFromBaseRef: 1,
			}),
		);

		await harness.evaluate();

		const held = findCardInBoard(harness.store.stored.board, "task-1");
		expect(held?.columnId).toBe("review");
		expect(held?.card.pendingGitAction ?? null).not.toBeNull();
	});

	it("does not satisfy completion when baseRef advanced for another task while this patch is missing", async () => {
		const armedCard = createArmedCard();
		const harness = createHarness({ board: createBoard({ review: [armedCard] }) });
		harness.setProbe(
			"task-1",
			createProbe({
				headCommit: "commit-2",
				changedFiles: 0,
				baseHeadCommit: "base-other-task",
				commitsMissingFromBaseRef: 1,
			}),
		);

		await harness.evaluate();

		const held = findCardInBoard(harness.store.stored.board, "task-1");
		expect(held?.columnId).toBe("review");
		expect(held?.card.pendingGitAction ?? null).not.toBeNull();
	});

	it("completes when both moved and git cherry reports the patch applied", async () => {
		const armedCard = createArmedCard();
		const harness = createHarness({ board: createBoard({ review: [armedCard] }) });
		harness.setProbe(
			"task-1",
			createProbe({
				headCommit: "commit-2",
				changedFiles: 0,
				baseHeadCommit: "base-2",
				commitsMissingFromBaseRef: 0,
			}),
		);

		await harness.evaluate();

		const completed = findCardInBoard(harness.store.stored.board, "task-1");
		expect(completed?.columnId).toBe("trash");
		expect(completed?.card.pendingGitAction ?? null).toBeNull();
	});

	it("re-prompts for a missing cherry-pick and completes once the patch lands", async () => {
		const armedCard = createArmedCard();
		const harness = createHarness({ board: createBoard({ review: [armedCard] }) });
		harness.setProbe(
			"task-1",
			createProbe({
				headCommit: "commit-2",
				changedFiles: 0,
				baseHeadCommit: "base-1",
				commitsMissingFromBaseRef: 1,
			}),
		);

		await harness.evaluate();

		const retried = findCardInBoard(harness.store.stored.board, "task-1");
		expect(retried?.columnId).toBe("review");
		expect(retried?.card.pendingGitAction?.attempt).toBe(1);
		expect(harness.terminal.writeInput).toHaveBeenCalledTimes(1);
		expect(harness.terminal.writeInput.mock.calls[0]?.[1]?.toString("utf8")).toBe(
			"Commit the working changes onto main.",
		);
		expect(harness.warn).toHaveBeenCalledWith(expect.stringContaining("retry 1 of 2"));

		harness.setProbe(
			"task-1",
			createProbe({
				headCommit: "commit-2",
				changedFiles: 0,
				baseHeadCommit: "base-2",
				commitsMissingFromBaseRef: 0,
			}),
		);
		await harness.evaluate();

		const completed = findCardInBoard(harness.store.stored.board, "task-1");
		expect(completed?.columnId).toBe("trash");
		expect(completed?.card.pendingGitAction ?? null).toBeNull();
	});

	it("stops retrying at the cap and leaves a commit-not-landed marker in Review", async () => {
		const armedCard = createArmedCard({
			pendingGitAction: {
				action: "commit",
				requestedAt: Date.now(),
				headCommitAtRequest: "commit-1",
				baseHeadCommitAtRequest: "base-1",
				attempt: AUTO_REVIEW_MAX_COMMIT_RETRIES,
			},
		});
		const harness = createHarness({ board: createBoard({ review: [armedCard] }) });
		harness.setProbe(
			"task-1",
			createProbe({
				headCommit: "commit-2",
				changedFiles: 3,
				baseHeadCommit: "base-1",
				commitsMissingFromBaseRef: 1,
			}),
		);

		await harness.evaluate();

		const marked = findCardInBoard(harness.store.stored.board, "task-1");
		expect(marked?.columnId).toBe("review");
		expect(marked?.card.pendingGitAction ?? null).toBeNull();
		expect(marked?.card.autoReviewNotice).toEqual({
			kind: "commit_not_landed",
			baseRef: "main",
			detectedAt: expect.any(Number),
		});
		expect(harness.warn).toHaveBeenCalledWith(expect.stringContaining('never reached "main"'));
		expect(harness.terminal.writeInput).not.toHaveBeenCalled();

		// No further prompts, even though the worktree still has changes.
		await harness.evaluate();
		expect(harness.terminal.writeInput).not.toHaveBeenCalled();
		expect(findCardInBoard(harness.store.stored.board, "task-1")?.columnId).toBe("review");
	});
});

function findCardInBoard(
	board: RuntimeBoardData,
	taskId: string,
): { card: RuntimeBoardCard; columnId: RuntimeBoardColumnId } | null {
	for (const column of board.columns) {
		const card = column.cards.find((candidate) => candidate.id === taskId);
		if (card) {
			return { card, columnId: column.id };
		}
	}
	return null;
}
