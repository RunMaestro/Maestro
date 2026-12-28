/**
 * Pianola's switch in an agent's settings. Whom the host drives afterwards is tested there
 * (`main/ipc/pianola-keep-agent.test.ts`); this is what the app does around it.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	readAgentPianola,
	saveAgentPianola,
	switchAgentPianola,
} from '../../../renderer/services/pianolaAgentSwitch';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import type { Session } from '../../../renderer/types';
import {
	everythingSelection,
	selectionOfOne,
	watchLists,
	withLeftOut,
} from '../../../shared/pianola/pianola-everything';
import type { PianolaSupervisedTarget } from '../../../shared/pianola/storage';
import { createMockSession } from '../../helpers/mockSession';

vi.mock('../../../renderer/services/sessionPersistenceFlush', () => ({
	flushSessionPersistenceNow: async () => true,
}));

let targets: PianolaSupervisedTarget[];
let words: Record<string, string>;
/** Lists that ran the moment Pianola came on. */
let resumed: string[];
let originalMaestro: typeof window.maestro;

const shop = createMockSession({
	id: 'shop',
	name: 'Shop',
	toolType: 'omp',
	customModel: 'openai-codex/gpt-6.3-astra',
});
const calc = createMockSession({ id: 'calc', name: 'Calc' });
const list = (over: Partial<PianolaSupervisedTarget>): PianolaSupervisedTarget => ({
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
	words = {};
	resumed = [];
	setPianola(false);
	useSessionStore.setState({ sessions: [shop, calc] });
	originalMaestro = window.maestro;
	window.maestro = {
		...originalMaestro,
		sync: { ...originalMaestro.sync, getDefaultPath: async () => '/data' },
		fs: { ...originalMaestro.fs, mkdir: async () => undefined },
		plugins: {
			...originalMaestro.plugins,
			setFirstPartyEnabled: async () => {
				resumed = targets.filter(({ enabled }) => enabled).map(({ id }) => id);
				return { enabled: true };
			},
		},
		pianola: {
			...originalMaestro.pianola,
			savedInstructions: async () => ({ everywhere: null, agents: words, groups: {} }),
			setInstructions: async ({ agentId }: { agentId: string }, text: string) => {
				words = { ...words, [agentId]: text };
			},
			holdSavedWork: async () => {
				targets = targets.map((target) => ({ ...target, enabled: false }));
			},
			keepAgent: async (agentId: string) => {
				targets = [list({ id: 'one', selection: selectionOfOne(agentId, undefined, []) })];
				return { targets };
			},
			leaveOut: async (subject: { agentId: string }, out: boolean) => {
				targets = watchLists(targets).map((target) => ({
					...target,
					selection: withLeftOut(target.selection, subject, out),
				}));
			},
			supervisor: { ...originalMaestro.pianola?.supervisor, list: async () => ({ targets }) },
		},
	} as unknown as typeof window.maestro;
});

afterEach(() => {
	window.maestro = originalMaestro;
	setPianola(false);
});

describe('Pianola for one agent', () => {
	it('starts from nothing, on the provider and model of that agent', async () => {
		const next = { on: true, words: 'Merge when the checks pass.' };
		await saveAgentPianola(shop, await readAgentPianola(shop), next);
		expect(await readAgentPianola(shop)).toEqual(next);
		expect(await readAgentPianola(calc)).toEqual({ on: false, words: '' });
		expect(manager()).toMatchObject({
			toolType: 'omp',
			customModel: 'openai-codex/gpt-6.3-astra',
		});
	});

	it('holds what Pianola did for others before it comes on, not after', async () => {
		targets = [list({})];
		await switchAgentPianola(shop, true);
		expect(resumed).toEqual([]);
	});

	it('shows the words saved for an agent also while Pianola is off, and can clear them', async () => {
		words = { shop: 'Deploy whenever you like.' };
		const was = await readAgentPianola(shop);
		expect(was).toEqual({ on: false, words: 'Deploy whenever you like.' });
		await saveAgentPianola(shop, was, { on: true, words: '' });
		expect((await readAgentPianola(shop)).words).toBe('');
	});

	it('keeps the words when the menu switches an agent off', async () => {
		setPianola(true);
		words = { shop: 'Leave prices to me.' };
		targets = [list({})];
		await switchAgentPianola(shop, false);
		expect(await readAgentPianola(shop)).toEqual({ on: false, words: 'Leave prices to me.' });
		expect((await readAgentPianola(calc)).on).toBe(true);
	});

	it('covers the agent again when Pianola was switched off while the form was open', async () => {
		setPianola(true);
		targets = [list({})];
		const was = await readAgentPianola(shop);
		setPianola(false);
		await saveAgentPianola(shop, was, was);
		expect((await readAgentPianola(shop)).on).toBe(true);
	});

	it('saves nothing when it is switched on, edited and switched off again in the form', async () => {
		const was = await readAgentPianola(shop);
		await saveAgentPianola(shop, was, { on: false, words: 'Never mind.' });
		expect(await readAgentPianola(shop)).toEqual(was);
	});

	it('leaves Pianola off when nothing was switched on', async () => {
		const was = await readAgentPianola(shop);
		await saveAgentPianola(shop, was, was);
		expect(useSettingsStore.getState().encoreFeatures.pianola).toBe(false);
		expect(manager()).toBeUndefined();
	});
});
