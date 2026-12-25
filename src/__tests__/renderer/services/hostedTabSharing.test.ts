/**
 * What a hosted agent's tabs share with the host, and what stays on this computer: a reopened
 * conversation goes on in the host with its provider session, pins are everyone's, and a snooze is
 * this computer's alone.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { syncHostedAgents } from '../../../renderer/services/hostedAgentSync';
import {
	hostedTargetOf,
	pruneHostedTabBooks,
	resumesOnHost,
	sendHostedTurn,
} from '../../../renderer/services/hostedTurns';
import { pinnableRows, setTabPins, toggleMessagePin } from '../../../renderer/services/messagePins';
import { dismissSnoozeNow, wakeSnoozeNow } from '../../../renderer/services/snoozeActions';
import { usePeerMirrorStore } from '../../../renderer/stores/peerMirrorStore';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import type { AITab, Session } from '../../../renderer/types';
import { snoozeTab } from '../../../renderer/utils/snoozeHelpers';
import { resolvePinnedRow, type MessagePin } from '../../../shared/messagePins';
import {
	createMirroredPeer,
	replacePeerAgents,
} from '../../../shared/maestro-lib/client/peer-mirror';
import type { AITabRecord } from '../../../shared/maestro-lib/store/records';
import { resetStores } from '../../helpers';
import { createMockSession } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';

const toast = vi.hoisted(() => vi.fn());
vi.mock('../../../renderer/stores/notificationStore', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../renderer/stores/notificationStore')>()),
	notifyToast: toast,
}));

const maestro = window.maestro as unknown as Record<string, unknown>;
type Action = { kind: string; tabId?: string; patch?: Record<string, unknown> };
/** What the host does with an action; the default takes everything. */
let host: (action: Action) => unknown;
const act$ = vi.fn(async (_peer: unknown, _agentId: string, action: Action) => host(action));
const takes = (action: Action) => ({
	ok: true,
	result:
		action.kind === 'send'
			? { kind: 'send', receipt: { status: 'started' } }
			: { kind: action.kind, tabId: action.tabId },
});
const asked = (kind: string) =>
	act$.mock.calls.map((call) => call[2]).filter((action) => action.kind === kind);

let revision = 0;
function hostReports(...aiTabs: AITabRecord[]) {
	const { peer } = replacePeerAgents(
		createMirroredPeer({ peerId: 'box', remoteId: 'r1', name: 'Box' }),
		[{ id: 'h1', name: 'Docs', toolType: 'claude-code', activeTabId: 't1', aiTabs }],
		[],
		++revision
	);
	usePeerMirrorStore.getState().hydrate([{ ...peer, connection: 'connected' }]);
}

const session = () => useSessionStore.getState().sessions[0];
const tab = (id: string) => session().aiTabs.find((candidate) => candidate.id === id);
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const reply = { id: 'e1', timestamp: 10, source: 'stdout' as const, text: 'The plan is ready.' };
const pin = (id: string): MessagePin => ({
	id,
	logId: 'e1',
	source: 'stdout',
	timestamp: 10,
	title: 'The plan is ready.',
	excerpt: 'The plan is ready.',
	pinnedAt: 20,
});

function seed(...extra: Array<Partial<AITab>>) {
	const record = createMockSession({
		id: 'row',
		liftedTo: { peer: 'box', agentId: 'h1', at: 1 },
		activeTabId: 't1',
		aiTabs: [
			createMockAITab({ id: 't1', agentSessionId: 's1', logs: [reply], hostSeenAt: 1 }),
			...extra.map((fields) => createMockAITab(fields)),
		],
	});
	record.unifiedTabOrder = record.aiTabs.map(({ id }) => ({ type: 'ai' as const, id }));
	useSessionStore.setState({ sessions: [record], activeSessionId: 'row' });
}

beforeEach(() => {
	resetStores(usePeerMirrorStore, useSessionStore);
	pruneHostedTabBooks([]);
	useSettingsStore.setState({ federationHostedAgents: true });
	toast.mockClear();
	act$.mockClear();
	host = takes;
	maestro.federation = { act: act$, transcript: vi.fn().mockResolvedValue([]) };
});

afterEach(() => {
	pruneHostedTabBooks([]);
	delete maestro.federation;
});

describe('a past conversation reopened on a hosted agent', () => {
	const past = { id: 'past', name: 'Old work', agentSessionId: 's-old', logs: [reply] };

	it('is made on the host under its own id and told its session before the message goes', async () => {
		hostReports({ id: 't1', agentSessionId: 's1' });
		seed({
			...past,
			...resumesOnHost(createMockSession({ liftedTo: { peer: 'box', agentId: 'h1', at: 1 } })),
		});
		expect(tab('past')?.pendingHostTab).toBe(true);

		expect(await sendHostedTurn(session(), 'past', 'go on', [])).toEqual({ status: 'started' });
		const kinds = act$.mock.calls.map((call) => call[2]);
		const told = kinds.findIndex((action) => action.patch?.agentSessionId === 's-old');
		const sent = kinds.findIndex((action) => action.kind === 'send');
		expect(kinds[0]).toEqual({ kind: 'new-tab', tabId: 'past' });
		expect(told).toBeGreaterThan(0);
		expect(sent).toBeGreaterThan(told);
		expect(kinds[sent]).toMatchObject({ tabId: 'past', text: 'go on' });
		// The host's blank tab does not blank what is drawn here.
		hostReports({ id: 't1', agentSessionId: 's1' }, { id: 'past', agentSessionId: 's-old' });
		syncHostedAgents();
		expect(tab('past')).toMatchObject({ name: 'Old work', agentSessionId: 's-old' });
		expect(tab('past')?.logs[0]).toMatchObject(reply);
	});

	it('resumes a conversation kept from before the move too, in its own tab', async () => {
		hostReports({ id: 't1', agentSessionId: 's1' });
		seed({ ...past, id: 'kept' });
		expect(await sendHostedTurn(session(), 'kept', 'go on', [])).toEqual({ status: 'started' });
		expect(asked('send')).toEqual([expect.objectContaining({ tabId: 'kept' })]);
		expect(session().aiTabs).toHaveLength(2);
	});

	it('sends nothing while the host has not taken the session, and asks again at the next send', async () => {
		hostReports({ id: 't1', agentSessionId: 's1' });
		seed({ ...past, id: 'past-2', pendingHostTab: true });
		host = (action) =>
			action.patch?.agentSessionId
				? { ok: false, code: 'timeout', error: 'No answer.' }
				: takes(action);
		expect(await sendHostedTurn(session(), 'past-2', 'go on', [])).toBeNull();
		expect(asked('send')).toEqual([]);
		expect(toast).toHaveBeenCalledWith(expect.objectContaining({ color: 'red' }));

		host = takes;
		hostReports({ id: 't1', agentSessionId: 's1' }, { id: 'past-2' });
		expect(await sendHostedTurn(session(), 'past-2', 'go on', [])).toEqual({ status: 'started' });
		const last = act$.mock.calls.slice(-2).map((call) => call[2]);
		expect(last[0].patch).toEqual({ agentSessionId: 's-old' });
		expect(last[1].kind).toBe('send');
	});
});

describe('a snoozed tab of a hosted agent', () => {
	const both = () =>
		hostReports({ id: 't1', agentSessionId: 's1' }, { id: 't2', agentSessionId: 's2' });

	function snooze(): string {
		both();
		seed({ id: 't2', agentSessionId: 's2', logs: [reply], hostSeenAt: 1 });
		const parked = snoozeTab(session(), 't2', Date.now() + 60_000)!;
		useSessionStore.setState({ sessions: [parked.session as Session] });
		return session().snoozedTabs![0].id;
	}

	it('stays away here while the host keeps it, and comes back at the wake', () => {
		const snoozeId = snooze();
		syncHostedAgents();
		expect(tab('t2')).toBeUndefined();
		expect(asked('close-tab')).toEqual([]);

		wakeSnoozeNow('row', snoozeId);
		syncHostedAgents();
		expect(session().aiTabs.filter(({ id }) => id === 't2')).toHaveLength(1);
		expect(tab('t2')?.logs[0]).toMatchObject(reply);
	});

	it('comes back though another computer closed the tab meanwhile', () => {
		const snoozeId = snooze();
		hostReports({ id: 't1', agentSessionId: 's1' });
		syncHostedAgents();
		wakeSnoozeNow('row', snoozeId);
		syncHostedAgents();
		expect(tab('t2')?.agentSessionId).toBe('s2');
	});

	it('is closed on the host when the snooze is dismissed, and not drawn back', () => {
		dismissSnoozeNow('row', snooze());
		expect(asked('close-tab')).toEqual([{ kind: 'close-tab', tabId: 't2' }]);
		syncHostedAgents();
		expect(tab('t2')).toBeUndefined();
	});
});

describe('pins of a hosted agent', () => {
	it('go to the host, and follow what the host reports, an empty list too', async () => {
		hostReports({ id: 't1', agentSessionId: 's1' });
		seed();
		toggleMessagePin('row', 't1', pinnableRows(tab('t1')!.logs)[0]);
		expect(asked('update-tab')).toEqual([
			{ kind: 'update-tab', tabId: 't1', patch: { pinnedMessages: tab('t1')!.pinnedMessages } },
		]);
		// The host's older record, read before it took the pin, does not blink it away.
		syncHostedAgents();
		expect(tab('t1')?.pinnedMessages).toHaveLength(1);
		await flush();
		hostReports({ id: 't1', agentSessionId: 's1', pinnedMessages: tab('t1')!.pinnedMessages });
		syncHostedAgents();
		// Another computer pins one more, then removes both.
		hostReports({ id: 't1', agentSessionId: 's1', pinnedMessages: [pin('a'), pin('b')] });
		syncHostedAgents();
		expect(tab('t1')?.pinnedMessages?.map(({ id }) => id)).toEqual(['a', 'b']);
		const settled = session();
		syncHostedAgents();
		expect(session()).toBe(settled);
		hostReports({ id: 't1', agentSessionId: 's1', pinnedMessages: [] });
		syncHostedAgents();
		expect(tab('t1')?.pinnedMessages).toEqual([]);
	});

	it('stay here without a word on a host too old to keep them', async () => {
		host = () => ({
			ok: false,
			code: 'unsupported',
			error: 'This host does not keep pinned messages.',
		});
		hostReports({ id: 't1', agentSessionId: 's1' });
		seed();
		setTabPins('row', 't1', [pin('mine')]);
		await flush();
		syncHostedAgents();
		expect(tab('t1')?.pinnedMessages).toEqual([pin('mine')]);
		expect(toast).not.toHaveBeenCalled();
	});

	it('made here before the host kept pins are offered to it once', async () => {
		hostReports({ id: 't1', agentSessionId: 's1' });
		seed();
		useSessionStore.setState({
			sessions: [
				{
					...session(),
					aiTabs: session().aiTabs.map((t) => ({ ...t, pinnedMessages: [pin('old')] })),
				},
			],
		});
		syncHostedAgents();
		await flush();
		syncHostedAgents();
		expect(asked('update-tab')).toEqual([
			{ kind: 'update-tab', tabId: 't1', patch: { pinnedMessages: [pin('old')] } },
		]);
		expect(hostedTargetOf(session())).toBeDefined();
	});

	it('made on a streamed reply find the entry the host saved under another id', () => {
		const live = { ...pin('p'), logId: 'live-1', timestamp: 9 };
		expect(resolvePinnedRow(live, [reply])?.id).toBe('e1');
	});
});
