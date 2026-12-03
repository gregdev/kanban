// Browser-side helpers for worktrees kept by `keepTaskWorktreesOnDone`.
//
// Removal always goes through the runtime's workspace API, which reuses the
// same `deleteTaskWorktree` helper as the normal Done cleanup. Keeping the
// tRPC details here lets the card action and the settings section share one
// call shape (including the "remove a dirty worktree anyway" confirmation).
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type {
	RuntimeRetainedTaskWorktreesCleanupRequest,
	RuntimeRetainedTaskWorktreesCleanupResponse,
	RuntimeRetainedTaskWorktreesResponse,
	RuntimeWorktreeDeleteResponse,
} from "@/runtime/types";

export async function fetchRetainedTaskWorktrees(
	workspaceId: string | null,
): Promise<RuntimeRetainedTaskWorktreesResponse["worktrees"]> {
	if (!workspaceId) {
		return [];
	}
	const response = await getRuntimeTrpcClient(workspaceId).workspace.listRetainedWorktrees.query();
	return response.worktrees;
}

export async function cleanupRetainedTaskWorktrees(
	workspaceId: string | null,
	input: RuntimeRetainedTaskWorktreesCleanupRequest,
): Promise<RuntimeRetainedTaskWorktreesCleanupResponse> {
	if (!workspaceId) {
		throw new Error("Select a project before cleaning up task worktrees.");
	}
	return await getRuntimeTrpcClient(workspaceId).workspace.cleanupRetainedWorktrees.mutate(input);
}

/** Explicit single-worktree cleanup: bypasses the keep policy by design. */
export async function deleteRetainedTaskWorktree(
	workspaceId: string | null,
	taskId: string,
	options: { confirmDirty?: boolean } = {},
): Promise<RuntimeWorktreeDeleteResponse> {
	if (!workspaceId) {
		throw new Error("Select a project before cleaning up a task worktree.");
	}
	return await getRuntimeTrpcClient(workspaceId).workspace.deleteWorktree.mutate({
		taskId,
		force: true,
		...(options.confirmDirty ? { confirmDirty: true } : {}),
	});
}
