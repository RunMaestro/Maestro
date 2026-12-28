/**
 * Comparing two directory paths the way the user means them.
 *
 * Pure and CLI-safe: the renderer uses it to decide whether a working-directory
 * edit is a real move, and both the renderer and `maestro-cli` use it to match
 * a requested Files panel root against the agent's additional directories.
 */

/**
 * Drop trailing separators so `/a/b/` and `/a/b` compare equal. A bare root
 * keeps one: `/` stays `/`, and `C:\` stays `C:\` rather than becoming the
 * drive-relative `C:`.
 */
export function trimTrailingSeparators(p: string): string {
	const trimmed = p.replace(/[/\\]+$/, '');
	if (!trimmed) return p;
	if (/^[a-zA-Z]:$/.test(trimmed)) return trimmed + p.charAt(trimmed.length);
	return trimmed;
}

/**
 * The form of a path used for comparison. A path that starts with `/` is
 * POSIX: case-sensitive, and a backslash in it is an ordinary character. Any
 * other path is Windows (`C:\...`, `\\server\share`): lowercased with forward
 * slashes, because Windows matches paths case-insensitively and accepts either
 * separator. Each mapping is one character to one, so a prefix length measured
 * here also holds for the original string.
 */
export function comparablePath(p: string): string {
	const trimmed = trimTrailingSeparators(p);
	return trimmed.startsWith('/') ? trimmed : trimmed.replace(/\\/g, '/').toLowerCase();
}

/**
 * Whether two paths name the same directory: trailing separators are ignored,
 * and Windows paths compare case-insensitively. Use this, not `===`, when
 * deciding whether a user-entered directory differs from the agent's current
 * one, so `/a/b/` is not reported as a move away from `/a/b`.
 */
export function isSameDirectory(a: string | undefined, b: string | undefined): boolean {
	return comparablePath(a ?? '') === comparablePath(b ?? '');
}
