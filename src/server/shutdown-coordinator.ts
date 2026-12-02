import type {
	RuntimeBoardColumnId,
	RuntimeBoardData,
	RuntimeTaskSessionSummary,
	RuntimeWorkspaceStateResponse,
} from "../core/api-contract";
import { createTaskSessionInterruption, describeInterruptedTaskForLog } from "../core/task-interruption";
import { listWorkspaceIndexEntries, loadWorkspaceState, saveWorkspaceState } from "../state/workspace-state";
import type { TerminalSessionManager } from "../terminal/session-manager";
import { getTaskWorktreePresence, removeTaskWorktreeSetupLock } from "../workspace/task-worktree";
import type { WorkspaceRegistry } from "./workspace-registry";

export interface RuntimeShutdownCoordinatorDependencies {
	workspaceRegistry: Pick<WorkspaceRegistry, "listManagedWorkspaces">;
	/** Informational line, one per session interrupted by this shutdown. */
	log?: (message: string) => void;
	warn: (message: string) => void;
	closeRuntimeServer: () => Promise<void>;
	skipSessionCleanup?: boolean;
}

const BOARD_COLUMN_LABEL: Record<RuntimeBoardColumnId, string> = {
	backlog: "Backlog",
	in_progress: "In Progress",
	review: "Review",
	trash: "Done",
};

function resolveBoardColumnLabel(board: RuntimeBoardData, taskId: string): string {
	for (const column of board.columns) {
		if (column.cards.some((card) => card.id === taskId)) {
			return BOARD_COLUMN_LABEL[column.id] ?? column.title;
		}
	}
	return "its column";
}

/**
 * Persist `interrupted` for sessions that were still running when this process
 * began shutting down.
 *
 * Shutdown used to move those cards to Done and delete their worktrees, which
 * is the same data loss as startup reconciliation: a restart in the middle of a
 * commit turn destroyed work that had never reached the base ref. The board is
 * now left alone and the worktree is kept; Done is only reached by the user or
 * by the evidence-based auto-review completion rule.
 */
async function persistInterruptedSessions(
	workspacePath: string,
	interruptedTaskIds: string[],
	options?: {
		workspaceState?: RuntimeWorkspaceStateResponse;
		resolveSummary?: (taskId: string) => RuntimeTaskSessionSummary | null;
		log?: (message: string) => void;
	},
): Promise<void> {
	if (interruptedTaskIds.length === 0) {
		return;
	}
	const workspaceState = options?.workspaceState ?? (await loadWorkspaceState(workspacePath));
	const interruptedAt = Date.now();
	const nextSessions = {
		...workspaceState.sessions,
	};
	for (const taskId of interruptedTaskIds) {
		const summary = options?.resolveSummary?.(taskId) ?? workspaceState.sessions[taskId] ?? null;
		if (!summary) {
			continue;
		}
		// The live manager summary already flipped to `interrupted` when the PTY
		// was stopped, so prefer the persisted state for `previousState`.
		const previousState = workspaceState.sessions[taskId]?.state === "running" ? "running" : summary.state;
		const presence = await getTaskWorktreePresence({
			repoPath: workspacePath,
			taskId,
		}).catch(() => null);
		const worktree = presence ? { path: presence.path, retained: presence.exists } : null;
		const interruption = createTaskSessionInterruption({
			cause: "runtime_shutdown",
			previousState,
			worktreeRetained: worktree?.retained ?? false,
			interruptedAt,
		});
		nextSessions[taskId] = {
			...summary,
			state: "interrupted",
			reviewReason: "interrupted",
			pid: null,
			updatedAt: interruptedAt,
			interruption,
		};
		options?.log?.(
			describeInterruptedTaskForLog({
				taskId,
				agentId: summary.agentId,
				interruption,
				worktree,
				columnLabel: resolveBoardColumnLabel(workspaceState.board, taskId),
			}),
		);
	}
	await saveWorkspaceState(workspacePath, {
		// Untouched on purpose: the card stays in the column it was in, so the
		// user finds it where they left it after the restart.
		board: workspaceState.board,
		sessions: nextSessions,
	});
}

async function cleanupTaskWorktreeSetupLocks(
	repoPaths: Iterable<string>,
	warn: (message: string) => void,
): Promise<void> {
	await Promise.all(
		Array.from(new Set(repoPaths)).map(async (repoPath) => {
			try {
				await removeTaskWorktreeSetupLock(repoPath);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				warn(`Could not remove task worktree setup lock for ${repoPath} during shutdown cleanup. ${message}`);
			}
		}),
	);
}

/**
 * Only a genuinely running turn is interrupted by shutdown.
 *
 * `awaiting_review` is an at-rest state: stopping the process does not
 * invalidate it, and flipping it to `interrupted` would throw away the review
 * reason the UI uses (waiting for input, error, exit).
 */
function shouldInterruptSessionOnShutdown(summary: RuntimeTaskSessionSummary): boolean {
	return summary.state === "running";
}

function collectPersistedRunningTaskIds(workspaceState: RuntimeWorkspaceStateResponse): string[] {
	return Object.entries(workspaceState.sessions)
		.filter(([, summary]) => shouldInterruptSessionOnShutdown(summary))
		.map(([taskId]) => taskId);
}

function collectShutdownInterruptedTaskIds(input: {
	liveInterruptedSummaries: RuntimeTaskSessionSummary[];
	terminalManager: TerminalSessionManager;
	workspaceState: RuntimeWorkspaceStateResponse;
}): string[] {
	const taskIds = new Set(
		input.liveInterruptedSummaries.filter(shouldInterruptSessionOnShutdown).map((summary) => summary.taskId),
	);
	for (const summary of input.terminalManager.listSummaries()) {
		if (shouldInterruptSessionOnShutdown(summary)) {
			taskIds.add(summary.taskId);
		}
	}
	// Sessions persisted as running have no live owner either; a workspace this
	// process never loaded has no terminal manager to ask, and nothing else will
	// reconcile those summaries.
	for (const taskId of collectPersistedRunningTaskIds(input.workspaceState)) {
		taskIds.add(taskId);
	}
	return Array.from(taskIds);
}

export async function shutdownRuntimeServer(deps: RuntimeShutdownCoordinatorDependencies): Promise<void> {
	if (deps.skipSessionCleanup) {
		await deps.closeRuntimeServer();
		return;
	}

	const interruptedByWorkspace: Array<{
		workspacePath: string;
		interruptedTaskIds: string[];
		workspaceState?: RuntimeWorkspaceStateResponse;
		resolveSummary?: (taskId: string) => RuntimeTaskSessionSummary | null;
	}> = [];
	const managedWorkspacePaths = new Set<string>();

	for (const { workspacePath, terminalManager } of deps.workspaceRegistry.listManagedWorkspaces()) {
		const liveInterruptedSummaries = terminalManager.markInterruptedAndStopAll();
		if (!workspacePath) {
			continue;
		}
		managedWorkspacePaths.add(workspacePath);
		try {
			const workspaceState = await loadWorkspaceState(workspacePath);
			interruptedByWorkspace.push({
				workspacePath,
				interruptedTaskIds: collectShutdownInterruptedTaskIds({
					liveInterruptedSummaries,
					terminalManager,
					workspaceState,
				}),
				workspaceState,
				resolveSummary: (taskId) => terminalManager.getSummary(taskId),
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			deps.warn(`Could not load workspace state for ${workspacePath} during shutdown cleanup. ${message}`);
		}
	}

	const indexedWorkspaces = await listWorkspaceIndexEntries();
	for (const workspace of indexedWorkspaces) {
		if (managedWorkspacePaths.has(workspace.repoPath)) {
			continue;
		}
		try {
			const workspaceState = await loadWorkspaceState(workspace.repoPath);
			const interruptedTaskIds = collectPersistedRunningTaskIds(workspaceState);
			if (interruptedTaskIds.length === 0) {
				continue;
			}
			interruptedByWorkspace.push({
				workspacePath: workspace.repoPath,
				interruptedTaskIds,
				workspaceState,
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			deps.warn(`Could not load workspace state for ${workspace.repoPath} during shutdown cleanup. ${message}`);
		}
	}

	await Promise.all(
		interruptedByWorkspace.map(async (workspace) =>
			// No worktree cleanup: interrupted work may be the only copy, and the
			// user's explicit move to Done keeps its existing patch-capture flow.
			persistInterruptedSessions(workspace.workspacePath, workspace.interruptedTaskIds, {
				workspaceState: workspace.workspaceState,
				resolveSummary: workspace.resolveSummary,
				log: deps.log,
			}),
		),
	);

	await deps.closeRuntimeServer();

	await cleanupTaskWorktreeSetupLocks(
		[...managedWorkspacePaths, ...indexedWorkspaces.map((workspace) => workspace.repoPath)],
		deps.warn,
	);
}
