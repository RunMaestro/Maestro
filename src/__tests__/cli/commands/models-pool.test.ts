/** `maestro-cli models pool`: the status read, and what each write sends the desktop. */

import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

const state = vi.hoisted(() => ({
	pool: { share: false, members: [] as string[] },
	writeSettingValue: vi.fn(),
}));

vi.mock('../../../cli/services/maestro-client', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../cli/services/maestro-client')>()),
	withMaestroClient: vi.fn(),
}));
vi.mock('../../../cli/services/local-model-settings', () => ({
	readPoolSettings: () => state.pool,
}));
vi.mock('../../../cli/services/storage', () => ({
	readSshRemotes: () => [{ id: 'r1', name: 'studio' }],
	resolveSshRemoteId: (ref: string) => {
		if (ref === 'studio' || ref === 'r1') return 'r1';
		throw new Error(`SSH remote not found: ${ref}`);
	},
	writeSettingValue: state.writeSettingValue,
}));

import {
	modelsPoolAdd,
	modelsPoolRemove,
	modelsPoolSet,
	modelsPoolStatus,
} from '../../../cli/commands/models-pool';
import { withMaestroClient } from '../../../cli/services/maestro-client';
import { ExitCode } from '../../../cli/exit-codes';
import type { PoolReport, PoolSettings } from '../../../shared/local-models/pool';

const REPORT: PoolReport = {
	share: true,
	onBattery: true,
	holdOnBattery: true,
	jobs: 1,
	members: [
		{
			remoteId: 'r1',
			name: 'studio',
			state: 'ready',
			models: [{ id: 'qwen', name: 'Qwen', loaded: true }],
		},
		{ remoteId: 'r2', name: 'attic', state: 'offline', detail: 'no route to host', models: [] },
	],
	models: [{ id: 'qwen', name: 'Qwen', kind: 'text-gen', here: true, members: ['studio'] }],
};

let log: MockInstance;
let exit: MockInstance;
const printed = () => log.mock.calls.map(([line]) => String(line)).join('\n');

function reply(body: Record<string, unknown>) {
	const sendCommand = vi.fn(async () => body);
	vi.mocked(withMaestroClient).mockImplementation(async (action) =>
		action({ sendCommand } as never)
	);
	return sendCommand;
}

beforeEach(() => {
	state.pool = { share: false, members: [] };
	state.writeSettingValue.mockReset();
	log = vi.spyOn(console, 'log').mockImplementation(() => {});
	vi.spyOn(console, 'error').mockImplementation(() => {});
	exit = vi.spyOn(process, 'exit').mockImplementation((code) => {
		throw new Error(`exit ${code}`);
	});
});

afterEach(() => vi.restoreAllMocks());

describe('models pool status', () => {
	it('prints each computer with its state, and the whole report as JSON', async () => {
		const sendCommand = reply({ success: true, report: REPORT });
		await modelsPoolStatus({});
		expect(sendCommand).toHaveBeenCalledWith(
			{ type: 'local_models_pool_status' },
			'local_models_pool_status_result',
			expect.any(Number)
		);
		expect(printed()).toMatch(/studio.*Ready/);
		expect(printed()).toMatch(/attic.*Not connected.*no route to host/);

		log.mockClear();
		await modelsPoolStatus({ json: true });
		expect(JSON.parse(printed())).toEqual({ success: true, ...REPORT });
	});

	it('fails when the desktop could not read the pool', async () => {
		reply({ success: false, error: 'nope' });
		await expect(modelsPoolStatus({ json: true })).rejects.toThrow('exit');
	});
});

const SHARED: PoolSettings = { share: true, members: ['r1'] };
const sent = (change: object) => [
	{ type: 'local_models_pool_set', change },
	'local_models_pool_set_result',
];

describe('models pool set', () => {
	it('shares through the desktop, and writes the battery hold as a setting', async () => {
		const sendCommand = reply({ success: true, settings: SHARED });
		await modelsPoolSet({ share: 'on', holdOnBattery: 'off', json: true });
		expect(sendCommand).toHaveBeenCalledWith(...sent({ share: true }));
		expect(state.writeSettingValue).toHaveBeenCalledWith('localModelsHoldOnBattery', false);
		expect(JSON.parse(printed())).toEqual({ success: true, ...SHARED, holdOnBattery: false });
	});

	it('sets the battery hold with the desktop closed', async () => {
		const sendCommand = reply({ success: false });
		await modelsPoolSet({ holdOnBattery: 'on' });
		expect(sendCommand).not.toHaveBeenCalled();
		expect(state.writeSettingValue).toHaveBeenCalledWith('localModelsHoldOnBattery', true);
	});

	it('changes nothing when a value is not a switch, or none is given', async () => {
		const sendCommand = reply({ success: true, settings: SHARED });
		await expect(modelsPoolSet({ share: 'on', holdOnBattery: 'maybe' })).rejects.toThrow('exit');
		await expect(modelsPoolSet({})).rejects.toThrow('exit');
		expect(exit).toHaveBeenCalledWith(ExitCode.InvalidUsage);
		expect(sendCommand).not.toHaveBeenCalled();
		expect(state.writeSettingValue).not.toHaveBeenCalled();
	});
});

describe('models pool add and remove', () => {
	it('adds an SSH remote by name, and removes it', async () => {
		const sendCommand = reply({ success: true, settings: SHARED });
		await modelsPoolAdd('studio', { json: true });
		expect(sendCommand).toHaveBeenLastCalledWith(
			...sent({ member: { remoteId: 'r1', included: true } })
		);
		expect(JSON.parse(printed())).toMatchObject({ remoteId: 'r1', members: ['r1'] });
		await modelsPoolRemove('studio', {});
		expect(sendCommand).toHaveBeenLastCalledWith(
			...sent({ member: { remoteId: 'r1', included: false } })
		);
	});

	it('removes a member whose SSH remote was deleted, by its id', async () => {
		state.pool.members = ['deleted-id'];
		const sendCommand = reply({ success: true, settings: { share: false, members: [] } });
		await modelsPoolRemove('deleted-id', {});
		expect(sendCommand).toHaveBeenCalledWith(
			...sent({ member: { remoteId: 'deleted-id', included: false } })
		);
	});

	it('fails on a remote it does not know, and on a change the desktop refused', async () => {
		const sendCommand = reply({ success: false, error: 'A paired device cannot join.' });
		await expect(modelsPoolAdd('nowhere', {})).rejects.toThrow('exit');
		expect(sendCommand).not.toHaveBeenCalled();
		await expect(modelsPoolAdd('studio', {})).rejects.toThrow('exit');
	});
});
