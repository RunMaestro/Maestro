/**
 * Wire shape for the `star_tab` message - the CLI half of the tab's Star /
 * Unstar action (`maestro-cli tab star`).
 *
 * A round trip rather than a fire-and-forget send: only the renderer knows
 * whether the tab exists and has a provider session to star, so only it can
 * say whether the star took. Before this, main answered success as soon as the
 * IPC was sent, and a refused star still printed a check.
 */

export interface StarTabResult {
	success: boolean;
	/** Why the star was refused or failed. Set only when `success` is false. */
	error?: string;
}

/**
 * Coerce whatever the renderer answered into a {@link StarTabResult}. Runs in
 * the main process, which must never forward a half-formed success.
 */
export function normalizeStarTabResult(raw: unknown): StarTabResult {
	if (!raw || typeof raw !== 'object') {
		return { success: false, error: 'Invalid star tab response' };
	}
	const candidate = raw as Record<string, unknown>;
	if (candidate.success === true) return { success: true };
	return {
		success: false,
		error:
			typeof candidate.error === 'string' && candidate.error ? candidate.error : 'Star tab failed',
	};
}
