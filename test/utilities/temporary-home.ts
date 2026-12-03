/**
 * Runs `run` with `HOME` (and `USERPROFILE`, which is what `os.homedir()` reads
 * on Windows) pointed at a temporary directory, restoring both afterwards.
 *
 * Config paths are resolved from the real home directory on every call, so a
 * suite that touches `~/.cline/kanban` must never inherit the developer's own.
 */
export async function withTemporaryHome<T>(home: string, run: () => Promise<T>): Promise<T> {
	const previousHome = process.env.HOME;
	const previousUserProfile = process.env.USERPROFILE;
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	try {
		return await run();
	} finally {
		if (previousHome === undefined) {
			delete process.env.HOME;
		} else {
			process.env.HOME = previousHome;
		}
		if (previousUserProfile === undefined) {
			delete process.env.USERPROFILE;
		} else {
			process.env.USERPROFILE = previousUserProfile;
		}
	}
}
