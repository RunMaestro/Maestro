import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEventBus } from '../../../../shared/maestro-lib/client/event-bus';
import { resolveMaestroPaths } from '../../../../shared/maestro-lib/paths/resolve';
import {
	createRuntimePianola,
	HOST_PIANOLA_SETTING_KEY,
	readHostPianola,
} from '../../../../shared/maestro-lib/runtime/pianola';
import type { AgentRecord, AITabRecord } from '../../../../shared/maestro-lib/store/records';
import { createPianolaFsStore } from '../../../../shared/pianola/fs-store';
import { everythingSelection } from '../../../../shared/pianola/pianola-everything';
import type { TurnReading } from '../../../../shared/pianola/turn/decide-turn';

function makeReading(overrides: Partial<TurnReading> = {}): TurnReading {
	return {
		question: 'Should I continue?',
		open: 'Finish the patch',
		limits: '',
		harm: '',
		repairable: false,
		parts: [
			{ does: 'run tests', effect: 'none', undo: true, words: '', condition: '', met: 'yes' },
		],
		repeats: false,
		outcome: 'send',
		reason: 'Continue as requested.',
		kind: 'continue',
		needs: '',
		message: 'Go ahead and run the tests.',
		decided: '',
		...overrides,
	};
}

describe('runtime/pianola', () => {
	let tmpDir: string;
	let paths: ReturnType<typeof resolveMaestroPaths>;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-host-pianola-'));
		paths = resolveMaestroPaths({ env: { MAESTRO_USER_DATA: tmpDir } });
		fs.writeFileSync(
			paths.settingsFile,
			JSON.stringify({ [HOST_PIANOLA_SETTING_KEY]: true }),
			'utf-8'
		);
		const store = createPianolaFsStore({
			resolveDir: () => paths.userDataDir,
			indent: '\t',
			trailingNewline: false,
		});
		store.writeSupervisorTargets([
			{
				id: '00000001-0000-4000-8000-000000000000',
				kind: 'watch-scope',
				enabled: true,
				drive: true,
				createdAt: 1,
				managerAgentId: 'pianola-mgr',
				selection: everythingSelection(),
			},
		]);
	});

	afterEach(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it('reads hostPianolaEnabled from settings', () => {
		expect(readHostPianola(paths.settingsFile)).toBe(true);
		fs.writeFileSync(paths.settingsFile, JSON.stringify({}), 'utf-8');
		expect(readHostPianola(paths.settingsFile)).toBe(false);
	});

	it('drives a completed turn, preserves readOnly, and records the decision', async () => {
		const tab: AITabRecord = {
			id: 'tab-1',
			name: 'Work',
			createdAt: 1000,
			logs: [
				{
					id: 'u1',
					timestamp: 1000,
					source: 'user',
					text: 'Check tests and fix failures',
					readOnly: true,
				} as AITabRecord['logs'][number],
				{
					id: 'a1',
					timestamp: 1500,
					source: 'stdout',
					text: 'Should I run npm test now?',
				},
			],
		};
		const agent: AgentRecord = {
			id: 'agent-1',
			name: 'Worker',
			toolType: 'claude-code',
			cwd: tmpDir,
			aiTabs: [tab],
		};
		const manager: AgentRecord = {
			id: 'pianola-mgr',
			name: 'Pianola',
			toolType: 'claude-code',
			cwd: tmpDir,
			isPianola: true,
		};
		const bus = createEventBus('[test]');
		const send = vi.fn().mockResolvedValue({ ok: true, value: { status: 'started' } });
		const readTurn = vi.fn().mockResolvedValue(makeReading());

		const pianola = createRuntimePianola({
			paths,
			repository: {
				getAgent: (id) => (id === 'agent-1' ? agent : id === 'pianola-mgr' ? manager : undefined),
				getTab: (agentId, tabId) => (agentId === 'agent-1' && tabId === 'tab-1' ? tab : undefined),
				listAgents: () => [manager, agent],
			},
			bus,
			turns: { send },
			isTabBusy: () => false,
			deps: { readTurn },
		});

		expect(pianola.enabled()).toBe(true);
		expect(pianola.drivesAgent('agent-1')).toBe(true);
		expect(pianola.drivesAgent('pianola-mgr')).toBe(false);

		bus.emit({
			type: 'turn',
			agentId: 'agent-1',
			tabId: 'tab-1',
			event: { kind: 'outcome', outcome: 'completed', exitCode: 0, at: 2000 },
		});

		await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
		expect(send).toHaveBeenCalledWith('agent-1', 'tab-1', {
			text: 'Go ahead and run the tests.',
			overrides: { readOnly: true },
		});

		const store = createPianolaFsStore({
			resolveDir: () => paths.userDataDir,
			indent: '\t',
			trailingNewline: false,
		});
		const decisions = store.readDecisions();
		expect(decisions).toHaveLength(1);
		expect(decisions[0].drive?.outcome).toBe('send');
		expect(decisions[0].dispatched).toBe(true);

		pianola.dispose();
	});

	it('aborts without sending if the tab moves on while reading', async () => {
		const tab: AITabRecord = {
			id: 'tab-1',
			name: 'Work',
			createdAt: 1000,
			logs: [
				{ id: 'u1', timestamp: 1000, source: 'user', text: 'Start task' },
				{ id: 'a1', timestamp: 1500, source: 'stdout', text: 'Should I proceed?' },
			],
		};
		const agent: AgentRecord = {
			id: 'agent-1',
			name: 'Worker',
			toolType: 'claude-code',
			cwd: tmpDir,
			aiTabs: [tab],
		};
		const bus = createEventBus('[test]');
		const send = vi.fn().mockResolvedValue({ ok: true, value: { status: 'started' } });
		const readTurn = vi.fn().mockImplementation(async () => {
			// Simulate user typing while reader is running
			tab.logs!.push({ id: 'u2', timestamp: 1800, source: 'user', text: 'Wait, stop!' });
			return makeReading();
		});

		const pianola = createRuntimePianola({
			paths,
			repository: {
				getAgent: (id) => (id === 'agent-1' ? agent : undefined),
				getTab: (agentId, tabId) => (agentId === 'agent-1' && tabId === 'tab-1' ? tab : undefined),
				listAgents: () => [agent],
			},
			bus,
			turns: { send },
			isTabBusy: () => false,
			deps: { readTurn },
		});

		bus.emit({
			type: 'turn',
			agentId: 'agent-1',
			tabId: 'tab-1',
			event: { kind: 'outcome', outcome: 'completed', exitCode: 0, at: 2000 },
		});

		await vi.waitFor(() => expect(readTurn).toHaveBeenCalledTimes(1));
		await new Promise((r) => setTimeout(r, 20));
		expect(send).not.toHaveBeenCalled();

		pianola.dispose();
	});

	it('re-emits agent.updated when hostPianolaEnabled flips off', () => {
		const agent: AgentRecord = {
			id: 'agent-1',
			name: 'Worker',
			toolType: 'claude-code',
			cwd: tmpDir,
		};
		const bus = createEventBus('[test]');
		const updated: string[] = [];
		bus.subscribe((event) => {
			if (event.type === 'agent.updated') updated.push(event.agent.id);
		});

		const pianola = createRuntimePianola({
			paths,
			repository: {
				getAgent: () => agent,
				getTab: () => undefined,
				listAgents: () => [agent],
			},
			bus,
			turns: { send: vi.fn() },
			isTabBusy: () => false,
		});

		expect(pianola.enabled()).toBe(true);
		fs.writeFileSync(
			paths.settingsFile,
			JSON.stringify({ [HOST_PIANOLA_SETTING_KEY]: false }),
			'utf-8'
		);
		bus.emit({ type: 'settings.changed', keys: [HOST_PIANOLA_SETTING_KEY] });

		expect(pianola.enabled()).toBe(false);
		expect(pianola.drivesAgent('agent-1')).toBe(false);
		expect(updated).toEqual(['agent-1']);

		pianola.dispose();
	});
});
