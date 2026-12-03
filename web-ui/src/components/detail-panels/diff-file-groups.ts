import type { RuntimeWorkspaceFileChange } from "@/runtime/types";
import { buildFileTree } from "@/utils/file-tree";
import { isBinaryFilePath } from "@/utils/is-binary-file-path";

export interface FileDiffEntry {
	id: string;
	isBinary: boolean;
	oldText: string | null;
	newText: string;
}

export interface FileDiffGroup {
	path: string;
	entries: FileDiffEntry[];
	added: number;
	removed: number;
}

/**
 * Paths in file-tree display order. The narrow diff viewer and the file list
 * both walk files in this order, so "next file" agrees with the tree.
 */
export function flattenFilePathsForDisplay(paths: readonly string[]): string[] {
	const tree = buildFileTree([...paths]);
	const ordered: string[] = [];

	function walk(nodes: ReturnType<typeof buildFileTree>): void {
		for (const node of nodes) {
			if (node.type === "file") {
				ordered.push(node.path);
				continue;
			}
			walk(node.children);
		}
	}

	walk(tree);
	return ordered;
}

/**
 * Group the runtime workspace changes by path, preserving the order the file
 * tree shows and summing added/removed line counts. Binary entries contribute
 * no line counts, which is what lets the header render "Binary" instead of a
 * misleading "+0 -0".
 */
export function buildFileDiffGroups(workspaceFiles: readonly RuntimeWorkspaceFileChange[] | null): FileDiffGroup[] {
	const files = workspaceFiles ?? [];
	const orderedPaths = flattenFilePathsForDisplay(files.map((file) => file.path));
	const orderIndex = new Map(orderedPaths.map((path, index) => [path, index]));
	const groups = new Map<string, FileDiffGroup>();

	files.forEach((file, index) => {
		let group = groups.get(file.path);
		if (!group) {
			group = {
				path: file.path,
				entries: [],
				added: 0,
				removed: 0,
			};
			groups.set(file.path, group);
		}
		const isBinary = isBinaryFilePath(file.path);
		group.entries.push({
			id: `workspace-${file.path}-${index}`,
			isBinary,
			oldText: file.oldText,
			newText: file.newText ?? "",
		});
		if (!isBinary) {
			group.added += file.additions;
			group.removed += file.deletions;
		}
	});

	return Array.from(groups.values()).sort((a, b) => {
		const aIndex = orderIndex.get(a.path) ?? Number.MAX_SAFE_INTEGER;
		const bIndex = orderIndex.get(b.path) ?? Number.MAX_SAFE_INTEGER;
		if (aIndex !== bIndex) {
			return aIndex - bIndex;
		}
		return a.path.localeCompare(b.path);
	});
}
