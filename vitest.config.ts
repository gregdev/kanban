import { defineConfig } from "vitest/config";

process.env.NODE_ENV = "production";

// Tests must be hermetic. A developer's shell may export runtime settings
// (for example `KANBAN_RUNTIME_PORT=3485`) that leak into the test process and
// break suites asserting the default runtime endpoint. Tests that need a
// specific endpoint set it explicitly through `src/core/runtime-endpoint`.
delete process.env.KANBAN_RUNTIME_PORT;
delete process.env.KANBAN_RUNTIME_HOST;
delete process.env.KANBAN_RUNTIME_HTTPS;
delete process.env.KANBAN_RUNTIME_TLS_CA;
// The extra Host allow-list widens what the request gate accepts, so a value
// exported in the developer's shell must not leak into the middleware tests.
delete process.env.KANBAN_ALLOWED_HOSTS;

export default defineConfig({
	test: {
		globals: true,
		environment: "node",
		// Integration tests spawn the CLI. Bundle it once per run so each
		// scenario is a plain module load instead of a full tsx transform.
		globalSetup: ["./test/utilities/integration-global-setup.ts"],
		// `packages/**` excluded: those workspaces have their own vitest
		// configs and runtime shapes (e.g. Electron) and are run explicitly by
		// CI. New workspaces under `packages/` MUST get matching install/test
		// steps in .github/workflows/test.yml or they fall out of CI coverage.
		exclude: [
			"apps/**",
			"packages/**",
			"web-ui/**",
			"third_party/**",
			"**/node_modules/**",
			"**/dist/**",
			".worktrees/**",
		],
		testTimeout: 15_000,
	},
});
