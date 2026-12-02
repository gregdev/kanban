// Labelled numeric row for the settings dialog.
//
// Settings that are persisted through a clamping setter (terminal typography,
// diff context lines) share the same editing rules: apply a value as soon as it
// is inside the allowed range, keep a half-typed value alone until it is
// committed, and snap back to the persisted value when the input is invalid.
import { useCallback, useEffect, useState, type ReactElement } from "react";

function parseDraftValue(draftValue: string): number {
	const trimmedValue = draftValue.trim();
	return trimmedValue.length === 0 ? Number.NaN : Number(trimmedValue);
}

export function SettingsNumberField({
	id,
	label,
	unit,
	value,
	min,
	max,
	step,
	onCommit,
}: {
	id: string;
	label: string;
	unit?: string;
	value: number;
	min: number;
	max: number;
	step: number;
	/** Persist the value and return the value that actually took effect. */
	onCommit: (value: number) => number;
}): ReactElement {
	const [draftValue, setDraftValue] = useState(() => String(value));
	const [isEditing, setIsEditing] = useState(false);

	// Keep the input in step with external changes (Reset, another tab) while
	// leaving a half-typed value alone until the user commits it.
	useEffect(() => {
		if (!isEditing) {
			setDraftValue(String(value));
		}
	}, [isEditing, value]);

	const commitDraftValue = useCallback(() => {
		const parsedValue = parseDraftValue(draftValue);
		if (!Number.isFinite(parsedValue)) {
			setDraftValue(String(value));
			return;
		}
		setDraftValue(String(onCommit(parsedValue)));
	}, [draftValue, onCommit, value]);

	return (
		<label htmlFor={id} className="flex items-center justify-between gap-3 text-[13px] text-text-primary">
			<span>{label}</span>
			<span className="flex items-center gap-2">
				<input
					id={id}
					type="number"
					inputMode="decimal"
					min={min}
					max={max}
					step={step}
					value={draftValue}
					onFocus={() => setIsEditing(true)}
					onBlur={() => {
						setIsEditing(false);
						commitDraftValue();
					}}
					onChange={(event) => {
						const rawValue = event.target.value;
						setDraftValue(rawValue);
						const parsedValue = parseDraftValue(rawValue);
						// Only apply values that are already inside the range so
						// typing "1" on the way to "16" does not snap to the minimum.
						if (Number.isFinite(parsedValue) && parsedValue >= min && parsedValue <= max) {
							onCommit(parsedValue);
						}
					}}
					onKeyDown={(event) => {
						if (event.key === "Enter") {
							commitDraftValue();
						}
					}}
					className="h-7 w-20 rounded-md border border-border bg-surface-2 px-2 text-xs text-text-primary focus:border-border-focus focus:outline-none"
				/>
				<span className="w-5 text-xs text-text-secondary">{unit ?? ""}</span>
			</span>
		</label>
	);
}
