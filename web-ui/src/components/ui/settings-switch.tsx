import * as RadixSwitch from "@radix-ui/react-switch";
import type { ReactElement } from "react";

/** Label + Radix switch row, shared by every settings section. */
export function SettingsSwitch({
	checked,
	onCheckedChange,
	label,
	ariaLabel,
	disabled,
}: {
	checked: boolean;
	onCheckedChange: (checked: boolean) => void;
	label: string;
	/** Accessible name when the visible label is not descriptive enough. */
	ariaLabel?: string;
	disabled?: boolean;
}): ReactElement {
	return (
		<div className="flex items-center gap-2">
			<RadixSwitch.Root
				aria-label={ariaLabel ?? label}
				checked={checked}
				disabled={disabled}
				onCheckedChange={onCheckedChange}
				className="relative h-5 w-9 rounded-full bg-surface-4 data-[state=checked]:bg-accent cursor-pointer disabled:opacity-40"
			>
				<RadixSwitch.Thumb className="block h-4 w-4 rounded-full bg-white shadow-sm transition-transform translate-x-0.5 data-[state=checked]:translate-x-[18px]" />
			</RadixSwitch.Root>
			<span className="text-[13px] text-text-primary">{label}</span>
		</div>
	);
}
