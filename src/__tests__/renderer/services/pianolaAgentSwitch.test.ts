/**
 * Pianola's switch in an agent's settings, against a host that keeps what it is told.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	NO_AGENT_PIANOLA,
	readAgentPianola,
	saveAgentPianola,
} from '../../../renderer/services/pianolaAgentSwitch';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import type { Session } from '../../../renderer/types';
import {
	everythingSelection,
	watchLists,
	withLeftOut,
} from '../../../shared/pianola/pianola-everything';
import type { PianolaSupervisedTarget } from '../../../shared/pianola/storage';
import { createMockSession } from '../../helpers/mockSession';

vi.mock('../../../renderer/services/sessionPersistenceFlush', () => ({
	flushSessionPersistenceNow: async () => true,
}));

let targets: PianolaSupervisedTarget[];
let agents: Record<string, string>;
let originalMaestro: typeof window.maestro;

const shop = createMockSession({
	id: 'shop',
	name: 'Shop',
	toolType: 'omp',
	customModel: 'openai-codex/gpt-6.3-astra',
});
const calc = createMockSession({ id: 'calc', name: 'Calc', groupId: 'g1' });
const everything = (over: Partial<PianolaSupervisedTarget> = {}): PianolaSupervisedTarget => ({
	id: 'all',
	kind: 'watch-scope',
	enabled: true,
	drive: true,
	createdAt: 0,
	selection: everythingSelection(),
	...over,
});
const setPianola = (pianola: boolean) =>
	useSettingsStore.setState((s) => ({ encoreFeatures: { ...s.encoreFeatures, pianola } }));
const manager = (): Session | undefined =>
	useSessionStore.getState().sessions.find((session) => session.isPianola);

beforeEach(() => {
	targets = [];
	agents = {};
	setPianola(false);
	useSessionStore.setState({ sessions: [shop, calc] });
	originalMaestro = window.maestro;
	window.maestro = {
		...originalMaestro,
		sync: { ...originalMaestro.sync, getDefaultPath: async () => '/data' },
		fs: { ...originalMaestro.fs, mkdir: async () => undefined },
		plugins: { ...originalMaestro.plugins, setFirstPartyEnabled: async () => ({ enabled: true }) },
		pianola: {
			...originalMaestro.pianola,
			getInstructions: async () => ({ everywhere: null, agents, groups: {} }),
			setInstructions: async ({ agentId }: { agentId: string }, text: string) => {
				agents = { ...agents, [agentId]: text };
			},
			leaveOut: async (subject: { agentId: string }, out: boolean) => {
				targets = watchLists(targets).map((target) => ({
					...target,
					selection: withLeftOut(target.selection, subject, out),
				}));
			},
			supervisor: {
				...originalMaestro.pianola?.supervisor,
				list: async () => ({ targets }),
				add: async (target: PianolaSupervisedTarget) => {
					targets = [...targets, { ...target, id: 'list', createdAt: 0 }];
					return { targets };
				},
			},
		},
	} as unknown as typeof window.maestro;
});

afterEach(() => {
	window.maestro = originalMaestro;
	setPianola(false);
});

describe('Pianola for one agent', () => {
	it('starts from nothing, for this agent only and on its own provider', async () => {
		const next = { on: true, words: 'Merge when the checks pass.' };
		await saveAgentPianola(shop, NO_AGENT_PIANOLA, next);
		expect(await readAgentPianola(shop)).toEqual(next);
		expect(await readAgentPianola(calc)).toEqual(NO_AGENT_PIANOLA);
		expect(manager()).toMatchObject({
			toolType: 'omp',
			customModel: 'openai-codex/gpt-6.3-astra',
		});
		expect(targets[0].managerAgentId).toBe(manager()?.id);
	});

	it('changes nothing for the other agents Pianola already keeps moving', async () => {
		setPianola(true);
		targets = [everything()];
		await saveAgentPianola(shop, await readAgentPianola(shop), { on: false, words: '' });
		expect((await readAgentPianola(shop)).on).toBe(false);
		expect((await readAgentPianola(calc)).on).toBe(true);
		await saveAgentPianola(shop, await readAgentPianola(shop), { on: true, words: '' });
		expect((await readAgentPianola(shop)).on).toBe(true);
		expect(targets).toHaveLength(1);
	});

	it.each([
		['is paused', { enabled: false }],
		['only watches', { drive: undefined, onlyWatch: true as const }],
	])('says so instead of driving everything when Pianola %s', async (_state, over) => {
		setPianola(true);
		targets = [everything(over)];
		expect((await readAgentPianola(shop)).on).toBe(false);
		await expect(saveAgentPianola(shop, NO_AGENT_PIANOLA, { on: true, words: '' })).rejects.toThrow(
			/paused or only watches/
		);
		expect(targets).toEqual([everything(over)]);
	});

	it('reports an agent that stays uncovered because its group is left out', async () => {
		setPianola(true);
		targets = [everything({ selection: everythingSelection({ groupIds: ['g1'] }) })];
		await expect(saveAgentPianola(calc, NO_AGENT_PIANOLA, { on: true, words: '' })).rejects.toThrow(
			/does not cover this agent/
		);
	});

	it('leaves Pianola off when nothing was switched on', async () => {
		await saveAgentPianola(shop, NO_AGENT_PIANOLA, { on: false, words: '' });
		expect(useSettingsStore.getState().encoreFeatures.pianola).toBe(false);
		expect(manager()).toBeUndefined();
	});
});
