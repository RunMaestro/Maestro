/**
 * The data directory of a desktop that runs beside a headless host (`src/shared/hostAttach.ts`).
 *
 * The user's settings are copied in fresh at every attached launch, so it looks and behaves like
 * the Maestro they know. What would make a second Maestro on this computer act on its own is
 * switched off in the copy: the host already does it. Nothing is ever written to the host's files.
 */

import * as fs from 'fs';
import * as path from 'path';

import { atomicWriteFileSync } from '../../shared/crossProcessLock';
import {
	FEDERATION_AUTO_MOVE_SETTING,
	FEDERATION_HOSTING_DEFAULT_OFF_MIGRATION_MARKER,
} from '../../shared/federationAuto';
import {
	ATTACHED_PROFILE_DIR_NAME,
	LOCAL_HOST_STATION_ID,
	LOCAL_HOST_STATION_NAME,
} from '../../shared/hostAttach';
import {
	LEADERBOARD_OUTBOX_KEY,
	LEADERBOARD_UNCOMMITTED_KEY,
} from '../../shared/leaderboardLedger';
import { HOSTED_AGENTS_SETTING } from '../../shared/maestro-lib/agents/lift-pointer';
import { resolveMaestroPaths } from '../../shared/maestro-lib/paths/resolve';
import { isRecord } from '../../shared/typeGuards';
import { CHECKIN_ID_FILE } from '../checkin';

export const attachedProfileDir = (hostDir: string): string =>
	path.join(hostDir, ATTACHED_PROFILE_DIR_NAME);

/** Encore Features that act by themselves. The host runs them, or they watch the whole computer. */
const HOST_ONLY_FEATURES = ['maestroCue', 'pianola', 'computerHistory'] as const;

/** The host's settings as the attached desktop should see them. */
export function attachedSettings(host: Record<string, unknown>): Record<string, unknown> {
	const {
		// Owed to the leaderboard by the host's own install: a copy would be submitted twice.
		[LEADERBOARD_OUTBOX_KEY]: _outbox,
		[LEADERBOARD_UNCOMMITTED_KEY]: _uncommitted,
		...settings
	} = host;
	return {
		...settings,
		[HOSTED_AGENTS_SETTING]: true,
		[FEDERATION_AUTO_MOVE_SETTING]: false,
		[FEDERATION_HOSTING_DEFAULT_OFF_MIGRATION_MARKER]: true,
		// The host may be serving that address and port.
		persistentWebLink: false,
		webInterfaceUseCustomPort: false,
		encoreFeatures: {
			...(isRecord(host.encoreFeatures) ? host.encoreFeatures : {}),
			...Object.fromEntries(HOST_ONLY_FEATURES.map((feature) => [feature, false])),
		},
	};
}

function readSettings(hostDir: string): Record<string, unknown> {
	try {
		// Not `<hostDir>/maestro-settings.json`: the user may keep their settings in a synced folder.
		const { settingsFile } = resolveMaestroPaths({ env: { MAESTRO_USER_DATA: hostDir } });
		const raw: unknown = JSON.parse(fs.readFileSync(settingsFile, 'utf-8'));
		return isRecord(raw) ? raw : {};
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
		throw error;
	}
}

/** One computer is one install: the check-in must not count the attached desktop as another. */
function shareInstallId(hostDir: string, dir: string): void {
	try {
		fs.copyFileSync(path.join(hostDir, CHECKIN_ID_FILE), path.join(dir, CHECKIN_ID_FILE));
	} catch (error) {
		// No desktop has opened on the host's directory yet, so there is no id to share.
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
	}
}

/** Make the profile ready for a launch, and return its directory. */
export function prepareAttachedProfile(hostDir: string): string {
	const dir = attachedProfileDir(hostDir);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	// The settings hold environment values: owner-only, like the file they come from may not be.
	const write = (name: string, value: unknown): void =>
		atomicWriteFileSync(path.join(dir, name), JSON.stringify(value, null, '\t'), { mode: 0o600 });
	write('maestro-settings.json', attachedSettings(readSettings(hostDir)));
	write('federation-stations.json', {
		version: 1,
		stations: [{ remoteId: LOCAL_HOST_STATION_ID, name: LOCAL_HOST_STATION_NAME, linked: true }],
	});
	shareInstallId(hostDir, dir);
	return dir;
}
