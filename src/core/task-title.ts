export const DEFAULT_TASK_TITLE_MAX_CHARS = 80;
export const MIN_TASK_TITLE_MAX_CHARS = 40;
export const MAX_TASK_TITLE_MAX_CHARS = 200;

/**
 * Effective cap used by every derivation path that does not pass one.
 *
 * `taskTitleMaxChars` is a global runtime setting, but titles are also derived
 * inside the synchronous `runtimeBoardCardSchema` transform (a zod transform
 * cannot await the config file) and in the browser bundle. A module-scoped
 * value that the runtime refreshes whenever it loads/saves the global config -
 * and that the web UI refreshes from its own config query - keeps every path
 * on the same cap without threading a parameter through the board schema.
 */
let configuredTaskTitleMaxChars = DEFAULT_TASK_TITLE_MAX_CHARS;

export function normalizeTaskTitleMaxChars(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		return DEFAULT_TASK_TITLE_MAX_CHARS;
	}
	const rounded = Math.round(value);
	return Math.min(MAX_TASK_TITLE_MAX_CHARS, Math.max(MIN_TASK_TITLE_MAX_CHARS, rounded));
}

export function getConfiguredTaskTitleMaxChars(): number {
	return configuredTaskTitleMaxChars;
}

/**
 * Apply the configured cap. Returns the effective (clamped) value so callers
 * can report what was actually applied.
 */
export function setConfiguredTaskTitleMaxChars(value: unknown): number {
	configuredTaskTitleMaxChars = normalizeTaskTitleMaxChars(value);
	return configuredTaskTitleMaxChars;
}

function normalizeTaskTitleWhitespace(value: string): string {
	return value.replaceAll(/\s+/g, " ").trim();
}

function truncateTaskTitle(value: string, maxChars: number): string {
	if (maxChars <= 0) {
		return "";
	}
	if (value.length <= maxChars) {
		return value;
	}
	return `${value.slice(0, maxChars).trimEnd()}…`;
}

function stripOuterUserInputTag(value: string): string {
	return value
		.replace(/^<user_input(?:\s[^>]*)?>/u, "")
		.replace(/<\/user_input>$/u, "")
		.trim();
}

export function deriveTaskTitleFromPrompt(prompt: string, maxChars = getConfiguredTaskTitleMaxChars()): string {
	const firstNonEmptyLine =
		prompt
			.split(/\r?\n/u)
			.map((line) => line.trim())
			.find((line) => line.length > 0) ?? "";
	// Strip leading/trailing XML/HTML tags (e.g. <user_input mode="act">…</user_input>) if present.
	const strippedLine = firstNonEmptyLine
		.replace(/^<[^>]+>/u, "")
		.replace(/<\/[^>]+>$/u, "")
		.trim();
	const normalizedLine = normalizeTaskTitleWhitespace(strippedLine);
	if (!normalizedLine) {
		return "";
	}
	const firstSentenceMatch = normalizedLine.match(/^(.+?[.!?])(?:\s|$)/u);
	const sentenceOrLine = firstSentenceMatch?.[1] ?? normalizedLine;
	return truncateTaskTitle(sentenceOrLine, maxChars);
}

export function resolveTaskTitle(
	title: string | null | undefined,
	prompt: string,
	maxChars = getConfiguredTaskTitleMaxChars(),
): string {
	const normalizedTitle = normalizeTaskTitleWhitespace(title ?? "");
	if (normalizedTitle) {
		const strippedTitle = stripOuterUserInputTag(normalizedTitle);
		if (strippedTitle) {
			return truncateTaskTitle(strippedTitle, maxChars);
		}
		return deriveTaskTitleFromPrompt(prompt, maxChars);
	}
	return deriveTaskTitleFromPrompt(prompt, maxChars);
}
