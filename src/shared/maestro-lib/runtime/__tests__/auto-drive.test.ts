/**
 * Auto Drive on a headless host, on plain ports: a settings file in a temp folder,
 * the real event bus, and a model that answers from the test.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createEventBus } from '../../client/event-bus';
import type { TurnOutcome } from '../../streaming/turn-outcome';
import type { HelperAnswer, HelperModels } from '../../helpers/models';
import type { MaestroPaths } from '../../paths/resolve';
import type { AgentRecord, AITabRecord } from '../../store/records';
import { createRuntimeAutoDrive, HOST_AUTO_DRIVE_SETTING_KEY } from '../auto-drive';

const YES: HelperAnswer = {
	status: 'ok',
	text: '',
	json: { send: true, message: 'Yes, push.', reason: 'Pushes are fine' },
};

describe('createRuntimeAutoDrive', () => {
	let dir: string;
	let settingsFile: string;

	const saveSetting = (on: boolean | undefined) =>
		fs.writeFileSync(
			settingsFile,
			JSON.stringify(on === undefined ? {} : { [HOST_AUTO_DRIVE_SETTING_KEY]: on })
		);

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-host-drive-'));
		settingsFile = path.join(dir, 'maestro-settings.json');
	});
	afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

	function hostWith(setting: boolean | undefined, agentPatch: Partial<AgentRecord> = {}) {
		saveSetting(setting);
		const tab: AITabRecord = {
			id: 'tab-1',
			logs: [
				{ id: 'm1', timestamp: 1, source: 'user', text: 'Build it' },
				{ id: 'm2', timestamp: 2, source: 'ai', text: 'Built. Shall I push?' },
			],
		};
		const agent: AgentRecord = {
			id: 'agent-1',
			name: 'Alpha',
			toolType: 'claude-code',
			cwd: dir,
			autoDrive: { enabled: true, instructions: 'Say yes to a push.' },
			aiTabs: [tab],
			...agentPatch,
		};
		const bus = createEventBus('[test]');
		const send = vi.fn(async () => ({ ok: true as const, value: { status: 'started' as const } }));
		const answer = vi.fn(async (): Promise<HelperAnswer> => YES);
		const models: HelperModels = {
			answer,
			askProvider: vi.fn(async () => ({ ok: false as const, reason: 'not in this test' })),
			prompt: () => 'Decide.',
		};
		let busy = false;
		const drive = createRuntimeAutoDrive({
			paths: { userDataDir: dir, settingsFile } as MaestroPaths,
			repository: {
				getAgent: () => agent,
				getTab: () => tab,
				listAgents: () => [agent],
			},
			bus,
			models,
			turns: { send },
			isTabBusy: () => busy,
		});
		return {
			agent,
			answer,
			bus,
			drive,
			send,
			setBusy: (value: boolean) => void (busy = value),
			end: (outcome: TurnOutcome = 'completed') =>
				bus.emit({
					type: 'turn',
					agentId: 'agent-1',
					tabId: 'tab-1',
					event: { kind: 'outcome', at: 3, outcome, exitCode: 0 },
				}),
		};
	}

	/** Past the hand-over to the driver, and every step it takes without a timer. */
	const settled = async () => {
		for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
	};

	it('is off until the host is told otherwise', async () => {
		const host = hostWith(undefined);
		expect(host.drive.enabled()).toBe(false);
		host.end();
		await settled();
		expect(host.answer).not.toHaveBeenCalled();
		expect(host.send).not.toHaveBeenCalled();
	});

	it('sends the answer to a finished turn, marked as its own', async () => {
		const host = hostWith(true);
		host.end();
		await vi.waitFor(() => expect(host.send).toHaveBeenCalled(), { interval: 5 });
		expect(host.send).toHaveBeenCalledWith('agent-1', 'tab-1', {
			text: 'Yes, push.',
			overrides: { autoDrive: true },
		});
	});

	it('leaves an agent without Auto Drive, a stopped turn, and a tab with more to do alone', async () => {
		const without = hostWith(true, { autoDrive: undefined });
		without.end();
		const stopped = hostWith(true);
		stopped.end('interrupted');
		const busy = hostWith(true);
		busy.setBusy(true);
		busy.end();
		await settled();
		for (const host of [without, stopped, busy]) expect(host.answer).not.toHaveBeenCalled();
	});

	it('drops the answer when somebody used the tab while the model was reading', async () => {
		const host = hostWith(true);
		host.answer.mockImplementation(async () => {
			host.setBusy(true);
			return YES;
		});
		host.end();
		await vi.waitFor(() => expect(host.answer).toHaveBeenCalled(), { interval: 5 });
		await settled();
		expect(host.send).not.toHaveBeenCalled();
	});

	it('follows a change of the setting and sends its agents out again', () => {
		const host = hostWith(false);
		const updated = vi.fn();
		host.bus.subscribe(updated, { types: ['agent.updated'] });
		saveSetting(true);
		host.bus.emit({ type: 'settings.changed', keys: [HOST_AUTO_DRIVE_SETTING_KEY] });
		expect(host.drive.enabled()).toBe(true);
		expect(updated).toHaveBeenCalledTimes(1);
	});
});
