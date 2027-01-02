/**
 * One line for where a model's files live.
 *
 * A multi-file model (an ONNX graph, its data file, four tokenizer files) used
 * to print every absolute path under its row, so six lines that differ only in
 * the last segment pushed the Download button off the row it belongs to. The
 * folder those files share says the same thing in one line, and it is the path
 * a person opens or deletes.
 */

export interface InstallPathSummary {
	/** The file itself for a one-file model, otherwise the folder every file is under. */
	location: string;
	fileCount: number;
}

const SEPARATORS = /[/\\]/;

/**
 * `null` when there is nothing to show, or when the files share no folder (two
 * drives): the caller then lists each path, which is still the truth.
 */
export function summarizeInstallPaths(paths: readonly string[]): InstallPathSummary | null {
	if (paths.length === 0) return null;
	if (paths.length === 1) return { location: paths[0], fileCount: 1 };

	const separator = paths[0].includes('\\') && !paths[0].includes('/') ? '\\' : '/';
	const folders = paths.map((path) => path.split(SEPARATORS).slice(0, -1));
	let shared = folders[0];
	for (const folder of folders.slice(1)) {
		let length = 0;
		while (length < shared.length && length < folder.length && shared[length] === folder[length]) {
			length += 1;
		}
		shared = shared.slice(0, length);
	}
	// A lone empty segment is the POSIX root: "/" is shared by every path and names nothing.
	if (shared.length === 0 || (shared.length === 1 && shared[0] === '')) return null;
	return { location: shared.join(separator), fileCount: paths.length };
}
