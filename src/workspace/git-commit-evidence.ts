// Evidence that committed work in a task worktree reached a base ref.
//
// Completion is deliberately based on patch equivalence, not ancestry: the
// commit prompt cherry-picks the task commit onto the base branch, which
// rewrites its sha. `git cherry <baseRef> <worktreeHead>` lists commits in the
// worktree head that are not in the base ref: `+` means the patch is still
// missing, `-` means an equivalent patch is already there. Any `+` (or an
// unknown result) means the work has not landed.

import { runGit } from "./git-utils";

export interface GitCommitEvidence {
	/** Worktree HEAD commit, or null when the worktree has no commit/HEAD. */
	headCommit: string | null;
	/** Resolved commit of `baseRef`, or null when it cannot be resolved. */
	baseHeadCommit: string | null;
	/**
	 * Number of `+` entries from `git cherry <baseRef> <headCommit>`.
	 * Zero means every worktree commit is an ancestor of, or patch-equivalent
	 * in, baseRef. Null means the evidence could not be determined.
	 */
	commitsMissingFromBaseRef: number | null;
}

export function parseGitCherryMissingCommitCount(stdout: string): number {
	let missing = 0;
	for (const rawLine of stdout.split("\n")) {
		const line = rawLine.trim();
		if (!line) {
			continue;
		}
		if (line.startsWith("- ")) {
			continue;
		}
		missing += 1;
	}
	return missing;
}

export async function probeGitCommitEvidence(input: {
	repoPath: string;
	worktreePath: string;
	baseRef: string;
}): Promise<GitCommitEvidence> {
	const headResult = await runGit(input.worktreePath, ["rev-parse", "--verify", "HEAD"]);
	const headCommit = headResult.ok && headResult.stdout ? headResult.stdout : null;
	const baseResult = await runGit(input.repoPath, ["rev-parse", "--verify", `${input.baseRef}^{commit}`]);
	const baseHeadCommit = baseResult.ok && baseResult.stdout ? baseResult.stdout : null;

	if (headCommit === null) {
		// No commit exists in the worktree, so nothing committed can be lost.
		return { headCommit: null, baseHeadCommit, commitsMissingFromBaseRef: 0 };
	}
	if (baseHeadCommit === null) {
		return { headCommit, baseHeadCommit: null, commitsMissingFromBaseRef: null };
	}

	const cherryResult = await runGit(input.repoPath, ["cherry", baseHeadCommit, headCommit]);
	if (!cherryResult.ok) {
		return { headCommit, baseHeadCommit, commitsMissingFromBaseRef: null };
	}
	return {
		headCommit,
		baseHeadCommit,
		commitsMissingFromBaseRef: parseGitCherryMissingCommitCount(cherryResult.stdout),
	};
}
