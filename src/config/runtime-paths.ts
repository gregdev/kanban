// Resolves Kanban-owned config paths on disk.
//
// This module is intentionally dependency-free (no config parsing, no terminal
// imports) so low-level consumers such as agent PATH discovery can resolve the
// global config path without creating an import cycle through runtime-config.ts.
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const RUNTIME_HOME_PARENT_DIR = ".cline";
const RUNTIME_HOME_DIR = "kanban";
const CONFIG_FILENAME = "config.json";
const PROJECT_CONFIG_PARENT_DIR = ".cline";
const PROJECT_CONFIG_DIR = "kanban";
const PROJECT_CONFIG_FILENAME = "config.json";
// Tracked, hand-authored policy. It deliberately sits at the repository root
// (not under `.cline/kanban/`, which holds runtime-written local state) so it
// is obvious which file a team commits and which file the app rewrites.
const PROJECT_POLICY_FILENAME = "kanban.project.json";

export function getRuntimeHomePath(): string {
	return join(homedir(), RUNTIME_HOME_PARENT_DIR, RUNTIME_HOME_DIR);
}

export function getRuntimeGlobalConfigPath(): string {
	return join(getRuntimeHomePath(), CONFIG_FILENAME);
}

/**
 * Local, runtime-written project config. Gitignored: the app rewrites it on
 * every settings change, and it holds this machine's shortcuts.
 */
export function getRuntimeProjectConfigPath(cwd: string): string {
	return join(resolve(cwd), PROJECT_CONFIG_PARENT_DIR, PROJECT_CONFIG_DIR, PROJECT_CONFIG_FILENAME);
}

/**
 * Tracked, hand-authored project policy (`<repo>/kanban.project.json`). The
 * runtime only ever reads it; a user or agent edits it by hand.
 */
export function getRuntimeProjectPolicyConfigPath(cwd: string): string {
	return join(resolve(cwd), PROJECT_POLICY_FILENAME);
}
