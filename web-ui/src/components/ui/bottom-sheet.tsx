import * as RadixDialog from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import type { ReactNode } from "react";

/**
 * A dialog anchored to the bottom edge of the viewport. On a phone this is
 * where a long list (the changed files of a diff, for example) belongs: it
 * keeps the content above visible and is dismissed by tapping the backdrop.
 */
export function BottomSheet({
	open,
	onOpenChange,
	title,
	description,
	children,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	title: string;
	description: string;
	children: ReactNode;
}): React.ReactElement {
	return (
		<RadixDialog.Root open={open} onOpenChange={onOpenChange}>
			<RadixDialog.Portal>
				<RadixDialog.Overlay className="fixed inset-0 z-50 bg-black/60 data-[state=open]:animate-[kb-overlay-show_150ms_ease] motion-reduce:animate-none!" />
				<RadixDialog.Content className="fixed inset-x-0 bottom-0 z-50 flex max-h-[75vh] flex-col rounded-t-xl border-t border-border bg-surface-1 shadow-2xl focus:outline-none data-[state=open]:animate-[kb-sidebar-slide-up_180ms_ease-out] motion-reduce:animate-none!">
					<RadixDialog.Description className="sr-only">{description}</RadixDialog.Description>
					<div className="flex shrink-0 items-center justify-between border-b border-border px-4 py-2.5">
						<RadixDialog.Title className="text-sm font-semibold text-text-primary">{title}</RadixDialog.Title>
						<RadixDialog.Close
							aria-label="Close"
							className="flex min-h-9 min-w-9 cursor-pointer items-center justify-center rounded-md p-1 text-text-tertiary hover:bg-surface-3 hover:text-text-primary"
						>
							<X size={16} />
						</RadixDialog.Close>
					</div>
					<div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2">{children}</div>
				</RadixDialog.Content>
			</RadixDialog.Portal>
		</RadixDialog.Root>
	);
}
