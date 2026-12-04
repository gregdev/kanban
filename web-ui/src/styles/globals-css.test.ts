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

// The window-controls-overlay block is the last one in the file, so everything
// from its media query onwards is the block under test. These assertions pin the
// *source*: jsdom cannot evaluate env() or (display-mode), so the rendered
// geometry is verified by hand in an installed PWA, not here.
describe("globals.css window controls overlay", () => {
	const overlayBlock = globalsCss.slice(globalsCss.indexOf("@media (display-mode: window-controls-overlay)"));

	it("lays the top bar out from the reserved titlebar rect, not a hardcoded offset", () => {
		expect(overlayBlock).not.toBe("");
		expect(overlayBlock).toMatch(/top:\s*env\(titlebar-area-y, 0px\)/);
		expect(overlayBlock).toMatch(/left:\s*env\(titlebar-area-x, 0px\)/);
		// Width is what leaves 100vw - env(titlebar-area-x) -
		// env(titlebar-area-width) free for the OS controls on the right.
		expect(overlayBlock).toMatch(/width:\s*env\(titlebar-area-width, 100%\)/);
		expect(overlayBlock).toMatch(/height:\s*env\(titlebar-area-height, 40px\)/);
		// The strip is painted over the page, so the shell has to reserve it.
		expect(overlayBlock).toMatch(
			/padding-top:\s*calc\(\s*env\(titlebar-area-y, 0px\)\s*\+\s*env\(titlebar-area-height, 40px\)\s*\)/,
		);
	});

	it("keeps the drag region on the bar while the overlay is shown and no-drag on its controls", () => {
		expect(overlayBlock).toMatch(
			/\.kb-top-bar:not\(\[data-wco-overlay="hidden"\]\)\s*\{[^}]*-webkit-app-region:\s*drag;\s*app-region:\s*drag;/,
		);
		expect(overlayBlock).toMatch(
			/\.kb-top-bar button,[\s\S]*?\{[^}]*-webkit-app-region:\s*no-drag;\s*app-region:\s*no-drag;/,
		);
	});
});
