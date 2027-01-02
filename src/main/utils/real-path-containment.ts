/**
 * Real-path containment for the main process: whether a path stays inside a root once the file system has
 * resolved its symlinks. The lexical check for an UNTRUSTED relative path is `normalizeRootRelativePath()` in
 * `src/shared/pathContainment.ts` (no `..` escape, nothing absolute); this is the check after it, the one a
 * symlink inside the root cannot get past. Used by the web bridge's protected-path guard, by Dataview's
 * `dataview:readInRoot` (`dv.io.load`), and, for writes, by Sketch Book's Save to project and `sketch_export`.
 */

import * as fs from 'fs';
import * as path from 'path';
import { normalizeRootRelativePath } from '../../shared/pathContainment';
import { realpathThroughAncestor } from '../../shared/pathUtils';

/** Error codes that mean "nothing readable there", not a broken file system. */
const MISSING_PATH_CODES = new Set(['ENOENT', 'ENOTDIR', 'ELOOP']);

/** `p` case-folded on the platforms whose file systems are case-insensitive by default (macOS, Windows). */
export function foldPathCase(p: string, platform: NodeJS.Platform = process.platform): string {
	return platform === 'darwin' || platform === 'win32' ? p.toLowerCase() : p;
}

/**
 * Resolve symlinks through the nearest existing ancestor (sync), so a not-yet-created file under a symlinked
 * folder resolves to where it would land. Defined in `src/shared/pathUtils.ts` (the shared libraries judge
 * paths the same way); re-exported so main keeps one import for the whole real-path trio.
 */
export { realpathThroughAncestor };

function isWindowsStylePath(p: string): boolean {
	return /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith('\\\\');
}

/** Whether absolute path `child` is `parent` or inside it, compared as given (fold and resolve first). */
export function isPathWithin(child: string, parent: string): boolean {
	const windows = isWindowsStylePath(child) || isWindowsStylePath(parent);
	const norm = (p: string): string => {
		// Convert backslashes only for Windows-style paths; on POSIX a backslash is
		// a literal filename character and must not fold a sibling into a descendant.
		const slashNormalized = windows ? p.replace(/\\/g, '/') : p;
		return slashNormalized.replace(/\/+$/, '') || '/';
	};
	const c = norm(child);
	const p = norm(parent);
	if (c === p) return true;
	// Use POSIX relative so case stays exact as given: on Windows, `path.relative`
	// folds case internally and overrides a caller's explicit case-sensitive check.
	const rel = path.posix.relative(p, c);
	return rel !== '' && rel !== '..' && !rel.startsWith('../') && !path.posix.isAbsolute(rel);
}

/** Where a root-relative path really points. */
export type RealPathInRoot =
	/** `realRelativePath`: `realPath` relative to the real root, `/`-separated (where a symlink landed). */
	| { kind: 'inside'; realPath: string; realRelativePath: string }
	| { kind: 'outside'; realPath: string }
	/** Nothing there, a dangling link, or a link loop. */
	| { kind: 'missing' };

/**
 * Where `relativePath` (a `/`-separated path already inside the root lexically) really points beneath
 * `root`: the root and the path are both resolved with `realpath`, so a symlink anywhere on the path counts
 * by its target, and the real path must stay inside the real root. Read `realPath`, never the joined path, so
 * what was checked is what is read. Throws when the root itself cannot be resolved.
 */
export async function resolvePathInRealRoot(
	root: string,
	relativePath: string,
	platform: NodeJS.Platform = process.platform
): Promise<RealPathInRoot> {
	const realRoot = await fs.promises.realpath(root);
	let realPath: string;
	try {
		realPath = await fs.promises.realpath(path.join(root, ...relativePath.split('/')));
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code && MISSING_PATH_CODES.has(code)) return { kind: 'missing' };
		throw error;
	}
	const inside = isPathWithin(foldPathCase(realPath, platform), foldPathCase(realRoot, platform));
	if (!inside) return { kind: 'outside', realPath };
	const realRelativePath = path.relative(realRoot, realPath).split(path.sep).join('/');
	return { kind: 'inside', realPath, realRelativePath };
}

/** Where a file named beneath a root would be written. */
export type WriteTargetInRoot =
	/** `target`: the absolute path to write, the root as given joined with the normalized path. */
	| { kind: 'inside'; target: string }
	/** The path names the root itself, so there is no file name. */
	| { kind: 'root' }
	/** `..`, absolute, or drive-qualified: it climbs out before the file system is consulted. */
	| { kind: 'outside-lexically' }
	/** Lexically inside, but a symlink on the way (or at the target) resolves outside the real root. */
	| { kind: 'outside-real'; target: string };

/**
 * Where a file named by an UNTRUSTED relative path would be written beneath `root`, which may not exist
 * yet: the lexical check (`normalizeRootRelativePath()`), then the real one, with symlinks resolved through
 * the nearest existing ancestor, so a symlinked folder (or a link at the target) that points elsewhere is
 * refused. Write `target` with a temp file and a rename (`atomicWriteFile()`): a rename replaces a link
 * left at the target after this check instead of following it. Synchronous, like `realpathThroughAncestor()`.
 */
export function resolveWriteTargetInRoot(
	root: string,
	relativePath: string,
	platform: NodeJS.Platform = process.platform
): WriteTargetInRoot {
	const relative = normalizeRootRelativePath(relativePath);
	if (relative === null) return { kind: 'outside-lexically' };
	if (relative === '') return { kind: 'root' };
	const target = path.join(root, ...relative.split('/'));
	const realRoot = foldPathCase(realpathThroughAncestor(path.resolve(root)), platform);
	if (!isPathWithin(foldPathCase(realpathThroughAncestor(target), platform), realRoot)) {
		return { kind: 'outside-real', target };
	}
	return { kind: 'inside', target };
}
