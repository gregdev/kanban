import { access } from "node:fs/promises";

/**
 * Cheap, side-effect-free existence probe.
 *
 * `access` (not `stat`) is deliberate: callers only need "can I hand this path
 * to a process as its working directory", and a permission failure is just as
 * fatal for that as a missing directory.
 */
export async function pathExists(path: string): Promise<boolean> {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
}
