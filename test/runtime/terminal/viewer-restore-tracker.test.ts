import { describe, expect, it } from "vitest";

import { createViewerRestoreTracker } from "../../../src/terminal/viewer-restore-tracker";

const createTracker = (maxConsecutiveForcedRestores = 3) =>
	createViewerRestoreTracker({ maxConsecutiveForcedRestores });

describe("createViewerRestoreTracker", () => {
	it("keeps the output gate closed until the completion arrives", () => {
		const tracker = createTracker();
		expect(tracker.isRestored()).toBe(false);

		const plan = tracker.beginRestore();
		expect(plan).toEqual({ generation: 1, forced: false });
		expect(tracker.isRestored()).toBe(false);

		tracker.noteRestoreSent(plan!.generation);
		expect(tracker.completeRestore(plan!.generation)).toBe(true);
		expect(tracker.isRestored()).toBe(true);
	});

	it("does not reopen the gate from a stale completion while a newer restore is in flight", () => {
		const tracker = createTracker();
		const first = tracker.beginRestore();
		tracker.noteRestoreSent(first!.generation);
		const second = tracker.beginRestore({ forced: true });
		tracker.noteRestoreSent(second!.generation);

		expect(tracker.completeRestore(first!.generation)).toBe(false);
		expect(tracker.isRestored()).toBe(false);

		expect(tracker.completeRestore(second!.generation)).toBe(true);
		expect(tracker.isRestored()).toBe(true);
	});

	it("marks superseded generations as stale so their snapshot is never sent", () => {
		const tracker = createTracker();
		const first = tracker.beginRestore();
		const second = tracker.beginRestore({ forced: true });

		expect(tracker.isCurrentGeneration(first!.generation)).toBe(false);
		expect(tracker.isCurrentGeneration(second!.generation)).toBe(true);
	});

	it("caps consecutive forced restores", () => {
		const tracker = createTracker(2);

		expect(tracker.beginRestore({ forced: true })).not.toBeNull();
		expect(tracker.beginRestore({ forced: true })).not.toBeNull();
		expect(tracker.beginRestore({ forced: true })).toBeNull();
	});

	it("resets the forced counter when a restore completes", () => {
		const tracker = createTracker(1);
		const first = tracker.beginRestore({ forced: true });
		tracker.noteRestoreSent(first!.generation);
		expect(tracker.completeRestore(first!.generation)).toBe(true);

		const next = tracker.beginRestore({ forced: true });

		expect(next).not.toBeNull();
	});

	it("ignores completions for generations it never sent", () => {
		const tracker = createTracker();
		const plan = tracker.beginRestore();

		expect(tracker.completeRestore(plan!.generation + 5)).toBe(false);
		expect(tracker.isRestored()).toBe(false);
	});

	it("treats a completion without a generation as the current one (older clients)", () => {
		const tracker = createTracker();
		const plan = tracker.beginRestore();
		tracker.noteRestoreSent(plan!.generation);

		expect(tracker.completeRestore(undefined)).toBe(true);
	});

	it("invalidates in-flight restores when the control socket reconnects", () => {
		const tracker = createTracker();
		const plan = tracker.beginRestore();
		tracker.noteRestoreSent(plan!.generation);

		tracker.resetForControlConnection();

		expect(tracker.isCurrentGeneration(plan!.generation)).toBe(false);
		expect(tracker.isRestored()).toBe(false);
		expect(tracker.completeRestore(plan!.generation)).toBe(false);
	});
});
