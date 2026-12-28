/**
 * Hosted agents over the web interface.
 *
 * A hosted agent's turns, tabs, queue, History and Auto Run all go through
 * `federation:act` and come back on `federation:event`. With no `federation:*`
 * channel on the bridge allowlist (`bridgeDenyList.ts`), a hosted agent sat in
 * a browser's Left Bar but never updated, and every send to it was refused,
 * while the same agent over plain SSH worked. This test reads every channel the
 * preload uses and requires each to be on the allowlist or excluded below with
 * a reason, so a new hosted-agent channel cannot be left off again.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import {
	isRemoteEventAllowed,
	isRemoteMethodAllowed,
} from '../../../../main/web-server/handlers/bridgeDenyList';

const PRELOAD_PATH = path.join(__dirname, '../../../../main/preload/federation.ts');

/** Federation channels a browser must not reach, each with the reason. */
const DESKTOP_ONLY_FEDERATION_CHANNELS: Record<string, string> = {
	'federation:lift': 'Move to Host changes where an agent lives; desktop + CLI only',
	'federation:unlift': 'Bring Home changes where an agent lives; desktop + CLI only',
	'federation:comeHome': 'moves every hosted agent home; desktop + CLI only',
	'federation:setupHost': 'installs and starts a host over SSH; desktop + CLI only',
	'federation:stopHost': 'stops or removes a host over SSH; desktop + CLI only',
	'federation:autoRun': 'automatic Federation is host administration',
	'federation:migrateStations': 'one-time desktop localStorage migration; desktop only',
	'federation:listPairedStations': 'paired station management is desktop + CLI only',
	'federation:removePairedStation': 'unpairing a station is desktop + CLI only',
	'federation:pairStatus': 'Zero-SSH station pairing is desktop + CLI only',
	'federation:pairStart': 'Zero-SSH station discovery is desktop + CLI only',
	'federation:pairStop': 'Zero-SSH station discovery is desktop + CLI only',
	'federation:pairImport': 'Zero-SSH invitation import is desktop + CLI only',
	'federation:pairRequest': 'Zero-SSH pairing requests are desktop + CLI only',
	'federation:pairSubmit': 'Zero-SSH PIN verification is desktop + CLI only',
	'federation:pairCancel': 'Zero-SSH pairing cancel is desktop + CLI only',
	'federation:pairState': 'push of desktop-only Zero-SSH pairing state',
};

function channelsIn(source: string, pattern: RegExp): string[] {
	return [...new Set([...source.matchAll(pattern)].map((match) => match[1]))].sort();
}

describe('federation channels over the web bridge', () => {
	const source = fs.readFileSync(PRELOAD_PATH, 'utf-8');
	const methods = channelsIn(source, /ipcRenderer\.invoke\(\s*['"`](federation:[\w-]+)['"`]/g);
	const events = channelsIn(source, /subscribeIpc\(\s*['"`](federation:[\w-]+)['"`]/g);

	it('finds the channels it is meant to guard', () => {
		// A scan that silently matches nothing would pass every check below.
		expect(methods).toContain('federation:act');
		expect(events).toContain('federation:event');
	});

	it('allows every federation method or excludes it with a reason', () => {
		const unaccounted = methods.filter(
			(channel) => !isRemoteMethodAllowed(channel) && !DESKTOP_ONLY_FEDERATION_CHANNELS[channel]
		);
		expect(unaccounted).toEqual([]);
	});

	it('allows every federation push or excludes it with a reason', () => {
		const unaccounted = events.filter(
			(channel) => !isRemoteEventAllowed(channel) && !DESKTOP_ONLY_FEDERATION_CHANNELS[channel]
		);
		expect(unaccounted).toEqual([]);
	});

	it('does not both allow and exclude a channel', () => {
		const contradictory = Object.keys(DESKTOP_ONLY_FEDERATION_CHANNELS).filter(
			(channel) => isRemoteMethodAllowed(channel) || isRemoteEventAllowed(channel)
		);
		expect(contradictory).toEqual([]);
	});

	it('lets a browser drive a hosted agent and receive its live state', () => {
		for (const channel of [
			'federation:act',
			'federation:snapshot',
			'federation:transcript',
			'federation:historyPage',
		]) {
			expect(isRemoteMethodAllowed(channel)).toBe(true);
		}
		expect(isRemoteEventAllowed('federation:event')).toBe(true);
		expect(isRemoteEventAllowed('federation:reset')).toBe(true);
	});

	it('keeps host lifecycle off the bridge', () => {
		for (const channel of [
			'federation:lift',
			'federation:unlift',
			'federation:setupHost',
			'federation:stopHost',
		]) {
			expect(isRemoteMethodAllowed(channel)).toBe(false);
		}
	});
});
