import { describe, expect, it } from 'vitest';
import {
	everythingSelection,
	foldIntoEverything,
	withLeftOut,
} from '../../../shared/pianola/pianola-everything';
import {
	resolvePianolaScopeOwnership,
	type PianolaScopeOwner,
	type PianolaWatchSelection,
} from '../../../shared/pianola/pianola-scope';
import { drivenTaskState } from '../../../shared/pianola/driven-task';
import type {
	PianolaDecisionRecord,
	PianolaSupervisedTarget,
} from '../../../shared/pianola/storage';
import { runsOverSsh } from '../../../shared/executionTarget';

const owner = (id: string, over: Partial<PianolaScopeOwner> = {}): PianolaScopeOwner => ({
	id,
	cwd: `/p/${id}`,
	groupId: null,
	parentSessionId: null,
	isPianola: false,
	remote: false,
	...over,
});

const chosen = (agentIds: string[], over = {}): PianolaWatchSelection => ({
	label: 'Mine',
	mode: 'agents-and-groups',
	agentIds,
	groupIds: [],
	excludedAgentIds: [],
	...over,
});

const target = (
	selection: PianolaWatchSelection,
	over: Partial<PianolaSupervisedTarget> = {}
): PianolaSupervisedTarget =>
	({
		id: 'all',
		kind: 'watch-scope',
		enabled: true,
		createdAt: 1,
		managerAgentId: 'pianola',
		selection,
		...over,
	}) as PianolaSupervisedTarget;

/** The scope that covers an agent's chat, or null. */
function coveredBy(
	agentId: string,
	owners: PianolaScopeOwner[],
	targets: PianolaSupervisedTarget[],
	watches: Parameters<typeof resolvePianolaScopeOwnership>[3] = []
): string | null {
	const found = resolvePianolaScopeOwnership(
		{ agentId, tabId: 't', paused: false, consult: false, ephemeral: false },
		owners,
		targets as never,
		watches
	);
	return found.kind === 'scope' ? found.scopeId : null;
}

describe('watching all of Maestro', () => {
	const all = target(everythingSelection({ agentIds: ['out'], groupIds: ['g-out'] }));

	it('covers an agent, a worktree and a group that did not exist when it was chosen', () => {
		const owners = [
			owner('new', { groupId: 'g-new' }),
			owner('worktree', { parentSessionId: 'new' }),
		];
		expect(coveredBy('new', owners, [all])).toBe('all');
		expect(coveredBy('worktree', owners, [all])).toBe('all');
	});

	it('never covers what was left out, with everything under it, nor Pianola and its judge', () => {
		const owners = [
			owner('out'),
			owner('out-tree', { parentSessionId: 'out' }),
			owner('in-group', { groupId: 'g-out' }),
			owner('group-tree', { parentSessionId: 'in-group' }),
			owner('pianola', { isPianola: true }),
			owner('judge'),
		];
		const judged = target(everythingSelection(), { id: 'judged', managerAgentId: 'judge' });
		for (const id of ['out', 'out-tree', 'in-group', 'group-tree', 'pianola'])
			expect(coveredBy(id, owners, [all]), id).toBeNull();
		expect(coveredBy('judge', owners, [judged])).toBeNull();
	});

	it('does not cover an agent whose group is unknown while a group is left out', () => {
		expect(coveredBy('a', [owner('a', { groupId: undefined })], [all])).toBeNull();
	});

	it('gives way to a paused list, as every list does', () => {
		const paused = target(chosen(['a']), { id: 'paused', enabled: false });
		expect(coveredBy('a', [owner('a')], [all, paused])).toBeNull();
	});

	it('covers SSH and hosted agents in both all-of-Maestro and picked lists, excluding unknown remotes', () => {
		const owners = [
			owner('ssh', { remote: true, ssh: true }),
			owner('hosted', { remote: true, hosted: true }),
			owner('elsewhere', { remote: true }),
			owner('under', { parentSessionId: 'elsewhere' }),
		];
		expect(coveredBy('ssh', owners, [all])).toBe('all');
		expect(coveredBy('hosted', owners, [all])).toBe('all');
		expect(coveredBy('elsewhere', owners, [all])).toBeNull();
		expect(coveredBy('under', owners, [all])).toBeNull();
		// Picked lists also cover SSH and hosted agents, while legacy single-chat watches remain local-only.
		expect(coveredBy('ssh', owners, [target(chosen(['ssh']))])).toBe('all');
		expect(coveredBy('hosted', owners, [target(chosen(['hosted']))])).toBe('all');
		expect(coveredBy('elsewhere', owners, [target(chosen(['elsewhere']))])).toBeNull();
		const watch = { agentId: 'ssh', tabId: 't', enabled: true };
		expect(coveredBy('ssh', owners, [all], [watch])).toBeNull();
	});

	it('tells ssh from a paired or moved agent', () => {
		expect(runsOverSsh({ sessionSshRemoteConfig: { enabled: true, remoteId: 'box' } })).toBe(true);
		expect(runsOverSsh({ sshRemoteId: 'paired:home' })).toBe(false);
		expect(runsOverSsh({})).toBe(false);
	});
});

describe('switching to all of Maestro', () => {
	const owners = [owner('a'), owner('b'), owner('c')];

	it('keeps out what was unticked or paused, and drives only when asked to', () => {
		const lists = [
			target(chosen(['a'], { excludedAgentIds: ['b'] }), { id: 'one', drive: true }),
			target(chosen(['c']), { id: 'two', enabled: false, createdAt: 2 }),
		];
		const asked = target(everythingSelection(), { id: 'new' });
		const next = foldIntoEverything(asked, lists, owners);
		expect(next.selection).toMatchObject({ mode: 'everything', excludedAgentIds: ['b', 'c'] });
		expect(next.drive).toBeUndefined();
		expect(next.id).toBe('one');
		expect(foldIntoEverything({ ...asked, drive: true }, lists, owners).drive).toBe(true);
	});

	it('leaves out and takes back one agent or group', () => {
		const out = withLeftOut(everythingSelection(), { agentId: 'a' }, true);
		expect(coveredBy('a', owners, [target(out)])).toBeNull();
		expect(coveredBy('a', owners, [target(withLeftOut(out, { agentId: 'a' }, false))])).toBe('all');
		expect(() => withLeftOut(chosen(['a']), { groupId: 'g' }, true)).toThrow();
	});
});

describe('a planned task while its agent is driven', () => {
	const run = { startedAt: 1000, endedAt: 2000 };
	const verdict = (outcome: string, at: number): PianolaDecisionRecord =>
		({
			tabId: 't',
			timestamp: new Date(at).toISOString(),
			drive: { version: 1, outcome, reason: '' },
		}) as PianolaDecisionRecord;
	const state = (
		decisions: PianolaDecisionRecord[],
		over: { drive?: true; enabled?: boolean; now?: number } = {}
	) =>
		drivenTaskState({ agentId: 'a', tabId: 't' }, run, {
			targets: [
				target(everythingSelection(), { enabled: over.enabled ?? true, drive: over.drive }),
			],
			owners: [owner('a')],
			decisions,
			now: over.now ?? 3000,
		});

	it('waits for the verdict on this very run, and ends only when the work was closed', () => {
		const drive = true as const;
		expect(state([], { drive })).toBe('moving');
		expect(state([verdict('done', 500)], { drive })).toBe('moving');
		expect(state([verdict('send', 2100)], { drive })).toBe('moving');
		expect(state([verdict('person', 2100)], { drive })).toBe('moving');
		expect(state([verdict('send', 2100), verdict('done', 2500)], { drive })).toBe('done');
	});

	it('leaves the task to its own end when nobody drives, or nobody read it in time', () => {
		expect(state([])).toBeNull();
		expect(state([], { drive: true, enabled: false })).toBeNull();
		expect(state([], { drive: true, now: 2000 + 11 * 60_000 })).toBeNull();
	});
});
