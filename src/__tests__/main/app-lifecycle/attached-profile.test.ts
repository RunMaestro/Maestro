import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
	attachedProfileDir,
	prepareAttachedProfile,
} from '../../../main/app-lifecycle/attached-profile';

describe('the profile of a desktop beside a headless host', () => {
	let hostDir: string;
	const settingsFile = () => path.join(hostDir, 'maestro-settings.json');
	const readProfile = (name: string) =>
		JSON.parse(fs.readFileSync(path.join(attachedProfileDir(hostDir), name), 'utf-8'));

	beforeEach(() => {
		hostDir = fs.mkdtempSync(path.join(os.tmpdir(), 'attached-profile-'));
	});
	afterEach(() => {
		fs.rmSync(hostDir, { recursive: true, force: true });
	});

	it('keeps the look of the host and switches off what the host already does', () => {
		const host = {
			activeThemeId: 'nord',
			federationHostedAgents: false,
			persistentWebLink: true,
			webInterfaceUseCustomPort: true,
			encoreFeatures: { maestroCue: true, pianola: true, computerHistory: true, usageStats: true },
		};
		fs.writeFileSync(settingsFile(), JSON.stringify(host));

		expect(prepareAttachedProfile(hostDir)).toBe(attachedProfileDir(hostDir));

		expect(readProfile('maestro-settings.json')).toMatchObject({
			activeThemeId: 'nord',
			federationHostedAgents: true,
			persistentWebLink: false,
			webInterfaceUseCustomPort: false,
			encoreFeatures: {
				maestroCue: false,
				pianola: false,
				computerHistory: false,
				usageStats: true,
			},
		});
		expect(JSON.parse(fs.readFileSync(settingsFile(), 'utf-8'))).toEqual(host);
	});

	it('takes the settings of the host again at every launch, and links the host', () => {
		fs.writeFileSync(settingsFile(), JSON.stringify({ activeThemeId: 'nord' }));
		prepareAttachedProfile(hostDir);
		fs.writeFileSync(settingsFile(), JSON.stringify({ activeThemeId: 'dracula' }));
		prepareAttachedProfile(hostDir);

		expect(readProfile('maestro-settings.json').activeThemeId).toBe('dracula');
		expect(readProfile('federation-stations.json').stations).toEqual([
			expect.objectContaining({ remoteId: 'local:host', linked: true }),
		]);
	});

	it('reports as the install it belongs to, and leaves the time that install still owes', () => {
		const hostFile = path.join(hostDir, 'checkin-id.json');
		fs.writeFileSync(
			settingsFile(),
			JSON.stringify({
				autoRunStats: { totalRuns: 4 },
				leaderboardDeltaOutbox: [{ id: 'a', deltaMs: 60_000, deltaRuns: 1, queuedAt: 1 }],
				leaderboardUncommittedAutoRunMs: 90_000,
			})
		);
		// A host no desktop has opened yet has no id: that must not stop the launch.
		prepareAttachedProfile(hostDir);
		fs.writeFileSync(hostFile, JSON.stringify({ installId: 'the-host' }));
		prepareAttachedProfile(hostDir);

		expect(readProfile('checkin-id.json')).toEqual({ installId: 'the-host' });
		const settings = readProfile('maestro-settings.json');
		expect(settings.autoRunStats).toEqual({ totalRuns: 4 });
		expect(settings).not.toHaveProperty('leaderboardDeltaOutbox');
		expect(settings).not.toHaveProperty('leaderboardUncommittedAutoRunMs');
	});

	it('refuses settings it cannot read rather than opening with none', () => {
		fs.writeFileSync(settingsFile(), '{ not json');
		expect(() => prepareAttachedProfile(hostDir)).toThrow();
	});
});
