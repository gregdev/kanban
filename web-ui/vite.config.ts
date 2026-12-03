import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const rootPkg = JSON.parse(readFileSync(resolve(__dirname, "../package.json"), "utf-8")) as { version: string };
const XTERM_CHUNK_NAME = "xterm-vendor";

function isXtermModule(id: string): boolean {
	return id.includes("/node_modules/@xterm/") || id.includes("\\node_modules\\@xterm\\");
}

/**
 * Sourcemaps are opt-in: `KANBAN_WEB_SOURCEMAP=1 pnpm run build`.
 *
 * Off by default so a normal build - and the packaged desktop app, which ships
 * `dist/web-ui` as-is - does not emit ~11 MB of `.map` files next to a 3 MB
 * bundle. The release pipeline sets the flag because `SENTRY_AUTH_TOKEN` makes
 * `scripts/upload-sentry-sourcemaps.mjs` upload them.
 */
const enableSourcemap = /^(1|true|yes)$/i.test(process.env.KANBAN_WEB_SOURCEMAP ?? "");

export default defineConfig({
	plugins: [tailwindcss(), react()],
	envPrefix: ["VITE_", "POSTHOG_"],
	define: {
		__APP_VERSION__: JSON.stringify(rootPkg.version),
	},
	build: {
		// TERSER, not esbuild. Please do not switch this back to "esbuild".
		//
		// esbuild's minifier mis-compiles xterm 6's DECRQM `requestMode` helper: the
		// emitted bundle reads an identifier that no longer exists
		// (`(...)(void 0||(n={}))` where `n` is undeclared), so the first mode query a
		// full-screen TUI sends - `ESC [ ? 2026 $ p`, which OpenCode issues during
		// startup - throws `ReferenceError` inside xterm's parser and kills the
		// terminal mid-stream, leaving the TUI blank. No unit test catches this: the
		// corruption only exists in the built bundle.
		//
		// terser compiles the same input correctly. `pnpm run build` proves it on every
		// build by running `scripts/verify-web-xterm-bundle.mjs` against the emitted
		// xterm chunk (it drives a real DECRQM query through the bundled parser), which
		// is why terser is a devDependency here.
		//
		// The previous workaround - minify every chunk except xterm in a `renderChunk`
		// plugin - never actually shipped minified output: a user `renderChunk` runs
		// before `vite:esbuild-transpile`, which re-prints the chunk unminified.
		//
		// After touching this, rebuild, then open a full-screen TUI (vim/tmux/htop/
		// OpenCode) in a task terminal and confirm it renders and reacts.
		minify: "terser",
		sourcemap: enableSourcemap,
		rollupOptions: {
			output: {
				// Keep xterm in its own chunk: it rarely changes, so browser caches can
				// keep it across app releases (and the verifier above looks for it).
				manualChunks(id) {
					if (isXtermModule(id)) {
						return XTERM_CHUNK_NAME;
					}
					return undefined;
				},
			},
		},
	},
	resolve: {
		alias: {
			"@": resolve(__dirname, "src"),
			"@runtime-agent-catalog": resolve(__dirname, "../src/core/agent-catalog.ts"),
			"@runtime-cline-tool-call-display": resolve(__dirname, "../src/cline-sdk/cline-tool-call-display.ts"),
			"@runtime-context-compaction": resolve(__dirname, "../src/core/context-compaction-config.ts"),
			"@runtime-contract": resolve(__dirname, "../src/core/api-contract.ts"),
			"@runtime-home-agent-session": resolve(__dirname, "../src/core/home-agent-session.ts"),
			"@runtime-shortcuts": resolve(__dirname, "../src/config/shortcut-utils.ts"),
			"@runtime-task-attention": resolve(__dirname, "../src/core/task-attention.ts"),
			"@runtime-task-defaults": resolve(__dirname, "../src/core/task-defaults.ts"),
			"@runtime-task-id": resolve(__dirname, "../src/core/task-id.ts"),
			"@runtime-task-interruption": resolve(__dirname, "../src/core/task-interruption.ts"),
			"@runtime-task-session-column": resolve(__dirname, "../src/core/task-session-column.ts"),
			"@runtime-task-title": resolve(__dirname, "../src/core/task-title.ts"),
			"@runtime-task-worktree-path": resolve(__dirname, "../src/workspace/task-worktree-path.ts"),
			"@runtime-task-state": resolve(__dirname, "../src/core/task-board-mutations.ts"),
			"@runtime-webhooks": resolve(__dirname, "../src/core/webhooks.ts"),
			"@runtime-worktree-setup": resolve(__dirname, "../src/core/worktree-setup.ts"),
		},
	},
	server: {
		host: "127.0.0.1",
		port: Number(process.env.KANBAN_WEB_UI_PORT || "4173"),
		strictPort: true,
		proxy: {
			"/api": {
				target: `http://127.0.0.1:${process.env.KANBAN_RUNTIME_PORT || "3484"}`,
				changeOrigin: true,
				ws: true,
			},
		},
	},
});
