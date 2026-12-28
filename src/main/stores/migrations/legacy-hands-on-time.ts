/**
 * Legacy Hands-on Time Migration
 *
 * Hands-on time moved from `globalStats.totalActiveTimeMs` to its own
 * `totalActiveTimeMs` setting in February 2026. The renderer was meant to copy
 * the old value across the first time the new key was missing, but the new key
 * is never missing: `SETTINGS_DEFAULTS` gives it `0`, and electron-store merges
 * defaults into the store before the renderer reads it. So the copy never ran
 * for anyone, every install restarted its hands-on clock from zero, and the
 * time recorded before the split sat unused in `globalStats`.
 *
 * This folds that old time into the counter once. It ADDS rather than copies:
 * the counter has been growing since the split, and the two spans do not
 * overlap (nothing has written `globalStats` since). The sum and the marker go
 * in one write, so a crash cannot add the old time twice. `globalStats` itself
 * is left in place.
 */

import type Store from 'electron-store';

import { logger } from '../../utils/logger';
import type { MaestroSettings } from '../types';

/** Settings key marking the one-time fold as done. */
export const LEGACY_HANDS_ON_TIME_MIGRATION_MARKER = 'migration_legacyHandsOnTimeV1';

function finiteMs(value: unknown): number {
	return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/** Add the pre-split hands-on time to `totalActiveTimeMs`, once. */
export function migrateLegacyHandsOnTime(store: Store<MaestroSettings>): void {
	if (store.get(LEGACY_HANDS_ON_TIME_MIGRATION_MARKER)) return;

	const legacy = store.get('globalStats') as { totalActiveTimeMs?: unknown } | undefined;
	const legacyMs = finiteMs(legacy?.totalActiveTimeMs);
	if (legacyMs === 0) {
		store.set(LEGACY_HANDS_ON_TIME_MIGRATION_MARKER, true);
		return;
	}

	const currentMs = finiteMs(store.get('totalActiveTimeMs'));
	const totalActiveTimeMs = currentMs + legacyMs;
	store.set({ totalActiveTimeMs, [LEGACY_HANDS_ON_TIME_MIGRATION_MARKER]: true });
	logger.info(
		`Legacy hands-on time migration complete - added ${legacyMs}ms recorded before the setting split (now ${totalActiveTimeMs}ms)`,
		'Migration'
	);
}
