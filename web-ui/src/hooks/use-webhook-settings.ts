// Delivery state and the "send test" action for the webhook settings section.
//
// Statuses are in-memory runtime state (not persisted config), so this hook
// reads them on demand instead of going through the config query.
import { useCallback, useEffect, useRef, useState } from "react";

import type { WebhookEndpointDraft } from "@/components/webhook-settings-draft";
import { fetchWebhookStatuses, sendWebhookTest } from "@/runtime/runtime-config-query";
import type { RuntimeWebhookStatus, RuntimeWebhookTestResponse } from "@/runtime/types";

export interface UseWebhookSettingsResult {
	statuses: RuntimeWebhookStatus[];
	statusesError: string | null;
	testingId: string | null;
	testResults: Record<string, RuntimeWebhookTestResponse>;
	refreshStatuses: () => Promise<void>;
	testEndpoint: (endpoint: WebhookEndpointDraft) => Promise<void>;
}

function describeError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function useWebhookSettings({
	open,
	workspaceId,
}: {
	open: boolean;
	workspaceId: string | null;
}): UseWebhookSettingsResult {
	const [statuses, setStatuses] = useState<RuntimeWebhookStatus[]>([]);
	const [statusesError, setStatusesError] = useState<string | null>(null);
	const [testingId, setTestingId] = useState<string | null>(null);
	const [testResults, setTestResults] = useState<Record<string, RuntimeWebhookTestResponse>>({});
	const isMountedRef = useRef(true);

	useEffect(() => {
		isMountedRef.current = true;
		return () => {
			isMountedRef.current = false;
		};
	}, []);

	const refreshStatuses = useCallback(async () => {
		if (!workspaceId) {
			setStatuses([]);
			setStatusesError(null);
			return;
		}
		try {
			const nextStatuses = await fetchWebhookStatuses(workspaceId);
			if (!isMountedRef.current) {
				return;
			}
			setStatuses(nextStatuses);
			setStatusesError(null);
		} catch (error) {
			if (!isMountedRef.current) {
				return;
			}
			setStatusesError(describeError(error));
		}
	}, [workspaceId]);

	useEffect(() => {
		if (!open) {
			return;
		}
		void refreshStatuses();
	}, [open, refreshStatuses]);

	const testEndpoint = useCallback(
		async (endpoint: WebhookEndpointDraft) => {
			if (!workspaceId) {
				return;
			}
			setTestingId(endpoint.id);
			try {
				const result = await sendWebhookTest(workspaceId, {
					id: endpoint.id,
					url: endpoint.url.trim(),
					secret: endpoint.secret.length > 0 ? endpoint.secret : null,
				});
				if (isMountedRef.current) {
					setTestResults((current) => ({ ...current, [endpoint.id]: result }));
				}
			} catch (error) {
				if (isMountedRef.current) {
					setTestResults((current) => ({
						...current,
						[endpoint.id]: { ok: false, statusCode: null, error: describeError(error) },
					}));
				}
			} finally {
				if (isMountedRef.current) {
					setTestingId(null);
				}
			}
		},
		[workspaceId],
	);

	return { statuses, statusesError, testingId, testResults, refreshStatuses, testEndpoint };
}
