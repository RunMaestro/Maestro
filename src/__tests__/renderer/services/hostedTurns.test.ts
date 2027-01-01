/**
 * Tests for `services/hostedTurns.ts`: a hosted agent's send, Stop, and tab actions reach its host
 * through the mirror service (`window.maestro.federation.act`), with the tab's own settings as the
 * sender's overrides, and a tab the host lacks opens a new host tab instead of resuming here.
 */

import { act } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	closeHostedTab,
	closingHostTabIds,
	openingHostTabIds,
	OPENING_HOST_TAB_MAX_MS,
	controlHostedAutoRun,
	hostedTargetOf,
	hostingEnabled,
	hostedTurnOverrides,
	interruptHostedTurn,
	openHostedTab,
	sendHostedTurn,
	settleHostedWizardTab,
	startHostedAutoRun,
	startHostedConversation,
	starHostedTab,
	UNCONFIRMED_SEND_MS,
	unconfirmedEntryId,
} from '../../../renderer/services/hostedTurns';
import { useFederationStationStore } from '../../../renderer/services/federationStations';
import { useNotificationStore } from '../../../renderer/stores/notificationStore';
import { usePeerMirrorStore } from '../../../renderer/stores/peerMirrorStore';
import { updateAiTab, useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { projectHostedSession } from '../../../renderer/utils/hostedSession';
import {
	createMirroredPeer,
	replacePeerAgents,
} from '../../../shared/maestro-lib/client/peer-mirror';
import { HISTORY_COMMAND_TEXT } from '../../../shared/maestroBuiltinCommandText';
import { resetStores } from '../../helpers';
import { createMockSession } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';

const maestro = window.maestro as unknown as Record<string, unknown>;
const act$ = vi.fn();

function hydrateHost() {
	const { peer } = replacePeerAgents(
		createMirroredPeer({ peerId: 'box', remoteId: 'r1', name: 'Box' }),
		[{ id: 'h1', name: 'Docs', toolType: 'claude-code', aiTabs: [{ id: 't1' }] }],
		[],
		1
	);
	usePeerMirrorStore.getState().hydrate([{ ...peer, connection: 'connected' }]);
}

const row = () =>
	createMockSession({
		id: 'row',
		name: 'Docs',
		liftedTo: { peer: 'box', agentId: 'h1', at: 1 },
		activeTabId: 't1',
		aiTabs: [
			createMockAITab({ id: 't1', customModel: 'opus', readOnlyMode: true }),
			createMockAITab({ id: 'kept', agentSessionId: null }),
		],
	});

describe('hostedTurns', () => {
	beforeEach(() => {
		resetStores(usePeerMirrorStore, useSessionStore, useFederationStationStore);
		useSettingsStore.setState({ federationHostedAgents: true });
		act$.mockReset();
		act$.mockResolvedValue({ ok: true, result: { kind: 'send', receipt: { status: 'started' } } });
		maestro.federation = { act: act$ };
	});

	afterEach(() => {
		delete maestro.federation;
	});

	it('finds no host target while hosted agents were never switched on (undefined is off)', () => {
		hydrateHost();
		useSettingsStore.setState({ federationHostedAgents: undefined as unknown as boolean });
		expect(hostingEnabled()).toBe(false);
		expect(hostedTargetOf(row())).toBeUndefined();
	});

	it('finds no host target while hosted agents are switched off', () => {
		hydrateHost();
		useSettingsStore.setState({ federationHostedAgents: false });
		expect(hostedTargetOf(row())).toBeUndefined();
	});

	it('finds the host target only for a record with a pointer', () => {
		hydrateHost();
		expect(hostedTargetOf(createMockSession())).toBeUndefined();
		expect(hostedTargetOf(row())).toMatchObject({ peerId: 'box', agentId: 'h1' });
	});

	it.each([undefined, 'r1'])(
		'uses the saved Federation owner for Send and Stop after an SSH edit (binding %s)',
		async (hostRemoteId) => {
			hydrateHost();
			const { box } = usePeerMirrorStore.getState().peers;
			usePeerMirrorStore.getState().hydrate([
				{ ...box, peerId: hostRemoteId ? 'renamed' : box.peerId },
				{
					...box,
					peerId: hostRemoteId ? box.peerId : 'fallback',
					remoteId: 'r2',
					agents: [],
				},
			]);
			const base = row();
			const session = {
				...base,
				liftedTo: { ...base.liftedTo!, hostRemoteId },
				sessionSshRemoteConfig: { enabled: true, remoteId: 'r1' },
			};
			useSessionStore.setState({ sessions: [session] });
			useSessionStore
				.getState()
				.updateSession(session.id, { sessionSshRemoteConfig: { enabled: true, remoteId: 'r2' } });
			const edited = useSessionStore.getState().sessions[0];
			act$
				.mockResolvedValueOnce({
					ok: true,
					result: { kind: 'send', receipt: { status: 'started' } },
				})
				.mockResolvedValueOnce({ ok: true, result: { kind: 'interrupt' } });
			expect(await sendHostedTurn(edited, 't1', 'hello', [])).toEqual({ status: 'started' });
			expect(await interruptHostedTurn(edited, 't1')).toEqual({ notStoppedTabIds: [] });
			expect(act$.mock.calls).toEqual([
				[
					{ remoteId: 'r1' },
					'h1',
					expect.objectContaining({ kind: 'send', tabId: 't1', text: 'hello' }),
				],
				[{ remoteId: 'r1' }, 'h1', { kind: 'interrupt', tabId: 't1' }],
			]);
		}
	);

	it('routes station sends by remote ID and keeps them remote-only while unavailable or disabled', async () => {
		hydrateHost();
		const host = usePeerMirrorStore.getState().peers.box;
		const replacement = { ...host, remoteId: 'unrelated' };
		const renamed = { ...host, peerId: 'renamed', name: 'Renamed' };
		const base = row();
		const station = { ...base, liftedTo: { ...base.liftedTo!, stationRemoteId: host.remoteId } };
		usePeerMirrorStore.getState().hydrate([replacement]);
		expect(hostedTargetOf(station)).toMatchObject({ address: { remoteId: 'r1' } });
		expect(await sendHostedTurn(station, 't1', 'offline', [])).toBeNull();
		usePeerMirrorStore.getState().hydrate([replacement, renamed]);
		useSettingsStore.setState({ federationHostedAgents: false });
		expect(hostedTargetOf(station)).toBeDefined();
		expect(await sendHostedTurn(station, 't1', 'disabled', [])).toBeNull();
		expect(act$).not.toHaveBeenCalled();

		useSettingsStore.setState({ federationHostedAgents: true });
		expect(await sendHostedTurn(station, 't1', 'online', [])).toEqual({ status: 'started' });
		expect(act$).toHaveBeenCalledWith(
			{ remoteId: 'r1' },
			'h1',
			expect.objectContaining({ kind: 'send', text: 'online', tabId: 't1' })
		);
	});

	it("reads the tab's own model, effort, read-only, and save to History as overrides", () => {
		expect(
			hostedTurnOverrides(
				createMockAITab({ customModel: 'opus', readOnlyMode: true, saveToHistory: false })
			)
		).toEqual({ model: 'opus', readOnly: true, saveToHistory: false });
		expect(hostedTurnOverrides(undefined)).toBeUndefined();
	});

	it("carries the tab's Daybreak choice as an override", () => {
		expect(hostedTurnOverrides(createMockAITab({ cyberAccessProgram: 'standard' }))).toMatchObject({
			cyberAccessProgram: 'standard',
		});
	});

	it('sends text and images to the host tab with the tab overrides', async () => {
		hydrateHost();
		const session = row();
		expect(await sendHostedTurn(session, 't1', 'hi', ['data:image/png;base64,AA'])).toEqual({
			status: 'started',
		});
		expect(act$).toHaveBeenCalledWith({ remoteId: 'r1' }, 'h1', {
			kind: 'send',
			tabId: 't1',
			text: 'hi',
			images: ['data:image/png;base64,AA'],
			overrides: expect.objectContaining({ model: 'opus', readOnly: true }),
			entryId: expect.any(String),
		});
	});

	it('draws the sent message before the host answers, under the id the host writes it with', async () => {
		hydrateHost();
		const session = row();
		useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
		let answer!: (value: unknown) => void;
		act$.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
		const sent = sendHostedTurn(session, 't1', 'hello there', ['data:image/png;base64,AA']);
		await vi.waitFor(() => expect(act$).toHaveBeenCalled(), { interval: 5 });
		const logs = () => useSessionStore.getState().sessions[0].aiTabs[0].logs;
		// Drawn while the host has not answered yet.
		expect(logs()).toEqual([
			expect.objectContaining({
				source: 'user',
				text: 'hello there',
				images: ['data:image/png;base64,AA'],
			}),
		]);
		const bubbleId = logs()[0].id;
		expect(act$.mock.calls[0][2]).toMatchObject({ entryId: bubbleId });
		answer({ ok: true, result: { kind: 'send', receipt: { status: 'started' } } });
		expect(await sent).toEqual({ status: 'started' });
		expect(logs().map((entry) => entry.id)).toEqual([bubbleId]);
	});

	it.each([
		[
			'queued',
			{
				ok: true,
				result: {
					kind: 'send',
					receipt: { status: 'queued', itemId: 'q1', position: 1, queueLength: 1 },
				},
			},
		],
		['refused', { ok: false, error: 'Agent is gone' }],
	])('takes the drawn message back when the host %s it', async (_label, reply) => {
		hydrateHost();
		const session = row();
		useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
		act$.mockResolvedValueOnce(reply);
		await sendHostedTurn(session, 't1', 'later', []);
		expect(act$.mock.calls[0][2]).toMatchObject({ entryId: expect.any(String) });
		expect(useSessionStore.getState().sessions[0].aiTabs[0].logs).toEqual([]);
	});

	describe('a message whose receipt was lost', () => {
		const LOST = { ok: false, code: 'timeout', unknown: true, error: 'No answer in time.' };
		const image = 'data:image/png;base64,AA';
		const sentIds = () =>
			act$.mock.calls.map(([, , action]) => (action as { entryId?: string }).entryId);
		const logs = () => useSessionStore.getState().sessions[0].aiTabs[0].logs;
		const seed = () => {
			hydrateHost();
			const session = row();
			useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
			useNotificationStore.setState({ toasts: [] });
			return session;
		};

		it('goes again under the same id, so the host runs it once', async () => {
			const session = seed();
			act$.mockResolvedValueOnce(LOST).mockResolvedValueOnce(LOST);
			await sendHostedTurn(session, 't1', 'look at this', [image]);
			await sendHostedTurn(session, 't1', 'look at this', [image]);
			await sendHostedTurn(session, 't1', 'look at this', [image]);
			expect(new Set(sentIds()).size).toBe(1);

			// The host confirmed it: the same words after that are a new message.
			await sendHostedTurn(session, 't1', 'look at this', [image]);
			expect(sentIds()[3]).not.toBe(sentIds()[0]);
		});

		it('keeps the id of each lost message, not only of the newest', async () => {
			const session = seed();
			act$.mockResolvedValueOnce(LOST).mockResolvedValueOnce(LOST);
			await sendHostedTurn(session, 't1', 'first lost', []);
			await sendHostedTurn(session, 't1', 'second lost', []);
			await sendHostedTurn(session, 't1', 'first lost', []);
			await sendHostedTurn(session, 't1', 'second lost', []);
			expect(sentIds().slice(2)).toEqual(sentIds().slice(0, 2));
		});

		it('gives other words, or other images, an id of their own', async () => {
			const session = seed();
			act$.mockResolvedValueOnce(LOST);
			await sendHostedTurn(session, 't1', 'lost words', [image]);
			await sendHostedTurn(session, 't1', 'lost words', []);
			await sendHostedTurn(session, 't1', 'other words', [image]);
			expect(new Set(sentIds()).size).toBe(3);
		});

		it('is forgotten when it expires, with no later send to clear it', async () => {
			const session = seed();
			// Only the timer runs: the clock stands still, so no later lookup can call it expired.
			vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
			try {
				act$.mockResolvedValueOnce(LOST);
				await sendHostedTurn(session, 't1', 'look at this', [image]);
				vi.advanceTimersByTime(UNCONFIRMED_SEND_MS - 1);
				expect(unconfirmedEntryId(session, 't1', 'look at this', [image])).toBe(sentIds()[0]);
				vi.advanceTimersByTime(1);
				expect(unconfirmedEntryId(session, 't1', 'look at this', [image])).toBeUndefined();
			} finally {
				vi.useRealTimers();
			}
		});

		it('is a new message once the tab shows that the first copy arrived', async () => {
			const session = seed();
			act$.mockResolvedValueOnce(LOST);
			await sendHostedTurn(session, 't1', 'continue', []);
			const lostId = sentIds()[0] as string;
			updateAiTab('row', 't1', (tab) => ({
				...tab,
				logs: [{ id: lostId, timestamp: 1, source: 'user', text: 'continue' }],
			}));
			await sendHostedTurn(session, 't1', 'continue', []);
			expect(sentIds()[1]).not.toBe(lostId);
		});

		it("keeps the host's copy when it lands while the second send waits", async () => {
			const session = seed();
			act$.mockResolvedValueOnce(LOST);
			await sendHostedTurn(session, 't1', 'just once', []);
			act$.mockImplementationOnce(async (_peer, _agent, action: { entryId: string }) => {
				updateAiTab('row', 't1', (tab) => ({
					...tab,
					logs: [{ id: action.entryId, timestamp: 1, source: 'user', text: 'just once' }],
				}));
				return LOST;
			});
			await sendHostedTurn(session, 't1', 'just once', []);
			expect(logs().map((entry) => entry.id)).toEqual([sentIds()[0]]);
		});

		it('is not called "not sent"', async () => {
			const session = seed();
			act$.mockResolvedValueOnce(LOST);
			await sendHostedTurn(session, 't1', 'maybe there', []);
			const [toast] = useNotificationStore.getState().toasts;
			expect(toast.title).toBe('Message not confirmed');
			expect(toast.message).toContain('may have taken it');
		});
	});

	it.each([
		['a message that already has its entry', 'hello', { entryId: 'kept-1' }],
		['a held message', 'hello', { held: true }],
		['a slash command', '/compact', {}],
	])('draws no bubble for %s', async (_label, text, opts) => {
		hydrateHost();
		const session = row();
		useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
		await sendHostedTurn(session, 't1', text, [], opts);
		expect(useSessionStore.getState().sessions[0].aiTabs[0].logs).toEqual([]);
		const sentEntryId = (act$.mock.calls[0][2] as { entryId?: string }).entryId;
		expect(sentEntryId).toBe((opts as { entryId?: string }).entryId);
	});

	it("hands a merge's context to the host tab ahead of the send, and spends it here once sent", async () => {
		hydrateHost();
		const base = row();
		const session = createMockSession({
			...base,
			aiTabs: [{ ...base.aiTabs[0], pendingMergedContext: 'Additional context' }, base.aiTabs[1]],
		});
		useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
		act$
			.mockResolvedValueOnce({ ok: true, result: { kind: 'update-tab', tabId: 't1' } })
			.mockResolvedValueOnce({
				ok: true,
				result: { kind: 'send', receipt: { status: 'started' } },
			});

		expect(await sendHostedTurn(session, 't1', "I'm merging context", [])).toEqual({
			status: 'started',
		});
		// The host prepends it to the turn's prompt, as a local send does; the message stays as typed.
		expect(act$.mock.calls.map((call) => call[2])).toEqual([
			{ kind: 'update-tab', tabId: 't1', patch: { mergedContext: 'Additional context' } },
			expect.objectContaining({ kind: 'send', tabId: 't1', text: "I'm merging context" }),
		]);
		expect(useSessionStore.getState().sessions[0].aiTabs[0].pendingMergedContext).toBeUndefined();
	});

	it('never hands over again a context an earlier send spent while this one waited', async () => {
		hydrateHost();
		const base = row();
		// The send's own snapshot, taken when it was typed, still holds the context; the send ahead
		// of it in the tab's order has spent it since.
		const snapshot = createMockSession({
			...base,
			aiTabs: [{ ...base.aiTabs[0], pendingMergedContext: 'Additional context' }, base.aiTabs[1]],
		});
		useSessionStore.setState({ sessions: [base], activeSessionId: base.id });
		act$.mockResolvedValueOnce({
			ok: true,
			result: { kind: 'send', receipt: { status: 'started' } },
		});

		expect(await sendHostedTurn(snapshot, 't1', 'second', [])).toEqual({ status: 'started' });
		expect(act$.mock.calls.map((call) => call[2].kind)).toEqual(['send']);
	});

	it('keeps the context and sends nothing when the host refuses it', async () => {
		hydrateHost();
		const base = row();
		const session = createMockSession({
			...base,
			aiTabs: [{ ...base.aiTabs[0], pendingMergedContext: 'Additional context' }, base.aiTabs[1]],
		});
		useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
		act$.mockResolvedValueOnce({ ok: false, error: 'host is down' });

		expect(await sendHostedTurn(session, 't1', 'go on', [])).toBeNull();
		expect(act$).toHaveBeenCalledTimes(1);
		expect(useSessionStore.getState().sessions[0].aiTabs[0].pendingMergedContext).toBe(
			'Additional context'
		);
	});

	it('Queue Held sends the message held, so the host queues it paused', async () => {
		hydrateHost();
		const queued = { status: 'queued', itemId: 'q1', position: 1, queueLength: 1 };
		act$.mockResolvedValueOnce({ ok: true, result: { kind: 'send', receipt: queued } });
		// The receipt names the host's queue item: what a Steer acts on next.
		expect(await sendHostedTurn(row(), 't1', 'later', [], { held: true })).toEqual(queued);
		expect(act$).toHaveBeenCalledWith(
			{ remoteId: 'r1' },
			'h1',
			expect.objectContaining({ kind: 'send', tabId: 't1', text: 'later', held: true })
		);
	});

	it('opens a new host tab for a tab the host does not have and no session to resume, then sends there', async () => {
		hydrateHost();
		const session = row();
		useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
		act$
			.mockResolvedValueOnce({ ok: true, result: { kind: 'new-tab', tabId: 't-new' } })
			.mockResolvedValueOnce({
				ok: true,
				result: { kind: 'update-tab', tabId: 't-new' },
			});
		expect(await sendHostedTurn(session, 'kept', 'carry on', [])).toEqual({ status: 'started' });
		expect(act$).toHaveBeenNthCalledWith(1, { remoteId: 'r1' }, 'h1', { kind: 'new-tab' });
		expect(act$).toHaveBeenNthCalledWith(
			2,
			{ remoteId: 'r1' },
			'h1',
			expect.objectContaining({ kind: 'update-tab', tabId: 't-new' })
		);
		expect(act$).toHaveBeenNthCalledWith(
			3,
			{ remoteId: 'r1' },
			'h1',
			expect.objectContaining({ kind: 'send', tabId: 't-new', text: 'carry on' })
		);
		const shown = useSessionStore.getState().sessions[0];
		expect(shown.activeTabId).toBe('t-new');
	});

	it('names the tab the message landed in once the host took it, and none when it refused', async () => {
		hydrateHost();
		const generateTabName = vi.fn().mockResolvedValue('Carry On');
		maestro.tabNaming = { generateTabName };
		useSettingsStore.setState({ automaticTabNamingEnabled: true });
		try {
			const base = row();
			const session = createMockSession({
				...base,
				aiTabs: base.aiTabs.map((tab) => ({ ...tab, name: null })),
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
			act$.mockResolvedValueOnce({ ok: false, error: 'host is down' });
			expect(
				await sendHostedTurn(session, 't1', 'carry on', [], { nameFrom: { text: 'carry on' } })
			).toBeNull();
			expect(generateTabName).not.toHaveBeenCalled();

			// A kept tab's message opens a new host tab: that tab is the one named.
			act$
				.mockResolvedValueOnce({ ok: true, result: { kind: 'new-tab', tabId: 't-new' } })
				.mockResolvedValueOnce({
					ok: true,
					result: { kind: 'send', receipt: { status: 'started' } },
				});
			await sendHostedTurn(session, 'kept', 'carry on', [], { nameFrom: { text: 'carry on' } });
			await act(async () => {
				await Promise.resolve();
			});
			const tabs = useSessionStore.getState().sessions[0].aiTabs;
			expect(tabs.find((tab) => tab.id === 't-new')?.name).toBe('Carry On');
			expect(tabs.find((tab) => tab.id === 'kept')?.name).toBeNull();
			expect(act$).toHaveBeenCalledWith({ remoteId: 'r1' }, 'h1', {
				kind: 'rename-tab',
				tabId: 't-new',
				name: 'Carry On',
			});
		} finally {
			useSettingsStore.setState({ automaticTabNamingEnabled: false });
			delete maestro.tabNaming;
		}
	});

	it('refuses at once while the host is not in the mirror, sending nothing', async () => {
		expect(await sendHostedTurn(row(), 't1', 'hi', [])).toBeNull();
		expect(act$).not.toHaveBeenCalled();
	});

	it('opens, closes, stars, and stops on the host, and only for host tabs', async () => {
		hydrateHost();
		const session = row();
		useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
		act$.mockResolvedValueOnce({ ok: true, result: { kind: 'new-tab', tabId: 't2' } });
		await act(async () => {
			expect(await openHostedTab(session)).toBe('t2');
		});
		act$.mockResolvedValue({ ok: true, result: { kind: 'close-tab', tabId: 't1' } });
		closeHostedTab(session, 't1');
		closeHostedTab(session, 'kept');
		starHostedTab(session, 't1', true);
		await interruptHostedTurn(session, 't1');
		const kinds = act$.mock.calls.map((call) => call[2]);
		expect(kinds).toEqual([
			{ kind: 'new-tab' },
			// The new tab holds the defaults a local new tab starts with.
			{ kind: 'update-tab', tabId: 't2', patch: { saveToHistory: true, thinking: 'off' } },
			{ kind: 'close-tab', tabId: 't1' },
			{ kind: 'star-tab', tabId: 't1', starred: true },
			{ kind: 'interrupt', tabId: 't1' },
		]);
	});

	// #2292: the host's answer draws the new tab before the host's report lists it. Until it does,
	// the tab is reported as opening, so the sync keeps it in front instead of dropping it.
	it.each([undefined, 'r1'])(
		'holds a new host tab open until listed (station %s)',
		async (stationRemoteId) => {
			hydrateHost();
			const base = row();
			const session = { ...base, liftedTo: { ...base.liftedTo!, stationRemoteId } };
			const target = () => hostedTargetOf(session)!;
			useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
			const tabId = stationRemoteId ? 'station-open' : 't-open';
			act$.mockResolvedValueOnce({ ok: true, result: { kind: 'new-tab', tabId } });
			await act(async () => {
				expect(await openHostedTab(session)).toBe(tabId);
			});
			const opened = useSessionStore.getState().sessions[0];
			const opening = openingHostTabIds(target());
			expect(opened.activeTabId).toBe(tabId);
			expect(opening.has(tabId)).toBe(true);
			expect(projectHostedSession(opened, { agent: target().agent!, opening }).activeTabId).toBe(
				tabId
			);
			const { peer } = replacePeerAgents(
				createMirroredPeer({ peerId: 'box', remoteId: 'r1', name: 'Box' }),
				[
					{
						id: 'h1',
						name: 'Docs',
						toolType: 'claude-code',
						aiTabs: [{ id: 't1' }, { id: tabId }],
					},
				],
				[],
				2
			);
			usePeerMirrorStore.getState().hydrate([{ ...peer, connection: 'connected' }]);
			expect(openingHostTabIds(target()).has(tabId)).toBe(false);
		}
	);

	it('keeps a tab opened before station linking until its original host lists it', async () => {
		hydrateHost();
		const session = row();
		useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
		let answer!: (value: unknown) => void;
		act$.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
		const opening = openHostedTab(session);
		useFederationStationStore.setState({
			links: [{ remoteId: 'r1', peerId: 'box', name: 'Box', linked: true }],
		});
		useSessionStore.getState().setSessions((rows) =>
			rows.map((row) => ({
				...row,
				liftedTo: { ...row.liftedTo!, hostRemoteId: 'r1' },
			}))
		);
		const { box } = usePeerMirrorStore.getState().peers;
		usePeerMirrorStore.getState().hydrate([
			{ ...box, remoteId: 'r2' },
			{ ...box, peerId: 'renamed' },
		]);
		answer({ ok: true, result: { kind: 'new-tab', tabId: 'opening-through-link' } });
		expect(await opening).toBe('opening-through-link');
		const target = () => hostedTargetOf(useSessionStore.getState().sessions[0])!;
		expect(openingHostTabIds(target())).toContain('opening-through-link');
		useFederationStationStore.setState({ links: [] });
		expect(openingHostTabIds(target())).toContain('opening-through-link');
		expect(act$).toHaveBeenNthCalledWith(
			2,
			{ remoteId: 'r1' },
			'h1',
			expect.objectContaining({
				kind: 'update-tab',
				tabId: 'opening-through-link',
			})
		);
	});

	it('reports no local New Tab when unlink removes the row before the host answers', async () => {
		hydrateHost();
		const base = row();
		const station = { ...base, liftedTo: { ...base.liftedTo!, stationRemoteId: 'r1' } };
		useSessionStore.setState({ sessions: [station], activeSessionId: station.id });
		const answer = Promise.withResolvers<unknown>();
		act$.mockReturnValueOnce(answer.promise);

		const opening = openHostedTab(station);
		useSessionStore.setState({ sessions: [] });
		answer.resolve({ ok: true, result: { kind: 'new-tab', tabId: 'removed-row-new-tab' } });

		expect(await opening).toBeNull();
		expect(useSessionStore.getState().sessions).toEqual([]);
		expect(act$.mock.calls).toEqual([[{ remoteId: 'r1' }, 'h1', { kind: 'new-tab' }]]);
	});

	it('sends from a newly opened tab to its SSH owner after the peer label changes during context handoff', async () => {
		hydrateHost();
		const session = row();
		session.sessionSshRemoteConfig = { enabled: true, remoteId: 'r1' };
		useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
		act$
			.mockResolvedValueOnce({ ok: true, result: { kind: 'new-tab', tabId: 'opening-send' } })
			.mockResolvedValueOnce({ ok: true, result: { kind: 'update-tab', tabId: 'opening-send' } });
		expect(await openHostedTab(session)).toBe('opening-send');
		updateAiTab(session.id, 'opening-send', (tab) => ({
			...tab,
			pendingMergedContext: 'Additional context',
		}));

		let answer!: (value: unknown) => void;
		act$.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
		const sending = sendHostedTurn(
			useSessionStore.getState().sessions[0],
			'opening-send',
			'hi',
			[]
		);
		await vi.waitFor(() => expect(act$).toHaveBeenCalledTimes(3), { interval: 5 });
		const { box } = usePeerMirrorStore.getState().peers;
		usePeerMirrorStore.getState().hydrate([
			{ ...box, remoteId: 'r2' },
			{ ...box, peerId: 'renamed' },
		]);
		answer({ ok: true, result: { kind: 'update-tab', tabId: 'opening-send' } });
		expect(await sending).toEqual({ status: 'started' });
		expect(act$).toHaveBeenLastCalledWith(
			{ remoteId: 'r1' },
			'h1',
			expect.objectContaining({ kind: 'send', tabId: 'opening-send' })
		);
	});

	it('reads the /history baseline and outcome from the pinned remote across two renames', async () => {
		hydrateHost();
		useNotificationStore.setState({ toasts: [] });
		const base = row();
		const session = { ...base, liftedTo: { ...base.liftedTo!, stationRemoteId: 'r1' } };
		useSessionStore.setState({ sessions: [session] });
		updateAiTab(session.id, 't1', (tab) => ({ ...tab, pendingMergedContext: 'prior context' }));
		const original = usePeerMirrorStore.getState().peers.box;
		const merged = Promise.withResolvers<unknown>();
		const sent = Promise.withResolvers<unknown>();
		const dispatch = Promise.withResolvers<void>();
		act$.mockReturnValueOnce(merged.promise).mockImplementationOnce(() => {
			dispatch.resolve();
			return sent.promise;
		});
		const old = {
			id: 'previous',
			source: 'system',
			text: HISTORY_COMMAND_TEXT.saved('Previous run'),
			timestamp: 1,
		};
		const saved = {
			...old,
			id: 'current',
			text: HISTORY_COMMAND_TEXT.saved('Saved on the owning host'),
		};
		const transcript = vi.fn().mockResolvedValueOnce([old]).mockResolvedValueOnce([old, saved]);
		maestro.federation = { act: act$, transcript };
		const sending = sendHostedTurn(useSessionStore.getState().sessions[0], 't1', '/history', []);
		usePeerMirrorStore.getState().hydrate([
			{ ...original, remoteId: 'r2' },
			{ ...original, peerId: 'renamed' },
		]);
		merged.resolve({ ok: true, result: { kind: 'update-tab', tabId: 't1' } });
		await dispatch.promise;
		expect(transcript).toHaveBeenCalledTimes(1);
		usePeerMirrorStore.getState().hydrate([
			{ ...original, remoteId: 'r3', peerId: 'renamed' },
			{ ...original, peerId: 'renamed-again' },
		]);
		sent.resolve({ ok: true, result: { kind: 'send', receipt: { status: 'ran' } } });
		expect(await sending).toEqual({ status: 'ran' });
		expect(
			transcript.mock.calls.map(([address, agentId, tabId]) => [address, agentId, tabId])
		).toEqual([
			[{ remoteId: 'r1' }, 'h1', 't1'],
			[{ remoteId: 'r1' }, 'h1', 't1'],
		]);
		expect(
			useNotificationStore
				.getState()
				.toasts.filter((toast) => toast.title === 'History Entry Added')
		).toEqual([expect.objectContaining({ message: 'Saved on the owning host' })]);
	});

	// CodeRabbit on #2293: once the host has listed a tab it is settled. A later report that drops
	// it (another client closed it) must not hold it as opening, or a blank tab would stay forever;
	// a tab the host never lists is held for a bounded time only.
	it('stops holding a tab as opening once listed, and after OPENING_HOST_TAB_MAX_MS unlisted', async () => {
		hydrateHost();
		const session = row();
		const target = () => hostedTargetOf(session)!;
		useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
		const report = (tabIds: string[], seq: number) => {
			const { peer } = replacePeerAgents(
				createMirroredPeer({ peerId: 'box', remoteId: 'r1', name: 'Box' }),
				[
					{
						id: 'h1',
						name: 'Docs',
						toolType: 'claude-code',
						aiTabs: tabIds.map((id) => ({ id })),
					},
				],
				[],
				seq
			);
			usePeerMirrorStore.getState().hydrate([{ ...peer, connection: 'connected' }]);
		};
		act$.mockResolvedValueOnce({ ok: true, result: { kind: 'new-tab', tabId: 't-seen' } });
		await act(async () => {
			await openHostedTab(session);
		});
		report(['t1', 't-seen'], 2);
		expect(openingHostTabIds(target()).has('t-seen')).toBe(false);
		report(['t1'], 3);
		expect(openingHostTabIds(target()).has('t-seen')).toBe(false);

		act$.mockResolvedValueOnce({ ok: true, result: { kind: 'new-tab', tabId: 't-never' } });
		await act(async () => {
			await openHostedTab(session);
		});
		const openedAt = Date.now();
		expect(openingHostTabIds(target(), openedAt).has('t-never')).toBe(true);
		expect(openingHostTabIds(target(), openedAt + OPENING_HOST_TAB_MAX_MS + 1).has('t-never')).toBe(
			false
		);
	});

	// Parity round 5, P1: a closed host tab is not drawn back while the host catches up.
	it('holds a closed host tab as closing until the host drops it, and lets a refused close show again', async () => {
		hydrateHost();
		const session = row();
		const target = () => hostedTargetOf(session)!;
		act$.mockResolvedValueOnce({ ok: true, result: { kind: 'close-tab', tabId: 't1' } });
		closeHostedTab(session, 't1');
		await act(async () => {});
		// The host still lists t1: it stays closing.
		expect([...closingHostTabIds(target())]).toEqual(['t1']);
		// The host's update drops it: the close is settled.
		const { peer } = replacePeerAgents(
			createMirroredPeer({ peerId: 'box', remoteId: 'r1', name: 'Box' }),
			[{ id: 'h1', name: 'Docs', toolType: 'claude-code', aiTabs: [{ id: 't2' }] }],
			[],
			2
		);
		usePeerMirrorStore.getState().hydrate([{ ...peer, connection: 'connected' }]);
		expect([...closingHostTabIds(target())]).toEqual([]);
		// A close the host refuses: the host still has the tab, so it may show again.
		act$.mockResolvedValueOnce({ ok: false, error: 'Host refused.' });
		closeHostedTab(session, 't2');
		expect([...closingHostTabIds(target())]).toEqual(['t2']);
		await act(async () => {});
		expect([...closingHostTabIds(target())]).toEqual([]);
	});

	it('starts a conversation in a host tab placed after its source, named, with its first turn', async () => {
		hydrateHost();
		const session = row();
		useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
		act$
			.mockResolvedValueOnce({ ok: true, result: { kind: 'new-tab', tabId: 't-fork' } })
			.mockResolvedValueOnce({ ok: true, result: { kind: 'update-tab', tabId: 't-fork' } })
			.mockResolvedValueOnce({ ok: true, result: { kind: 'rename-tab', tabId: 't-fork' } })
			.mockResolvedValueOnce({
				ok: true,
				result: { kind: 'send', receipt: { status: 'started' } },
			});
		const notice = { id: 'n1', timestamp: 1, source: 'system' as const, text: 'Forked' };
		let tabId: string | null = null;
		await act(async () => {
			tabId = await startHostedConversation(session, {
				afterTabId: 't1',
				name: 'Forked: Docs',
				prompt: '# Forked Conversation',
				fields: { logs: [notice], permissionMode: 'readonly', readOnlyMode: true },
			});
		});
		expect(tabId).toBe('t-fork');
		expect(act$.mock.calls.map((call) => call[2])).toEqual([
			{ kind: 'new-tab' },
			{ kind: 'update-tab', tabId: 't-fork', patch: { saveToHistory: true, thinking: 'off' } },
			{ kind: 'rename-tab', tabId: 't-fork', name: 'Forked: Docs' },
			{
				kind: 'send',
				tabId: 't-fork',
				text: '# Forked Conversation',
				overrides: { readOnly: true, saveToHistory: true },
			},
		]);
		const shown = useSessionStore.getState().sessions[0];
		expect(shown.aiTabs.map((tab) => tab.id)).toEqual(['t1', 't-fork', 'kept']);
		expect(shown.activeTabId).toBe('t-fork');
		const forked = shown.aiTabs[1];
		expect(forked.name).toBe('Forked: Docs');
		expect(forked.logs).toEqual([notice]);
		expect(forked.readOnlyMode).toBe(true);
	});

	it("moves a new host tab into place when the host's update drew it first", async () => {
		hydrateHost();
		const session = createMockSession({
			...row(),
			aiTabs: [...row().aiTabs, createMockAITab({ id: 't-fork', logs: [] })],
			unifiedTabOrder: [
				{ type: 'ai', id: 't1' },
				{ type: 'ai', id: 'kept' },
				{ type: 'ai', id: 't-fork' },
			],
		});
		useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
		act$.mockResolvedValueOnce({ ok: true, result: { kind: 'new-tab', tabId: 't-fork' } });
		await act(async () => {
			await openHostedTab(session, { afterTabId: 't1' });
		});
		const shown = useSessionStore.getState().sessions[0];
		expect(shown.aiTabs.map((tab) => tab.id)).toEqual(['t1', 't-fork', 'kept']);
		expect(shown.unifiedTabOrder?.map((ref) => ref.id)).toEqual(['t1', 't-fork', 'kept']);
	});

	it('opens a compacted tab with no first turn, and in the background leaves the visible tab', async () => {
		hydrateHost();
		const session = row();
		useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
		act$
			.mockResolvedValueOnce({ ok: true, result: { kind: 'new-tab', tabId: 't-compact' } })
			.mockResolvedValueOnce({ ok: true, result: { kind: 'update-tab', tabId: 't-compact' } })
			.mockResolvedValueOnce({ ok: true, result: { kind: 'rename-tab', tabId: 't-compact' } });
		const summary = { id: 's1', timestamp: 1, source: 'ai' as const, text: 'Summary' };
		let tabId: string | null = null;
		await act(async () => {
			tabId = await startHostedConversation(session, {
				afterTabId: 't1',
				name: 'Docs Compacted',
				fields: { logs: [summary] },
				background: true,
			});
		});
		expect(tabId).toBe('t-compact');
		expect(act$.mock.calls.map((call) => call[2])).toEqual([
			{ kind: 'new-tab' },
			{ kind: 'update-tab', tabId: 't-compact', patch: { saveToHistory: true, thinking: 'off' } },
			{ kind: 'rename-tab', tabId: 't-compact', name: 'Docs Compacted' },
		]);
		const shown = useSessionStore.getState().sessions[0];
		expect(shown.aiTabs.map((tab) => tab.id)).toEqual(['t1', 't-compact', 'kept']);
		expect(shown.aiTabs[1].logs).toEqual([summary]);
		expect(shown.activeTabId).toBe('t1');
	});

	it('fails a fork whose first turn the host refuses, and keeps its prompt as the draft', async () => {
		hydrateHost();
		const session = row();
		useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
		act$
			.mockResolvedValueOnce({ ok: true, result: { kind: 'new-tab', tabId: 't-fork' } })
			.mockResolvedValueOnce({ ok: true, result: { kind: 'update-tab', tabId: 't-fork' } })
			.mockResolvedValueOnce({ ok: true, result: { kind: 'rename-tab', tabId: 't-fork' } })
			.mockResolvedValueOnce({ ok: false, error: 'Not connected to peer "box".' });
		let tabId: string | null = 'unset';
		await act(async () => {
			tabId = await startHostedConversation(session, {
				afterTabId: 't1',
				name: 'Forked: Docs',
				prompt: '# Forked Conversation',
			});
		});
		// No "Conversation Forked": the caller reads null as failure.
		expect(tabId).toBeNull();
		const forked = useSessionStore.getState().sessions[0].aiTabs.find((t) => t.id === 't-fork');
		expect(forked?.inputValue).toBe('# Forked Conversation');
	});

	it('keeps a draft typed while the refused first turn was pending, after the prompt', async () => {
		hydrateHost();
		const session = row();
		useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
		act$
			.mockResolvedValueOnce({ ok: true, result: { kind: 'new-tab', tabId: 't-fork' } })
			.mockResolvedValueOnce({ ok: true, result: { kind: 'update-tab', tabId: 't-fork' } })
			.mockResolvedValueOnce({ ok: true, result: { kind: 'rename-tab', tabId: 't-fork' } })
			.mockImplementationOnce(async () => {
				// The person types in the new tab before the host answers.
				updateAiTab(session.id, 't-fork', (tab) => ({ ...tab, inputValue: 'and also this' }));
				return { ok: false, error: 'Not connected to peer "box".' };
			});
		await act(async () => {
			await startHostedConversation(session, {
				afterTabId: 't1',
				name: 'Forked: Docs',
				prompt: '# Forked Conversation',
			});
		});
		const forked = useSessionStore.getState().sessions[0].aiTabs.find((t) => t.id === 't-fork');
		expect(forked?.inputValue).toBe('# Forked Conversation\n\nand also this\n\n');
	});

	it('starts no conversation for an agent that is not hosted', async () => {
		const plain = createMockSession({ ...row(), liftedTo: undefined });
		expect(await startHostedConversation(plain, { name: 'x', prompt: 'y' })).toBeNull();
		expect(act$).not.toHaveBeenCalled();
	});

	it("hands the host tab a finished wizard's name and provider session, as a local tab keeps them", async () => {
		hydrateHost();
		const finished = createMockSession({
			...row(),
			aiTabs: [createMockAITab({ id: 't1', name: 'auth-plan', agentSessionId: 'wizard-session' })],
		});
		const plain = createMockSession({ ...finished, id: 'plain', liftedTo: undefined });
		useSessionStore.setState({ sessions: [finished, plain], activeSessionId: finished.id });
		act$.mockResolvedValue({ ok: true, result: { kind: 'update-tab', tabId: 't1' } });

		settleHostedWizardTab('plain', 't1');
		expect(act$).not.toHaveBeenCalled();

		settleHostedWizardTab('row', 't1');
		await act(async () => {});
		expect(act$.mock.calls.map((call) => call[2])).toEqual([
			expect.objectContaining({ kind: 'rename-tab', tabId: 't1', name: 'auth-plan' }),
			{ kind: 'update-tab', tabId: 't1', patch: { agentSessionId: 'wizard-session' } },
		]);
	});

	it('sends nothing when the host tab already holds the name and session', () => {
		const { peer } = replacePeerAgents(
			createMirroredPeer({ peerId: 'box', remoteId: 'r1', name: 'Box' }),
			[
				{
					id: 'h1',
					name: 'Docs',
					toolType: 'claude-code',
					aiTabs: [{ id: 't1', name: 'auth-plan', agentSessionId: 'same' }],
				},
			],
			[],
			1
		);
		usePeerMirrorStore.getState().hydrate([{ ...peer, connection: 'connected' }]);
		const session = createMockSession({
			...row(),
			aiTabs: [createMockAITab({ id: 't1', name: 'auth-plan', agentSessionId: 'same' })],
		});
		useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
		settleHostedWizardTab('row', 't1');
		expect(act$).not.toHaveBeenCalled();
	});
});

describe('hosted Auto Run', () => {
	const runConfig = {
		documents: [
			{ id: 'd1', filename: 'phase-1', resetOnCompletion: false, isDuplicate: false },
			{ id: 'd2', filename: 'nested/phase-2', resetOnCompletion: true, isDuplicate: false },
		],
		prompt: 'Work the tasks',
		loopEnabled: true,
		maxLoops: 3,
		model: 'opus',
		effort: 'high',
		ignoreModelHints: true,
	};

	beforeEach(() => {
		resetStores(usePeerMirrorStore, useSessionStore);
		useSettingsStore.setState({ federationHostedAgents: true });
		act$.mockReset();
		maestro.federation = { act: act$ };
		const { peer } = replacePeerAgents(
			createMirroredPeer({ peerId: 'box', remoteId: 'r1', name: 'Box' }),
			[
				{
					id: 'h1',
					name: 'Docs',
					toolType: 'claude-code',
					autoRunFolderPath: '/home/me/docs',
					aiTabs: [{ id: 't1' }],
				},
			],
			[],
			1
		);
		usePeerMirrorStore.getState().hydrate([{ ...peer, connection: 'connected' }]);
	});

	afterEach(() => {
		delete maestro.federation;
	});

	it('names the documents under the folder the panel listed, even when the host has another', async () => {
		act$.mockResolvedValue({ ok: true, result: { kind: 'auto-run' } });
		// A wizard just pointed the panel at a new subfolder; the host's record has not caught up.
		await expect(startHostedAutoRun(row(), runConfig, '/home/me/docs/Wizard-1')).resolves.toBe(
			true
		);
		expect(act$.mock.calls[0][2].launch.documents).toEqual([
			{ file: '/home/me/docs/Wizard-1/phase-1.md' },
			{ file: '/home/me/docs/Wizard-1/nested/phase-2.md', resetOnCompletion: true },
		]);
	});

	it('starts the run on the host over its own folder when none was passed, with the run choices made here', async () => {
		act$.mockResolvedValue({ ok: true, result: { kind: 'auto-run' } });
		await expect(startHostedAutoRun(row(), runConfig, '')).resolves.toBe(true);
		expect(act$).toHaveBeenCalledWith('box', 'h1', {
			kind: 'auto-run',
			launch: {
				documents: [
					{ file: '/home/me/docs/phase-1.md' },
					{ file: '/home/me/docs/nested/phase-2.md', resetOnCompletion: true },
				],
				loop: true,
				maxLoops: 3,
				model: 'opus',
				effort: 'high',
				prompt: 'Work the tasks',
				ignoreModelHints: true,
			},
		});
	});

	it("carries the panel's task selection and auto-resume choices, as an SSH run would use them", async () => {
		act$.mockResolvedValue({ ok: true, result: { kind: 'auto-run' } });
		await startHostedAutoRun(
			row(),
			{
				...runConfig,
				taskSelectionMode: 'document',
				autoResumeOnError: false,
				autoResumeAfterMin: 5,
				maxAutoResumes: 2,
			},
			''
		);
		expect(act$.mock.calls[0][2].launch).toMatchObject({
			taskSelectionMode: 'document',
			autoResumeOnError: false,
			autoResumeAfterMin: 5,
			maxAutoResumes: 2,
		});
	});

	it('leaves the defaults off the wire: one task per turn, and auto-resume on', async () => {
		act$.mockResolvedValue({ ok: true, result: { kind: 'auto-run' } });
		await startHostedAutoRun(
			row(),
			{ ...runConfig, taskSelectionMode: 'task', autoResumeOnError: true },
			''
		);
		const launch = act$.mock.calls[0][2].launch;
		expect(launch).not.toHaveProperty('taskSelectionMode');
		expect(launch).not.toHaveProperty('autoResumeOnError');
	});

	it('starts a goal run on the host', async () => {
		act$.mockResolvedValue({ ok: true, result: { kind: 'goal-run', tabId: 't9' } });
		const goal = {
			...runConfig,
			goalConfig: { goal: 'Ship it', exitCriteria: '', maxIterations: null },
		};
		await expect(startHostedAutoRun(row(), goal, '/local/copy')).resolves.toBe(true);
		expect(act$).toHaveBeenCalledWith('box', 'h1', {
			kind: 'goal-run',
			launch: { goal: 'Ship it', maxIterations: null, model: 'opus', effort: 'high' },
		});
	});

	it('says that the host opens no pull request when the run asked for one', async () => {
		const said = () =>
			useNotificationStore
				.getState()
				.toasts.filter((toast) => toast.title === 'No pull request will be opened');
		resetStores(useNotificationStore);
		const worktree = {
			enabled: true,
			path: '/wt',
			branchName: 'nightly',
			createPROnCompletion: true,
			prTargetBranch: 'rc',
		};
		act$.mockResolvedValue({ ok: true, result: { kind: 'auto-run' } });
		await startHostedAutoRun(
			row(),
			{ ...runConfig, worktree: { ...worktree, createPROnCompletion: false } },
			''
		);
		expect(said()).toHaveLength(0);
		await startHostedAutoRun(row(), { ...runConfig, worktree }, '');
		expect(said()).toHaveLength(1);
	});

	it('answers false when the host refused, and does nothing for an agent that is not hosted', async () => {
		act$.mockResolvedValue({ ok: false, error: 'busy' });
		await expect(startHostedAutoRun(row(), runConfig, '/x')).resolves.toBe(false);
		act$.mockReset();
		const local = createMockSession({ id: 'local', liftedTo: undefined });
		await expect(startHostedAutoRun(local, runConfig, '/x')).resolves.toBe(false);
		expect(controlHostedAutoRun(local, 'stop')).toBe(false);
		expect(act$).not.toHaveBeenCalled();
	});

	it('sends a control to the host', () => {
		act$.mockResolvedValue({ ok: true, result: { kind: 'auto-run-control', control: 'skip' } });
		expect(controlHostedAutoRun(row(), 'skip')).toBe(true);
		expect(act$).toHaveBeenCalledWith('box', 'h1', { kind: 'auto-run-control', control: 'skip' });
	});
});
