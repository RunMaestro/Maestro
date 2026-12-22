/**
 * Wire shape for the `reorder_tab` message - the CLI half of dragging a tab
 * along the strip (`maestro-cli tab move`).
 *
 * The tab is named by ID and the renderer finds where it is: the list the CLI
 * can read comes from the saved state, which lags the strip by seconds, so a
 * position taken from it could name a different tab. The answer is a round trip
 * for the same reason `star_tab` is: only the renderer knows what moved.
 */

export interface ReorderTabResult {
	success: boolean;
	/** Place among the agent's AI chips before the move, 0-based. Set on success. */
	fromIndex?: number;
	/** Place after the move. Equal to `fromIndex` when the tab was already there. */
	toIndex?: number;
	/** Why nothing moved. Set only when `success` is false. */
	error?: string;
}

/**
 * Coerce whatever the renderer answered into a {@link ReorderTabResult}. Runs in
 * the main process, which must never forward a half-formed success.
 */
export function normalizeReorderTabResult(raw: unknown): ReorderTabResult {
	if (!raw || typeof raw !== 'object') {
		return { success: false, error: 'Invalid move tab response' };
	}
	const { success, fromIndex, toIndex, error } = raw as Record<string, unknown>;
	if (success === true && typeof fromIndex === 'number' && typeof toIndex === 'number') {
		return { success: true, fromIndex, toIndex };
	}
	return { success: false, error: typeof error === 'string' && error ? error : 'Move tab failed' };
}
