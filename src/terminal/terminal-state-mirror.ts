import serializeAddonModule from "@xterm/addon-serialize";
import headlessTerminalModule from "@xterm/headless";

import { DEFAULT_TERMINAL_SCROLLBACK_LINES } from "../core/api-contract";

const { SerializeAddon } = serializeAddonModule as typeof import("@xterm/addon-serialize");
const { Terminal } = headlessTerminalModule as typeof import("@xterm/headless");

export interface TerminalRestoreSnapshot {
	snapshot: string;
	cols: number;
	rows: number;
	/** Scrollback lines this mirror keeps, so a viewer can match its buffer. */
	scrollbackLines: number;
}

interface TerminalStateMirrorOptions {
	onInputResponse?: (data: string) => void;
	/**
	 * Scrollback lines the mirror keeps. Comes from the global runtime config so
	 * a restore cannot exceed what the server still holds; the value is fixed for
	 * this mirror, i.e. a config change only affects sessions started afterwards.
	 */
	scrollbackLines?: number;
}

function resolveScrollbackLines(value: number | undefined): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
		return DEFAULT_TERMINAL_SCROLLBACK_LINES;
	}
	return Math.floor(value);
}

export class TerminalStateMirror {
	private readonly terminal: InstanceType<typeof Terminal>;
	private readonly serializeAddon = new SerializeAddon();
	private readonly scrollbackLines: number;
	private operationQueue: Promise<void> = Promise.resolve();

	constructor(cols: number, rows: number, options: TerminalStateMirrorOptions = {}) {
		this.scrollbackLines = resolveScrollbackLines(options.scrollbackLines);
		this.terminal = new Terminal({
			allowProposedApi: true,
			cols,
			rows,
			scrollback: this.scrollbackLines,
		});
		this.terminal.loadAddon(this.serializeAddon);
		this.terminal.onData((data) => {
			options.onInputResponse?.(data);
		});
	}

	applyOutput(chunk: Buffer): void {
		const chunkCopy = new Uint8Array(chunk);
		this.enqueueOperation(
			() =>
				new Promise<void>((resolve) => {
					this.terminal.write(chunkCopy, () => {
						resolve();
					});
				}),
		);
	}

	resize(cols: number, rows: number): void {
		if (cols === this.terminal.cols && rows === this.terminal.rows) {
			return;
		}
		this.enqueueOperation(() => {
			this.terminal.resize(cols, rows);
		});
	}

	async getSnapshot(): Promise<TerminalRestoreSnapshot> {
		await this.operationQueue;
		return {
			snapshot: this.serializeAddon.serialize(),
			cols: this.terminal.cols,
			rows: this.terminal.rows,
			scrollbackLines: this.scrollbackLines,
		};
	}

	dispose(): void {
		this.terminal.dispose();
	}

	private enqueueOperation(operation: () => void | Promise<void>): void {
		this.operationQueue = this.operationQueue
			.catch(() => undefined)
			.then(async () => {
				await operation();
			});
	}
}
