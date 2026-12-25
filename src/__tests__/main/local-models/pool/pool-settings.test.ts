/**
 * The pool settings belong to one computer. The promise under test: a change is
 * written to Maestro's own data folder and never to the settings file, which
 * several desktops may share.
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('../../../../main/utils/app-user-data', () => ({ getAppUserDataDir: () => state.dir }));
vi.mock('../../../../main/utils/logger', () => ({
	logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { POOL_SETTINGS_FILE } from '../../../../shared/local-models/pool';

let settings: typeof import('../../../../main/local-models/pool/pool-settings');

beforeEach(async () => {
	state.dir = mkdtempSync(path.join(os.tmpdir(), 'maestro-pool-'));
	vi.resetModules();
	settings = await import('../../../../main/local-models/pool/pool-settings');
});

afterEach(() => rmSync(state.dir, { recursive: true, force: true }));

describe('pool settings', () => {
	it('shares nothing until asked, then keeps every change in its own file', async () => {
		await expect(settings.readPoolSettings()).resolves.toEqual({ share: false, members: [] });
		const heard = vi.fn();
		const stop = settings.onPoolSettingsChanged(heard);

		await settings.changePoolSettings({ share: true });
		const saved = await settings.changePoolSettings({
			member: { remoteId: 'r1', included: true },
		});
		expect(saved).toEqual({ share: true, members: ['r1'] });
		expect(heard).toHaveBeenLastCalledWith(saved);
		expect(readdirSync(state.dir)).toEqual([POOL_SETTINGS_FILE]);
		expect(JSON.parse(readFileSync(path.join(state.dir, POOL_SETTINGS_FILE), 'utf8'))).toEqual(
			saved
		);

		stop();
		await settings.changePoolSettings({ member: { remoteId: 'r1', included: false } });
		expect(heard).toHaveBeenCalledTimes(2);
		await expect(settings.readPoolSettings()).resolves.toEqual({ share: true, members: [] });
	});

	it('refuses a paired device and a request that changes nothing', async () => {
		await expect(
			settings.changePoolSettings({ member: { remoteId: 'paired:phone', included: true } })
		).rejects.toThrow(/only an SSH remote can/);
		for (const request of [null, {}, { share: 'yes' }, { member: { remoteId: 'r1' } }]) {
			await expect(settings.changePoolSettings(request)).rejects.toThrow(/Nothing to change/);
		}
		expect(readdirSync(state.dir)).toEqual([]);
	});
});
