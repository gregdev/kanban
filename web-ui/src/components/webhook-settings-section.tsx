// Project-scoped outbound webhooks.
//
// Endpoints are part of the project config file, so this section only edits the
// draft list; the settings dialog saves it with everything else. Secrets are
// rendered masked (they are stored in plaintext in that file) and the per-row
// test button delivers one `ping` without saving.
import { runtimeWebhookSubscribableEventNames, type RuntimeWebhookSubscribableEventName } from "@runtime-webhooks";
import { Eye, EyeOff, Plus, Send, Trash2 } from "lucide-react";
import { useState, type ReactElement } from "react";

import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import {
	buildWebhookEndpointsFromDraft,
	createWebhookEndpointDraft,
	WEBHOOK_EVENT_LABELS,
	type WebhookEndpointDraft,
} from "@/components/webhook-settings-draft";
import { useWebhookSettings } from "@/hooks/use-webhook-settings";
import type { RuntimeWebhookStatus } from "@/runtime/types";

const FIELD_CLASS_NAME =
	"h-7 w-full rounded-md border border-border bg-surface-2 px-2 text-xs text-text-primary placeholder:text-text-tertiary focus:border-border-focus focus:outline-none disabled:cursor-default disabled:opacity-40";
const HELP_CLASS_NAME = "text-text-secondary text-[13px] m-0";

function toggleEvent(
	events: RuntimeWebhookSubscribableEventName[],
	event: RuntimeWebhookSubscribableEventName,
): RuntimeWebhookSubscribableEventName[] {
	return runtimeWebhookSubscribableEventNames.filter((candidate) =>
		candidate === event ? !events.includes(candidate) : events.includes(candidate),
	);
}

function describeStatus(status: RuntimeWebhookStatus | undefined): ReactElement | null {
	if (!status) {
		return null;
	}
	if (status.disabledReason) {
		return <p className="text-status-orange text-[13px] m-0">{status.disabledReason}</p>;
	}
	if (status.lastError) {
		return (
			<p className="text-status-red text-[13px] m-0">
				Last delivery failed: {status.lastError}
				{status.consecutiveFailures > 0 ? ` (${status.consecutiveFailures} in a row)` : ""}
			</p>
		);
	}
	if (status.lastStatusCode !== null) {
		return (
			<p className="text-text-secondary text-[13px] m-0">
				Last delivery: HTTP {status.lastStatusCode}
				{status.lastAttemptAt ? ` at ${new Date(status.lastAttemptAt).toLocaleTimeString()}` : ""}
			</p>
		);
	}
	return <p className="text-text-tertiary text-[13px] m-0">No deliveries yet.</p>;
}

export function WebhookSettingsSection({
	draft,
	onChange,
	disabled,
	hasProjectScope,
	workspaceId,
	open,
}: {
	draft: WebhookEndpointDraft[];
	onChange: (next: WebhookEndpointDraft[]) => void;
	disabled: boolean;
	/** Webhooks belong to a project; without one there is nowhere to save them. */
	hasProjectScope: boolean;
	workspaceId: string | null;
	open: boolean;
}): ReactElement {
	const controlsDisabled = disabled || !hasProjectScope;
	const [revealedSecretIds, setRevealedSecretIds] = useState<string[]>([]);
	const { statuses, statusesError, testingId, testResults, testEndpoint } = useWebhookSettings({
		open,
		workspaceId,
	});
	const statusById = new Map(statuses.map((status) => [status.id, status]));
	const savedEndpointIds = new Set(buildWebhookEndpointsFromDraft(draft).map((endpoint) => endpoint.id));

	const updateRow = (index: number, patch: Partial<WebhookEndpointDraft>) => {
		onChange(draft.map((row, rowIndex) => (rowIndex === index ? { ...row, ...patch } : row)));
	};

	return (
		<div className="rounded-lg border border-border bg-surface-0 px-4 py-3 mb-4">
			<div className="flex items-center justify-between mb-1">
				<h6 className="text-[12px] font-semibold uppercase tracking-wider text-text-secondary m-0">Webhooks</h6>
				<Button
					variant="ghost"
					size="sm"
					icon={<Plus size={14} />}
					onClick={() => onChange([...draft, createWebhookEndpointDraft(draft)])}
					disabled={controlsDisabled}
				>
					Add
				</Button>
			</div>
			<p className={cn(HELP_CLASS_NAME, "mb-3")}>
				POST a JSON body for task and session events to an http(s) URL. Secrets are stored in plaintext in the
				project config file and are used for the X-Kanban-Signature header.
			</p>
			{hasProjectScope ? null : (
				<p className="text-status-orange text-[13px] m-0 mb-3">Select a project to configure its webhooks.</p>
			)}

			{draft.length === 0 ? <p className={cn(HELP_CLASS_NAME, "mb-1")}>No endpoints configured.</p> : null}

			{draft.map((row, index) => {
				const isRevealed = revealedSecretIds.includes(row.id);
				const status = statusById.get(row.id);
				const testResult = testResults[row.id];
				return (
					<div key={row.id} className="rounded-md border border-border bg-surface-1 px-3 py-2 mb-2 last:mb-0">
						<div className="flex items-center gap-2 mb-2">
							<input
								aria-label={`Webhook URL ${index + 1}`}
								className={FIELD_CLASS_NAME}
								placeholder="https://example.com/hooks/kanban"
								value={row.url}
								onChange={(event) => updateRow(index, { url: event.target.value })}
								disabled={controlsDisabled}
							/>
							<Button
								variant="ghost"
								size="sm"
								aria-label={`Remove webhook ${index + 1}`}
								icon={<Trash2 size={14} />}
								onClick={() => onChange(draft.filter((_, rowIndex) => rowIndex !== index))}
								disabled={controlsDisabled}
							/>
						</div>

						<div className="flex items-center gap-2 mb-2">
							<input
								aria-label={`Webhook secret ${index + 1}`}
								className={FIELD_CLASS_NAME}
								type={isRevealed ? "text" : "password"}
								placeholder="Signing secret (optional)"
								value={row.secret}
								onChange={(event) => updateRow(index, { secret: event.target.value })}
								disabled={controlsDisabled}
							/>
							<Button
								variant="ghost"
								size="sm"
								aria-label={
									isRevealed ? `Hide webhook secret ${index + 1}` : `Show webhook secret ${index + 1}`
								}
								icon={isRevealed ? <EyeOff size={14} /> : <Eye size={14} />}
								onClick={() =>
									setRevealedSecretIds((current) =>
										current.includes(row.id) ? current.filter((id) => id !== row.id) : [...current, row.id],
									)
								}
								disabled={controlsDisabled}
							/>
							<Button
								size="sm"
								icon={<Send size={14} />}
								onClick={() => void testEndpoint(row)}
								disabled={disabled || testingId !== null || row.url.trim().length === 0}
							>
								{testingId === row.id ? "Sending…" : "Send test"}
							</Button>
						</div>

						<div className="flex flex-wrap gap-1 mb-1">
							{runtimeWebhookSubscribableEventNames.map((event) => {
								const isSelected = row.events.includes(event);
								return (
									<button
										key={event}
										type="button"
										aria-pressed={isSelected}
										aria-label={`Webhook ${index + 1} ${event}`}
										className={cn(
											"rounded-full border px-2 py-0.5 text-[11px] transition-colors",
											isSelected
												? "border-accent bg-accent/15 text-text-primary"
												: "border-border text-text-secondary hover:text-text-primary hover:bg-surface-3",
											controlsDisabled ? "cursor-default opacity-40" : "cursor-pointer",
										)}
										onClick={() => updateRow(index, { events: toggleEvent(row.events, event) })}
										disabled={controlsDisabled}
									>
										{WEBHOOK_EVENT_LABELS[event]}
									</button>
								);
							})}
						</div>
						<p className={cn(HELP_CLASS_NAME, "mb-1")}>
							{row.events.length === 0
								? "Subscribed to every event."
								: "Subscribed to the selected events only."}
						</p>

						{testResult ? (
							<p className={cn("text-[13px] m-0 mb-1", testResult.ok ? "text-status-green" : "text-status-red")}>
								{testResult.ok
									? `Ping delivered${testResult.statusCode ? ` (HTTP ${testResult.statusCode})` : ""}.`
									: `Ping failed: ${testResult.error ?? "unknown error"}`}
							</p>
						) : null}
						{savedEndpointIds.has(row.id) ? describeStatus(status) : null}
					</div>
				);
			})}

			{statusesError ? <p className="text-status-orange text-[13px] m-0 mt-2">{statusesError}</p> : null}
		</div>
	);
}
