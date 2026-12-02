import { setConfiguredTaskTitleMaxChars } from "@runtime-task-title";
import { useCallback, useEffect, useRef } from "react";

import { fetchRuntimeConfig } from "@/runtime/runtime-config-query";
import type { RuntimeConfigResponse } from "@/runtime/types";
import { useTrpcQuery } from "@/runtime/use-trpc-query";

export interface UseRuntimeProjectConfigResult {
	config: RuntimeConfigResponse | null;
	isLoading: boolean;
	refresh: () => void;
}

export function useRuntimeProjectConfig(workspaceId: string | null): UseRuntimeProjectConfigResult {
	const previousWorkspaceIdRef = useRef<string | null>(null);
	const queryFn = useCallback(async () => await fetchRuntimeConfig(workspaceId), [workspaceId]);
	const configQuery = useTrpcQuery<RuntimeConfigResponse>({
		enabled: true,
		queryFn,
	});
	const setConfigData = configQuery.setData;

	useEffect(() => {
		const workspaceChanged = previousWorkspaceIdRef.current !== workspaceId;
		previousWorkspaceIdRef.current = workspaceId;
		if (workspaceChanged) {
			setConfigData(null);
		}
	}, [setConfigData, workspaceId]);

	// Title derivation runs in the browser too (the new-task composer and the
	// inline create card both prefill from the prompt), so the configured cap is
	// published to the shared `task-title` module that those paths read.
	const taskTitleMaxChars = configQuery.data?.taskTitleMaxChars;
	useEffect(() => {
		if (taskTitleMaxChars !== undefined) {
			setConfiguredTaskTitleMaxChars(taskTitleMaxChars);
		}
	}, [taskTitleMaxChars]);

	const refresh = useCallback(() => {
		void configQuery.refetch();
	}, [configQuery.refetch]);

	return {
		config: configQuery.data,
		isLoading: configQuery.isLoading && configQuery.data === null,
		refresh,
	};
}
