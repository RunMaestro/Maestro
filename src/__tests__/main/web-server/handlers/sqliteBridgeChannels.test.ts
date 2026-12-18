/**
 * The SQLite viewer over the web interface.
 *
 * The bridge allowlist (`bridgeDenyList.ts`) is an exact inventory, so a new
 * `sqlite:*` channel is NOT reachable from a browser until someone lists it.
 * Query export, query history, the change Log and transactions shipped without
 * their entries and failed in the browser build. This test reads every channel
 * the main process registers, and requires each one to be either on the
 * allowlist or excluded below with a reason.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import {
	isRemoteEventAllowed,
	isRemoteMethodAllowed,
} from '../../../../main/web-server/handlers/bridgeDenyList';
import { SQLITE_STATEMENT_LOGGED_CHANNEL } from '../../../../shared/sqlite/statementLog';

const HANDLERS_PATH = path.join(__dirname, '../../../../main/ipc/handlers/sqlite.ts');

/** SQLite channels a browser must not reach, each with the reason. Empty today. */
const DESKTOP_ONLY_SQLITE_CHANNELS: Record<string, string> = {};

function handledSqliteChannels(): string[] {
	const source = fs.readFileSync(HANDLERS_PATH, 'utf-8');
	return [
		...new Set(
			[...source.matchAll(/ipcMain\.handle\(\s*['"`](sqlite:[\w-]+)['"`]/g)].map((m) => m[1])
		),
	].sort();
}

describe('sqlite channels over the web bridge', () => {
	const channels = handledSqliteChannels();

	it('finds the channels it is meant to guard', () => {
		// A scan that silently matches nothing would pass every check below.
		expect(channels).toContain('sqlite:open');
		expect(channels).toContain('sqlite:exportQuery');
		expect(channels.length).toBeGreaterThanOrEqual(27);
	});

	it('allows every sqlite channel or excludes it with a reason', () => {
		const unaccounted = channels.filter(
			(channel) => !isRemoteMethodAllowed(channel) && !DESKTOP_ONLY_SQLITE_CHANNELS[channel]
		);
		expect(unaccounted).toEqual([]);
	});

	it('pushes the change Log refresh to a browser client', () => {
		expect(isRemoteEventAllowed(SQLITE_STATEMENT_LOGGED_CHANNEL)).toBe(true);
	});
});
