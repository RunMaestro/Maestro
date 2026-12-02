/**
 * Cache directory tagging (https://bford.info/cachedir/).
 *
 * Cargo, and many other build tools, drop a `CACHEDIR.TAG` file into every
 * cache or build-output folder they create (`target/`, a `CARGO_HOME`
 * registry, and so on). A folder holding that file is regenerated data, never
 * something a person wrote, so a scan that only wants authored documents can
 * stop at it without knowing which tool made it or what the folder is called.
 *
 * Detection is by file name only. The spec suggests also reading the
 * signature line, but that costs a read per tagged folder and cannot be done
 * inside the single remote `find` the SSH scan runs; nobody names an authored
 * file `CACHEDIR.TAG` by accident.
 */

/** The marker file name, exactly as the spec spells it. */
export const CACHEDIR_TAG_FILE = 'CACHEDIR.TAG';

/** Whether a folder whose entries have these names is a tagged cache folder. */
export function isCacheTaggedListing(names: Iterable<string>): boolean {
	for (const name of names) {
		if (name === CACHEDIR_TAG_FILE) return true;
	}
	return false;
}

/**
 * Drop every path that lies inside a tagged cache folder.
 *
 * `relativePaths` is a flat file listing (`/`-separated, relative to the scan
 * root, an optional leading `./` allowed) that still includes the
 * `CACHEDIR.TAG` files themselves, as a remote `find` returns it. A tag at the
 * scan root is ignored: the root is what the caller asked to see.
 */
export function withoutCacheTaggedPaths(relativePaths: readonly string[]): string[] {
	const normalize = (p: string) => p.replace(/^\.\//, '');
	const taggedDirs: string[] = [];
	for (const raw of relativePaths) {
		const p = normalize(raw);
		const cut = p.lastIndexOf('/');
		if (cut > 0 && p.slice(cut + 1) === CACHEDIR_TAG_FILE) taggedDirs.push(`${p.slice(0, cut)}/`);
	}
	if (taggedDirs.length === 0) return [...relativePaths];
	return relativePaths.filter((raw) => {
		const p = normalize(raw);
		return !taggedDirs.some((dir) => p.startsWith(dir));
	});
}
