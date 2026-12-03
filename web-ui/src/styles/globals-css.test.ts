import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * While a dependency link is armed or being drawn, every card is a link target,
 * so the buttons inside a card must not swallow that click. This is deliberate,
 * not an accident: it is also why a Start click in that window does nothing (the
 * card itself handles the click and completes or cancels the link).
 *
 * Asserting the rule keeps it a conscious decision - removing it silently would
 * make "Start task" fire during link mode instead of linking (or cancelling).
 */

// Resolved from the working directory: jsdom's `import.meta.url` is an
// `http://localhost` URL, so it cannot be turned into a filesystem path.
const globalsCssPath = ["src/styles/globals.css", "web-ui/src/styles/globals.css"]
	.map((candidate) => resolve(process.cwd(), candidate))
	.find((candidate) => existsSync(candidate));
if (!globalsCssPath) {
	throw new Error(`Could not find globals.css from the working directory ${process.cwd()}.`);
}
const globalsCss = readFileSync(globalsCssPath, "utf-8");

describe("globals.css dependency link mode", () => {
	it("disables pointer events on card buttons while a dependency link is armed", () => {
		expect(globalsCss).toMatch(
			/body\.kb-dependency-link-mode\s+\.kb-board-card-shell\s+button\s*\{[^}]*pointer-events:\s*none;/,
		);
	});
});
