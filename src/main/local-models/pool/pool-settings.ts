/**
 * Whether this computer shares its models, and which machines it may ask.
 *
 * Kept in Maestro's own data folder, not in the settings file: that file can sit
 * in a Storage Location several desktops share, and sharing one computer must
 * never share another. The Maestro Pool card and `maestro-cli models pool` both
 * change it here.
 */

import path from 'path';

import {
	DEFAULT_POOL_SETTINGS,
	parsePoolSettings,
	parsePoolSettingsChange,
	POOL_NAME,
	POOL_SETTINGS_FILE,
	withPoolMember,
	type PoolSettings,
} from '../../../shared/local-models/pool';
import { getAppUserDataDir } from '../../utils/app-user-data';
import { createJsonStoreFile } from '../../utils/json-store-file';

const file = createJsonStoreFile<PoolSettings>({
	filePath: () => path.join(getAppUserDataDir(), POOL_SETTINGS_FILE),
	empty: () => ({ ...DEFAULT_POOL_SETTINGS }),
	parse: parsePoolSettings,
	logContext: '[MaestroPool]',
});

const listeners = new Set<(settings: PoolSettings) => void>();

export function readPoolSettings(): Promise<PoolSettings> {
	return file.read((settings) => settings);
}

/** Apply one change from the card or the CLI, and answer the settings as saved. */
export async function changePoolSettings(request: unknown): Promise<PoolSettings> {
	const change = parsePoolSettingsChange(request);
	if (!change) throw new Error('Nothing to change: pass share or a member.');
	const saved = await file.update((settings) => {
		let next = change.share === undefined ? settings : { ...settings, share: change.share };
		if (change.member) {
			const { remoteId, included } = change.member;
			next = withPoolMember(next, remoteId, included);
			if (included && !next.members.includes(remoteId)) {
				throw new Error(`A paired device cannot join the ${POOL_NAME}: only an SSH remote can.`);
			}
		}
		return { store: next, result: next };
	});
	for (const listener of [...listeners]) listener(saved);
	return saved;
}

/** Called after every change, whoever made it. Returns the unsubscribe. */
export function onPoolSettingsChanged(listener: (settings: PoolSettings) => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}
