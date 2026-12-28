/**
 * Keeping one agent moving, on the host: its real handlers, its real files. What counts is which
 * agents Pianola drives afterwards.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const { handlers, sender, live } = vi.hoisted(() => {
	const contents = { mainFrame: {}, isDestroyed: () => false, getType: () => 'window' };
	return {
		handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
		sender: contents,
		live: [] as { id: string; name: string; [key: string]: unknown }[],
	};
});
vi.mock('electron', () => ({
	app: { getPath: () => os.tmpdir() },
	dialog: {},
	ipcMain: {
		handle: (channel: string, fn: (...args: unknown[]) => Promise<unknown>) =>
			handlers.set(channel, fn),
	},
}));
vi.mock('../../../main/stores/getters', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../main/stores/getters')>()),
	getLiveSessions: () => live,
}));

import { registerPianolaHandlers } from '../../../main/ipc/handlers/pianola';
import { registerPianolaOffHandlers } from '../../../main/ipc/handlers/pianola-off';
import {
	readSupervisorTargets,
	updateSupervisorTargetsAsync,
} from '../../../main/pianola/pianola-store-main';
import { everythingSelection, watchLists } from '../../../shared/pianola/pianola-everything';
import {
	pianolaOwnerSelectionState,
	type PianolaScopeOwner,
	type PianolaWatchSelection,
} from '../../../shared/pianola/pianola-scope';
import type { PianolaSupervisedTarget } from '../../../shared/pianola/storage';

let directory: string;
let on: boolean;

const owners = (): PianolaScopeOwner[] =>
	live.map(({ id, groupId, isPianola }) => ({
		id,
		cwd: path.join(directory, id),
		groupId: (groupId as string | undefined) ?? null,
		remote: false,
		isPianola: !!isPianola,
	}));
const call = (channel: string, ...args: unknown[]) =>
	handlers.get(channel)!({ sender, senderFrame: sender.mainFrame }, ...args);
/** Whom Pianola keeps moving, by the lists it runs on. */
const driven = (): string[] => {
	const all = owners();
	const byId = new Map(all.map((owner) => [owner.id, owner]));
	const lists = watchLists(readSupervisorTargets()).filter(
		({ enabled, drive }) => enabled && drive
	);
	return all
		.filter((owner) =>
			lists.some(
				({ selection }) => pianolaOwnerSelectionState(selection, owner, byId) === 'selected'
			)
		)
		.map(({ id }) => id);
};
const list = (
	n: number,
	selection: PianolaWatchSelection,
	over: Partial<PianolaSupervisedTarget> = {}
): PianolaSupervisedTarget => ({
	id: `0000000${n}-0000-4000-8000-000000000000`,
	kind: 'watch-scope',
	enabled: true,
	drive: true,
	createdAt: 1,
	managerAgentId: 'manager',
	selection,
	...over,
});
const picked = (...agentIds: string[]): PianolaWatchSelection => ({
	label: 'Watched agents',
	mode: 'agents-and-groups',
	agentIds,
	groupIds: [],
	excludedAgentIds: [],
});
const seed = (...targets: PianolaSupervisedTarget[]) => updateSupervisorTargetsAsync(() => targets);
/** As the switch does it: what is saved goes on hold, then Pianola comes on. */
const startFor = async (agentId: string) => {
	await call('pianola:hold-saved-work');
	on = true;
	await call('pianola:keep-agent', { agentId });
};

beforeEach(() => {
	directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pianola-keep-agent-')));
	vi.stubEnv('MAESTRO_USER_DATA', directory);
	on = false;
	live.splice(
		0,
		live.length,
		{ id: 'manager', name: 'Pianola', isPianola: true },
		{ id: 'shop', name: 'Shop' },
		{ id: 'calc', name: 'Calc' },
		{ id: 'docs', name: 'Docs', groupId: 'g1' }
	);
	handlers.clear();
	registerPianolaOffHandlers(() => on);
	registerPianolaHandlers({
		settingsStore: {
			get: (key: string) => (key === 'encoreFeatures' ? { pianola: on } : { desktopIsOwner: true }),
		},
		supervisor: {
			getHealth: () => [],
			canFenceLegacyWatch: () => true,
			reconcile: () => undefined,
		} as never,
		getAppWindows: () => [{ webContents: sender, isDestroyed: () => false } as never],
		getWebServer: (() => ({
			getPianolaScopeSnapshot: () => ({
				complete: true,
				capturedAt: 1,
				owners: owners(),
				tabs: [],
			}),
		})) as never,
	});
});
afterEach(() => {
	vi.unstubAllEnvs();
	fs.rmSync(directory, { recursive: true, force: true });
});

describe('keeping one agent moving', () => {
	it('starts for that agent alone when nothing was saved', async () => {
		await startFor('shop');
		expect(driven()).toEqual(['shop']);
	});

	it.each([
		['all of Maestro', everythingSelection({ agentIds: ['calc'], groupIds: ['g1'] })],
		['other agents', picked('calc', 'docs')],
	])('does not start %s again when Pianola was off', async (_what, selection) => {
		await seed(list(1, selection));
		await startFor('shop');
		expect(driven()).toEqual(['shop']);
	});

	it('still leaves out whom the person left out, once it covers all of Maestro again', async () => {
		await seed(list(1, everythingSelection({ agentIds: ['calc'], groupIds: ['g1'] })));
		await startFor('shop');
		await call('pianola:supervisor-add', {
			kind: 'watch-scope',
			enabled: true,
			drive: true,
			managerAgentId: 'manager',
			selection: everythingSelection(),
		});
		expect(driven()).toEqual(['shop']);
	});

	it('joins the agents that are already kept moving, on the list that runs', async () => {
		await seed(list(1, picked('docs'), { enabled: false }), list(2, picked('calc')));
		on = true;
		await call('pianola:keep-agent', { agentId: 'shop' });
		expect(driven()).toEqual(['shop', 'calc']);
	});

	it('takes an agent back in from an all of Maestro watch', async () => {
		await seed(list(1, everythingSelection({ agentIds: ['shop'] })));
		on = true;
		await call('pianola:keep-agent', { agentId: 'shop' });
		expect(driven()).toEqual(['shop', 'calc', 'docs']);
	});

	it.each([
		['is paused', { enabled: false }],
		['only watches', { drive: undefined, onlyWatch: true as const }],
	])('starts nobody and says why while Pianola %s', async (_state, over) => {
		await seed(list(1, everythingSelection(), over));
		on = true;
		await expect(call('pianola:keep-agent', { agentId: 'shop' })).rejects.toThrow(
			/paused or only watches/
		);
		expect(driven()).toEqual([]);
	});

	it('can be tried again after a start that failed', async () => {
		await seed(list(1, everythingSelection()));
		const manager = live.shift()!;
		await expect(startFor('shop')).rejects.toThrow();
		live.unshift(manager);
		await call('pianola:keep-agent', { agentId: 'shop' });
		expect(driven()).toEqual(['shop']);
	});

	it('says so when the group of the agent is left out, and changes nothing', async () => {
		await seed(list(1, everythingSelection({ groupIds: ['g1'] })));
		on = true;
		await expect(call('pianola:keep-agent', { agentId: 'docs' })).rejects.toThrow(/group of Docs/);
		expect(driven()).toEqual(['shop', 'calc']);
	});

	it('cannot pause anything while Pianola runs', async () => {
		await seed(list(1, everythingSelection()));
		on = true;
		await expect(call('pianola:hold-saved-work')).rejects.toThrow(/running/);
		expect(driven()).toEqual(['shop', 'calc', 'docs']);
	});
});
