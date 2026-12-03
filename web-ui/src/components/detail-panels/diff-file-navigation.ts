/**
 * The index of the file the narrow diff viewer shows. A selection that is not
 * in the current diff (the file list changed underneath it, or nothing is
 * selected yet) resolves to the first file instead of leaving the viewer
 * blank; -1 means there is no file at all.
 */
export function resolveDiffFileIndex(paths: readonly string[], selectedPath: string | null): number {
	if (paths.length === 0) {
		return -1;
	}
	if (selectedPath !== null) {
		const selectedIndex = paths.indexOf(selectedPath);
		if (selectedIndex !== -1) {
			return selectedIndex;
		}
	}
	return 0;
}

/**
 * The path one step away from the selection, or null at the ends. The narrow
 * viewer disables the button in that case rather than wrapping around, so a
 * file is never "previous" to the first one.
 */
export function getAdjacentDiffFilePath(
	paths: readonly string[],
	selectedPath: string | null,
	step: -1 | 1,
): string | null {
	const index = resolveDiffFileIndex(paths, selectedPath);
	if (index === -1) {
		return null;
	}
	return paths[index + step] ?? null;
}
