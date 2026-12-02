import { resolveTaskBaseRef } from "@runtime-task-defaults";
import { useMemo } from "react";

import type { RuntimeGitRepositoryInfo } from "@/runtime/types";

interface TaskBranchOption {
	value: string;
	label: string;
}

interface UseTaskBranchOptionsInput {
	workspaceGit: RuntimeGitRepositoryInfo | null;
	/** Project-level `taskDefaults.defaultBaseRef`; ignored once the ref is gone. */
	configuredBaseRef?: string | null;
}

interface UseTaskBranchOptionsResult {
	createTaskBranchOptions: TaskBranchOption[];
	defaultTaskBranchRef: string;
}

export function useTaskBranchOptions({
	workspaceGit,
	configuredBaseRef = null,
}: UseTaskBranchOptionsInput): UseTaskBranchOptionsResult {
	const createTaskBranchOptions = useMemo(() => {
		if (!workspaceGit) {
			return [] as TaskBranchOption[];
		}

		const options: TaskBranchOption[] = [];
		const seen = new Set<string>();
		const append = (value: string | null, labelSuffix?: string) => {
			if (!value || seen.has(value)) {
				return;
			}
			seen.add(value);
			options.push({
				value,
				label: labelSuffix ? `${value} ${labelSuffix}` : value,
			});
		};

		append(workspaceGit.currentBranch, "(current)");
		const mainCandidate = workspaceGit.branches.includes("main") ? "main" : workspaceGit.defaultBranch;
		append(mainCandidate, mainCandidate && mainCandidate !== workspaceGit.currentBranch ? "(default)" : undefined);
		for (const branch of workspaceGit.branches) {
			append(branch);
		}
		append(workspaceGit.defaultBranch, workspaceGit.defaultBranch ? "(default)" : undefined);

		return options;
	}, [workspaceGit]);

	const defaultTaskBranchRef = useMemo(() => {
		if (!workspaceGit) {
			return "";
		}
		return resolveTaskBaseRef({
			configuredBaseRef,
			availableBaseRefs: createTaskBranchOptions.map((option) => option.value),
			currentBranch: workspaceGit.currentBranch,
			defaultBranch: workspaceGit.defaultBranch,
		});
	}, [configuredBaseRef, createTaskBranchOptions, workspaceGit]);

	return {
		createTaskBranchOptions,
		defaultTaskBranchRef,
	};
}
