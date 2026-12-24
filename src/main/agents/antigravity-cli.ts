/**
 * Reading what the Antigravity CLI (`agy`) prints when it answers a command
 * itself (`-p /skills`, `usage`): its version and its JSON result object.
 */

/** The JSON result object in agy's output, or null. */
export function readAgyResult(stdout: string): Record<string, unknown> | null {
	const text = stdout.trim();
	const candidates = [text, ...text.split('\n').reverse()];
	for (const candidate of candidates) {
		const start = candidate.indexOf('{');
		if (start === -1) continue;
		try {
			const parsed = JSON.parse(candidate.slice(start));
			if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>;
		} catch {
			// A warning line, or a line of a multi-line document; keep looking.
		}
	}
	return null;
}

/** The version in `agy --version` output (`1.5.24`), or null. */
export function readAgyVersion(stdout: string): string | null {
	return stdout.match(/\b(\d+\.\d+\.\d+)\b/)?.[1] ?? null;
}
