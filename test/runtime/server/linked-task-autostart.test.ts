import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import type { ClineTaskSessionService } from "../../../src/cline-sdk/cline-task-session-service";
import type {
	RuntimeBoardCard,
	RuntimeBoardData,
	RuntimeBoardDependency,
	RuntimeTaskSessionStartRequest,
	RuntimeTaskSessionSummary,
} from "../../../src/core/api-contract";
import {
	createRuntimeStartReadyDependentTasksDependencies,
	describeMoveTaskToInProgressOutcome,
	findTasksMovedFromReviewToTrash,
	type MoveTaskToInProgressOutcome,
	planReadyDependentTaskStarts,
	startReadyDependentTasks,
} from "../../../src/server/linked-task-autostart";
import type { TerminalSessionManager } from "../../../src/terminal/session-manager";
import {
	describeTaskSessionCapacityLimit,
	evaluateTaskSessionCapacity,
} from "../../../src/server/task-session-capacity";
import { loadWorkspaceState, saveWorkspaceState } from "../../../src/state/workspace-state";
import { createGitTestEnv } from "../../utilities/git-env";
import { createTempDir } from "../../utilities/temp-dir";

const PREREQUISITE_ID = "prerequisite";
const DEPENDENT_ID = "dependent";

function createCard(taskId: string): RuntimeBoardCard {
	return {
		id: taskId,
		title: `Task ${taskId}`,
		prompt: `Task ${taskId}`,
		startInPlanMode: false,
		baseRef: "main",
		createdAt: 1,
		updatedAt: 1,
	};
}

interface BoardColumns {
	backlog?: string[];
	inProgress?: string[];
	review?: string[];
	trash?: string[];
}

function createBoard(columns: BoardColumns, dependencies: RuntimeBoardDependency[] = []): RuntimeBoardData {
	return {
		columns: [
			{ id: "backlog", title: "Backlog", cards: (columns.backlog ?? []).map(createCard) },
			{ id: "in_progress", title: "In Progress", cards: (columns.inProgress ?? []).map(createCard) },
			{ id: "review", title: "Review", cards: (columns.review ?? []).map(createCard) },
			{ id: "trash", title: "Done", cards: (columns.trash ?? []).map(createCard) },
		],
		dependencies,
	};
}

function createDependency(fromTaskId: string, toTaskId: string): RuntimeBoardDependency {
	return {
		id: `${fromTaskId}-${toTaskId}`,
		fromTaskId,
		toTaskId,
		createdAt: 1,
	};
}

function createRunningSummary(taskId: string): RuntimeTaskSessionSummary {
	return {
		taskId,
		state: "running",
		agentId: "claude",
		workspacePath: `/tmp/${taskId}`,
		pid: 1234,
		startedAt: 1,
		updatedAt: 1,
		lastOutputAt: 1,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
	};
}

describe("findTasksMovedFromReviewToTrash", () => {
	it("detects only review -> trash transitions", () => {
		const previousBoard = createBoard({
			review: ["reviewed", "still-reviewed"],
			backlog: ["from-backlog"],
			trash: ["already-done"],
		});
		const nextBoard = createBoard({
			trash: ["reviewed", "from-backlog", "already-done"],
			review: ["still-reviewed"],
		});

		expect(findTasksMovedFromReviewToTrash(previousBoard, nextBoard)).toEqual(["reviewed"]);
	});

	it("treats reorders, drags between other columns and unrelated saves as no transition", () => {
		const previousBoard = createBoard({ backlog: ["task-a"], review: ["task-b"] }, [
			createDependency("task-a", "task-b"),
		]);
		const reorderedBoard = createBoard({ review: ["task-b"], backlog: ["task-a"] }, [
			createDependency("task-a", "task-b"),
		]);
		const movedToProgressBoard = createBoard({ backlog: ["task-b"], inProgress: ["task-a"] }, [
			createDependency("task-a", "task-b"),
		]);

		expect(findTasksMovedFromReviewToTrash(previousBoard, reorderedBoard)).toEqual([]);
		expect(findTasksMovedFromReviewToTrash(previousBoard, movedToProgressBoard)).toEqual([]);
	});
});

describe("planReadyDependentTaskStarts", () => {
	const dependency = createDependency(DEPENDENT_ID, PREREQUISITE_ID);

	it("plans the backlog dependent of a task that moved from review to trash", () => {
		const planned = planReadyDependentTaskStarts({
			previousBoard: createBoard({ review: [PREREQUISITE_ID], backlog: [DEPENDENT_ID] }, [dependency]),
			nextBoard: createBoard({ trash: [PREREQUISITE_ID], backlog: [DEPENDENT_ID] }, [dependency]),
		});

		expect(planned.trashedTaskIds).toEqual([PREREQUISITE_ID]);
		expect(planned.readyTaskIds).toEqual([DEPENDENT_ID]);
		expect(planned.skipped).toEqual([]);
	});

	it("never plans a dependent that the same save moved out of backlog", () => {
		const planned = planReadyDependentTaskStarts({
			previousBoard: createBoard({ review: [PREREQUISITE_ID], backlog: [DEPENDENT_ID] }, [dependency]),
			nextBoard: createBoard({ trash: [PREREQUISITE_ID], inProgress: [DEPENDENT_ID] }, [dependency]),
		});

		expect(planned.readyTaskIds).toEqual([]);
		expect(planned.skipped).toEqual([expect.objectContaining({ taskId: DEPENDENT_ID, reason: "not_backlog" })]);
	});

	it("does not plan dependents when the prerequisite left backlog instead of review", () => {
		const planned = planReadyDependentTaskStarts({
			previousBoard: createBoard({ backlog: [PREREQUISITE_ID, DEPENDENT_ID] }, [dependency]),
			nextBoard: createBoard({ trash: [PREREQUISITE_ID], backlog: [DEPENDENT_ID] }, [dependency]),
		});

		expect(planned.trashedTaskIds).toEqual([]);
		expect(planned.readyTaskIds).toEqual([]);
	});

	it("skips a dependent whose session is already running", () => {
		const planned = planReadyDependentTaskStarts({
			previousBoard: createBoard({ review: [PREREQUISITE_ID], backlog: [DEPENDENT_ID] }, [dependency]),
			nextBoard: createBoard({ trash: [PREREQUISITE_ID], backlog: [DEPENDENT_ID] }, [dependency]),
			sessions: { [DEPENDENT_ID]: createRunningSummary(DEPENDENT_ID) },
		});

		expect(planned.readyTaskIds).toEqual([]);
		expect(planned.skipped).toEqual([expect.objectContaining({ taskId: DEPENDENT_ID, reason: "session_running" })]);
	});

	it("skips a dependent that another in-flight save is already starting", () => {
		const planned = planReadyDependentTaskStarts({
			previousBoard: createBoard({ review: [PREREQUISITE_ID], backlog: [DEPENDENT_ID] }, [dependency]),
			nextBoard: createBoard({ trash: [PREREQUISITE_ID], backlog: [DEPENDENT_ID] }, [dependency]),
			inFlightTaskIds: new Set([DEPENDENT_ID]),
		});

		expect(planned.readyTaskIds).toEqual([]);
		expect(planned.skipped).toEqual([expect.objectContaining({ taskId: DEPENDENT_ID, reason: "already_starting" })]);
	});

	it("deduplicates a dependent that several trashed prerequisites unblock", () => {
		const planned = planReadyDependentTaskStarts({
			previousBoard: createBoard({ review: ["first", "second"], backlog: [DEPENDENT_ID] }, [
				createDependency(DEPENDENT_ID, "first"),
				createDependency(DEPENDENT_ID, "second"),
			]),
			nextBoard: createBoard({ trash: ["first", "second"], backlog: [DEPENDENT_ID] }),
		});

		expect(planned.trashedTaskIds).toEqual(["first", "second"]);
		expect(planned.readyTaskIds).toEqual([DEPENDENT_ID]);
	});
});

describe("describeMoveTaskToInProgressOutcome", () => {
	it("logs every branch, warning only when the card contradicts its session", () => {
		const cases: Array<[MoveTaskToInProgressOutcome, "info" | "warn"]> = [
			[{ kind: "moved" }, "info"],
			[{ kind: "already_in_progress", columnId: "in_progress" }, "info"],
			[{ kind: "not_in_backlog", columnId: "review" }, "warn"],
			[{ kind: "missing_card" }, "warn"],
			[{ kind: "move_failed", columnId: "backlog" }, "warn"],
		];

		for (const [outcome, level] of cases) {
			const line = describeMoveTaskToInProgressOutcome(DEPENDENT_ID, outcome);
			expect(line.level).toBe(level);
			// Never silent: the task id is always in the message.
			expect(line.message).toContain(DEPENDENT_ID);
		}
	});

	it("names the column the card was actually in", () => {
		expect(
			describeMoveTaskToInProgressOutcome(DEPENDENT_ID, { kind: "not_in_backlog", columnId: "review" }).message,
		).toContain("Review");
		expect(
			describeMoveTaskToInProgressOutcome(DEPENDENT_ID, { kind: "move_failed", columnId: "backlog" }).message,
		).toContain("Backlog");
	});

	it("says so when the card was already in in_progress", () => {
		expect(
			describeMoveTaskToInProgressOutcome(DEPENDENT_ID, {
				kind: "already_in_progress",
				columnId: "in_progress",
			}).message,
		).toContain("already in In Progress");
	});
});

interface WorkspaceFixture {
	workspaceId: string;
	workspacePath: string;
}

function initGitRepository(path: string): void {
	const init = spawnSync("git", ["init"], {
		cwd: path,
		stdio: "ignore",
		env: createGitTestEnv(),
	});
	if (init.status !== 0) {
		throw new Error(`Failed to initialize git repository at ${path}`);
	}
}

async function withWorkspace(run: (fixture: WorkspaceFixture) => Promise<void>): Promise<void> {
	const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-linked-autostart-");
	const { path: sandboxRoot, cleanup: cleanupSandbox } = createTempDir("kanban-linked-autostart-");
	const previousHome = process.env.HOME;
	const previousUserProfile = process.env.USERPROFILE;
	process.env.HOME = tempHome;
	process.env.USERPROFILE = tempHome;
	try {
		const workspacePath = join(sandboxRoot, "project");
		mkdirSync(workspacePath, { recursive: true });
		initGitRepository(workspacePath);
		const initial = await loadWorkspaceState(workspacePath);
		await saveWorkspaceState(workspacePath, {
			board: createBoard({ review: [PREREQUISITE_ID], backlog: [DEPENDENT_ID] }, [
				createDependency(DEPENDENT_ID, PREREQUISITE_ID),
			]),
			sessions: {},
			expectedRevision: initial.revision,
		});
		await run({
			workspaceId: `workspace-${Date.now()}-${Math.random().toString(36).slice(2)}`,
			workspacePath,
		});
	} finally {
		if (previousHome === undefined) {
			delete process.env.HOME;
		} else {
			process.env.HOME = previousHome;
		}
		if (previousUserProfile === undefined) {
			delete process.env.USERPROFILE;
		} else {
			process.env.USERPROFILE = previousUserProfile;
		}
		cleanupSandbox();
		cleanupHome();
	}
}

describe("createRuntimeStartReadyDependentTasksDependencies", () => {
	it("shares the runtime log sinks and live-session probe with both autostart callers", async () => {
		const log = vi.fn();
		const warn = vi.fn();
		const getSummary = vi.fn(() => null);
		const clineSummary = vi.fn(() => ({ state: "running" }));
		const clineService = { getSummary: clineSummary } as unknown as ClineTaskSessionService;
		const deps = createRuntimeStartReadyDependentTasksDependencies({
			getScopedTerminalManager: vi.fn(async () => ({ getSummary }) as unknown as TerminalSessionManager),
			getScopedClineTaskSessionService: vi.fn(),
			loadScopedRuntimeConfig: vi.fn(),
			listRunningTaskSessionIds: () => [],
			getExistingClineTaskSessionService: () => clineService,
			log,
			warn,
		});

		expect(deps.log).toBe(log);
		expect(deps.warn).toBe(warn);
		await expect(
			deps.isTaskSessionRunning?.({ workspaceId: "ws", workspacePath: "/repo" }, DEPENDENT_ID),
		).resolves.toBe(true);
		expect(getSummary).toHaveBeenCalledWith(DEPENDENT_ID);
		expect(clineSummary).toHaveBeenCalledWith(DEPENDENT_ID);
	});
});

describe("startReadyDependentTasks", () => {
	it("prepends the harness handoff note to the kickoff prompt", async () => {
		await withWorkspace(async ({ workspaceId, workspacePath }) => {
			const startTaskSession = vi.fn(async (_scope, request: RuntimeTaskSessionStartRequest) => ({
				ok: true as const,
				summary: createRunningSummary(request.taskId),
			}));
			await startReadyDependentTasks(
				{ startTaskSession },
				{
					workspaceScope: { workspaceId, workspacePath },
					previousBoard: createBoard({ review: [PREREQUISITE_ID], backlog: [DEPENDENT_ID] }, [
						createDependency(DEPENDENT_ID, PREREQUISITE_ID),
					]),
					nextBoard: createBoard({ trash: [PREREQUISITE_ID], backlog: [DEPENDENT_ID] }, [
						createDependency(DEPENDENT_ID, PREREQUISITE_ID),
					]),
				},
			);

			const request = startTaskSession.mock.calls[0]?.[1];
			if (!request) {
				throw new Error("Expected the dependent to be started.");
			}
			expect(request.prompt).toBe(
				[
					"Kanban handoff context (harness note, not from the user):",
					`- This task is linked after ${PREREQUISITE_ID} "Task ${PREREQUISITE_ID}", which completed and was moved to done.`,
					"- No commit for the prerequisite was found on main; its changes may not be present in this worktree.",
					"",
					`Task ${DEPENDENT_ID}`,
				].join("\n"),
			);

			// The stored card prompt is never rewritten.
			const state = await loadWorkspaceState(workspacePath);
			const dependentCard = state.board.columns
				.flatMap((column) => column.cards)
				.find((card) => card.id === DEPENDENT_ID);
			expect(dependentCard?.prompt).toBe(`Task ${DEPENDENT_ID}`);
		});
	});

	it("skips the note when the handoff context setting is disabled", async () => {
		await withWorkspace(async ({ workspaceId, workspacePath }) => {
			const startTaskSession = vi.fn(async (_scope, request: { taskId: string }) => ({
				ok: true as const,
				summary: createRunningSummary(request.taskId),
			}));
			await startReadyDependentTasks(
				{
					startTaskSession,
					loadAutomationGates: () => ({
						dependencyHandoffContextEnabled: false,
						linkedTaskAutostartEnabled: true,
					}),
				},
				{
					workspaceScope: { workspaceId, workspacePath },
					previousBoard: createBoard({ review: [PREREQUISITE_ID], backlog: [DEPENDENT_ID] }, [
						createDependency(DEPENDENT_ID, PREREQUISITE_ID),
					]),
					nextBoard: createBoard({ trash: [PREREQUISITE_ID], backlog: [DEPENDENT_ID] }, [
						createDependency(DEPENDENT_ID, PREREQUISITE_ID),
					]),
				},
			);

			expect(startTaskSession).toHaveBeenCalledWith(
				expect.objectContaining({ workspaceId }),
				expect.objectContaining({ taskId: DEPENDENT_ID, prompt: `Task ${DEPENDENT_ID}` }),
			);
		});
	});

	it("starts the dependent once and moves it to in_progress", async () => {
		await withWorkspace(async ({ workspaceId, workspacePath }) => {
			const startTaskSession = vi.fn(async (_scope, request: { taskId: string }) => ({
				ok: true as const,
				summary: createRunningSummary(request.taskId),
			}));
			const result = await startReadyDependentTasks(
				{ startTaskSession },
				{
					workspaceScope: { workspaceId, workspacePath },
					previousBoard: createBoard({ review: [PREREQUISITE_ID], backlog: [DEPENDENT_ID] }, [
						createDependency(DEPENDENT_ID, PREREQUISITE_ID),
					]),
					nextBoard: createBoard({ trash: [PREREQUISITE_ID], backlog: [DEPENDENT_ID] }, [
						createDependency(DEPENDENT_ID, PREREQUISITE_ID),
					]),
				},
			);

			expect(result.trashedTaskIds).toEqual([PREREQUISITE_ID]);
			expect(result.readyTaskIds).toEqual([DEPENDENT_ID]);
			expect(result.started).toEqual([
				expect.objectContaining({ taskId: DEPENDENT_ID, ok: true, movedToInProgress: true }),
			]);
			expect(startTaskSession).toHaveBeenCalledTimes(1);
			expect(startTaskSession).toHaveBeenCalledWith(
				expect.objectContaining({ workspaceId }),
				expect.objectContaining({
					taskId: DEPENDENT_ID,
					prompt: expect.stringContaining(`Task ${DEPENDENT_ID}`),
				}),
			);

			const state = await loadWorkspaceState(workspacePath);
			expect(state.board.columns.find((column) => column.id === "in_progress")?.cards[0]?.id).toBe(DEPENDENT_ID);
		});
	});

	it("reports when the auto-start finds its card already in in_progress", async () => {
		// The card moved between planning and the persisted write (another writer
		// won the race). The old implementation returned quietly; the auto-start must
		// say which branch it took instead.
		await withWorkspace(async ({ workspaceId, workspacePath }) => {
			const persistedBefore = await loadWorkspaceState(workspacePath);
			await saveWorkspaceState(workspacePath, {
				board: createBoard({ review: [PREREQUISITE_ID], inProgress: [DEPENDENT_ID] }),
				sessions: {},
				expectedRevision: persistedBefore.revision,
			});
			const startTaskSession = vi.fn(async (_scope, request: { taskId: string }) => ({
				ok: true as const,
				summary: createRunningSummary(request.taskId),
			}));
			const log = vi.fn();
			const warn = vi.fn();
			const result = await startReadyDependentTasks(
				{
					startTaskSession,
					log,
					warn,
					loadAutomationGates: () => ({
						dependencyHandoffContextEnabled: false,
						linkedTaskAutostartEnabled: true,
					}),
				},
				{
					workspaceScope: { workspaceId, workspacePath },
					previousBoard: createBoard({ review: [PREREQUISITE_ID], backlog: [DEPENDENT_ID] }, [
						createDependency(DEPENDENT_ID, PREREQUISITE_ID),
					]),
					nextBoard: createBoard({ trash: [PREREQUISITE_ID], backlog: [DEPENDENT_ID] }, [
						createDependency(DEPENDENT_ID, PREREQUISITE_ID),
					]),
				},
			);

			expect(result.started).toEqual([
				expect.objectContaining({ taskId: DEPENDENT_ID, ok: true, movedToInProgress: false }),
			]);
			expect(log).toHaveBeenCalledWith(expect.stringContaining("already in In Progress"));
			expect(warn).not.toHaveBeenCalled();
		});
	});

	it("warns instead of silently leaving a started card in the wrong column", async () => {
		// A review card with a just-started session is a contradiction. Nothing is
		// moved here, but the line names the column so the disagreement is visible.
		await withWorkspace(async ({ workspaceId, workspacePath }) => {
			const persistedBefore = await loadWorkspaceState(workspacePath);
			await saveWorkspaceState(workspacePath, {
				board: createBoard({ review: [PREREQUISITE_ID, DEPENDENT_ID] }),
				sessions: {},
				expectedRevision: persistedBefore.revision,
			});
			const startTaskSession = vi.fn(async (_scope, request: { taskId: string }) => ({
				ok: true as const,
				summary: createRunningSummary(request.taskId),
			}));
			const warn = vi.fn();
			const result = await startReadyDependentTasks(
				{
					startTaskSession,
					warn,
					loadAutomationGates: () => ({
						dependencyHandoffContextEnabled: false,
						linkedTaskAutostartEnabled: true,
					}),
				},
				{
					workspaceScope: { workspaceId, workspacePath },
					previousBoard: createBoard({ review: [PREREQUISITE_ID], backlog: [DEPENDENT_ID] }, [
						createDependency(DEPENDENT_ID, PREREQUISITE_ID),
					]),
					nextBoard: createBoard({ trash: [PREREQUISITE_ID], backlog: [DEPENDENT_ID] }, [
						createDependency(DEPENDENT_ID, PREREQUISITE_ID),
					]),
				},
			);

			expect(result.started).toEqual([
				expect.objectContaining({ taskId: DEPENDENT_ID, ok: true, movedToInProgress: false }),
			]);
			expect(warn).toHaveBeenCalledWith(expect.stringContaining("in Review instead of Backlog"));
		});
	});

	it("guards concurrent saves with a per-task in-flight set", async () => {
		await withWorkspace(async ({ workspaceId, workspacePath }) => {
			let releaseStart: () => void = () => {};
			const startGate = new Promise<void>((resolve) => {
				releaseStart = () => {
					resolve();
				};
			});
			const startTaskSession = vi.fn(async (_scope, request: { taskId: string }) => {
				await startGate;
				return {
					ok: true as const,
					summary: createRunningSummary(request.taskId),
				};
			});
			const input = {
				workspaceScope: { workspaceId, workspacePath },
				previousBoard: createBoard({ review: [PREREQUISITE_ID], backlog: [DEPENDENT_ID] }, [
					createDependency(DEPENDENT_ID, PREREQUISITE_ID),
				]),
				nextBoard: createBoard({ trash: [PREREQUISITE_ID], backlog: [DEPENDENT_ID] }, [
					createDependency(DEPENDENT_ID, PREREQUISITE_ID),
				]),
			};
			// The handoff note is covered separately; disable it here so this test
			// only exercises the in-flight guard and stays off the config file.
			const deps = {
				startTaskSession,
				loadAutomationGates: () => ({ dependencyHandoffContextEnabled: false, linkedTaskAutostartEnabled: true }),
			};

			const first = startReadyDependentTasks(deps, input);
			const second = await startReadyDependentTasks(deps, input);

			expect(startTaskSession).toHaveBeenCalledTimes(1);
			expect(second.started).toEqual([]);
			expect(second.skipped).toEqual([
				expect.objectContaining({ taskId: DEPENDENT_ID, reason: "already_starting" }),
			]);

			releaseStart();
			const firstResult = await first;
			expect(firstResult.started).toEqual([expect.objectContaining({ taskId: DEPENDENT_ID, ok: true })]);
		});
	});

	it("does not double-start when a save and the reconciler observe the same completion", async () => {
		await withWorkspace(async ({ workspaceId, workspacePath }) => {
			let releaseSessionProbe: () => void = () => {};
			const sessionProbeGate = new Promise<void>((resolve) => {
				releaseSessionProbe = () => {
					resolve();
				};
			});
			const isTaskSessionRunning = vi.fn(async () => {
				await sessionProbeGate;
				return false;
			});
			const startTaskSession = vi.fn(async (_scope: unknown, request: { taskId: string }) => ({
				ok: true as const,
				summary: createRunningSummary(request.taskId),
			}));
			const input = {
				workspaceScope: { workspaceId, workspacePath },
				previousBoard: createBoard({ review: [PREREQUISITE_ID], backlog: [DEPENDENT_ID] }, [
					createDependency(DEPENDENT_ID, PREREQUISITE_ID),
				]),
				nextBoard: createBoard({ trash: [PREREQUISITE_ID], backlog: [DEPENDENT_ID] }, [
					createDependency(DEPENDENT_ID, PREREQUISITE_ID),
				]),
			};
			const deps = {
				startTaskSession,
				isTaskSessionRunning,
				loadAutomationGates: () => ({ dependencyHandoffContextEnabled: false, linkedTaskAutostartEnabled: true }),
			};

			// Both callers plan the same dependent before either has reserved it as
			// in flight, then both meet the asynchronous live-session probe.
			const saveStateStart = startReadyDependentTasks(deps, input);
			const reconcilerStart = startReadyDependentTasks(deps, input);
			for (let index = 0; index < 8; index += 1) {
				await Promise.resolve();
			}
			releaseSessionProbe();
			const [saveResult, reconcilerResult] = await Promise.all([saveStateStart, reconcilerStart]);

			expect(startTaskSession).toHaveBeenCalledTimes(1);
			expect([...saveResult.started, ...reconcilerResult.started]).toHaveLength(1);
			expect([...saveResult.skipped, ...reconcilerResult.skipped]).toContainEqual(
				expect.objectContaining({ taskId: DEPENDENT_ID, reason: "already_starting" }),
			);
		});
	});

	it("defers at the global session cap instead of failing, leaving the dependent in backlog", async () => {
		await withWorkspace(async ({ workspaceId, workspacePath }) => {
			// Mirrors what `startWorkspaceTaskSession` does at the cap: refuse with
			// the structured occupancy rather than starting anything.
			const startTaskSession = vi.fn(async (_scope, request: RuntimeTaskSessionStartRequest) => {
				const evaluation = evaluateTaskSessionCapacity({
					runningSessionIds: ["occupying-task"],
					requestedTaskId: request.taskId,
					limit: 1,
				});
				const capacity = {
					running: evaluation.runningTaskIds,
					limit: evaluation.limit,
				};
				return {
					ok: false as const,
					summary: null,
					error: describeTaskSessionCapacityLimit(capacity),
					capacity,
				};
			});
			const warn = vi.fn();
			const result = await startReadyDependentTasks(
				{
					startTaskSession,
					warn,
					loadAutomationGates: () => ({
						dependencyHandoffContextEnabled: false,
						linkedTaskAutostartEnabled: true,
					}),
				},
				{
					workspaceScope: { workspaceId, workspacePath },
					previousBoard: createBoard({ review: [PREREQUISITE_ID], backlog: [DEPENDENT_ID] }, [
						createDependency(DEPENDENT_ID, PREREQUISITE_ID),
					]),
					nextBoard: createBoard({ trash: [PREREQUISITE_ID], backlog: [DEPENDENT_ID] }, [
						createDependency(DEPENDENT_ID, PREREQUISITE_ID),
					]),
				},
			);

			// Deferral, not a failure: nothing is reported as started and the
			// reason is explicit.
			expect(result.started).toEqual([]);
			expect(result.skipped).toEqual([
				expect.objectContaining({
					taskId: DEPENDENT_ID,
					reason: "session_capacity",
					message: expect.stringContaining("stays in backlog"),
				}),
			]);
			expect(warn).toHaveBeenCalledWith(expect.stringContaining("occupying-task"));

			// No session was created and the card never left backlog, so the
			// prerequisite transition is not half-applied either.
			expect(startTaskSession).toHaveBeenCalledTimes(1);
			const state = await loadWorkspaceState(workspacePath);
			const dependentCard = state.board.columns
				.flatMap((column) => column.cards)
				.find((card) => card.id === DEPENDENT_ID);
			expect(dependentCard).toBeDefined();
			expect(state.board.columns.find((column) => column.id === "backlog")?.cards).toEqual([
				expect.objectContaining({ id: DEPENDENT_ID }),
			]);
			expect(state.sessions[DEPENDENT_ID]).toBeUndefined();
		});
	});

	it("leaves the dependent in backlog when linked-task auto-start is turned off", async () => {
		await withWorkspace(async ({ workspaceId, workspacePath }) => {
			const startTaskSession = vi.fn(async (_scope, request: { taskId: string }) => ({
				ok: true as const,
				summary: createRunningSummary(request.taskId),
			}));
			const warn = vi.fn();
			const result = await startReadyDependentTasks(
				{
					startTaskSession,
					warn,
					loadAutomationGates: () => ({
						dependencyHandoffContextEnabled: true,
						linkedTaskAutostartEnabled: false,
					}),
				},
				{
					workspaceScope: { workspaceId, workspacePath },
					previousBoard: createBoard({ review: [PREREQUISITE_ID], backlog: [DEPENDENT_ID] }, [
						createDependency(DEPENDENT_ID, PREREQUISITE_ID),
					]),
					nextBoard: createBoard({ trash: [PREREQUISITE_ID], backlog: [DEPENDENT_ID] }, [
						createDependency(DEPENDENT_ID, PREREQUISITE_ID),
					]),
				},
			);

			expect(startTaskSession).not.toHaveBeenCalled();
			expect(result.started).toEqual([]);
			expect(result.skipped).toEqual([
				expect.objectContaining({ taskId: DEPENDENT_ID, reason: "autostart_disabled" }),
			]);
			expect(warn).toHaveBeenCalledWith(expect.stringContaining("turned off"));

			const state = await loadWorkspaceState(workspacePath);
			expect(state.board.columns.find((column) => column.id === "backlog")?.cards).toEqual([
				expect.objectContaining({ id: DEPENDENT_ID }),
			]);
		});
	});
});
