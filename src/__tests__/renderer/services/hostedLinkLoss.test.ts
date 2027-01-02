/**
 * A turn cut by a lost link, in every mode that has a link (R4).
 *
 * An SSH agent's turn ends on this machine when its link is cut: ssh exits 255, main reports a
 * `network_error` naming the remote, the tab stops Thinking, and the outage dialog is surfaced. A
 * hosted agent's turn runs on its host, and the mirror keeps the host's last report through a
 * disconnect, so the tab used to stay Thinking forever. Now the sync ends it the same way once the
 * outage is confirmed, Stop settles it here when the host cannot be told, and once the host is back
 * the host says how the turn ended: still running, finished, or died (then the message is kept for
 * a retry, as a message the host could not take is). A local agent has no link to lose.
 *
 * With Agent Resilience on (R13), the cut turn's message is kept at the cut under the same
 * auto-retry card an SSH turn's gets, drawn once, and the host's answer decides whether it is sent.
 */

import { act } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { syncHostedAgents } from '../../../renderer/services/hostedAgentSync';
import {
	__resetHostedLinkLossForTests,
	cutHostedTurnTabs,
	cutTurnFate,
	hostedCutsKept,
} from '../../../renderer/services/hostedLinkLoss';
import { HOST_REPORT_REQUEST_MS } from '../../../renderer/services/peerMirror';
import {
	handQueuedItemToHost,
	keepTurnForHost,
	sendTakenItemToHost,
} from '../../../renderer/services/hostedQueuedTurn';
import { interruptTurn } from '../../../renderer/services/turnInterrupt';
import { registerContextCompactionSpawner } from '../../../renderer/services/contextCompaction';
import { TURN_CANCELED_NOTE } from '../../../shared/maestro-lib/store/transcript';
import { usePeerMirrorStore } from '../../../renderer/stores/peerMirrorStore';
import {
	getRetryEntry,
	heldOnHostOf,
	hostSettledText,
	HOST_RETRIES_TEXT,
	HOST_TURN_ERRORED_TEXT,
	noteDirectDispatch,
	notOnHostText,
	registerAgentErrorSurfacer,
	registerDispatchDepsProvider,
	resetDispatchSnapshotsForTests,
	retryNow,
	scheduleRetryForError,
	stopRetriesForAgent,
	useRetryStore,
	type RaisedErrorRetry,
} from '../../../renderer/stores/retryStore';
import { parseSessionId } from '../../../renderer/utils/sessionIdParser';
import {
	updateAiTab,
	updateSessionWith,
	useSessionStore,
} from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { isSshTransportError, useSshOutageStore } from '../../../renderer/stores/sshOutageStore';
import type { AgentError, LogEntry, Session } from '../../../renderer/types';
import { projectHostedSession } from '../../../renderer/utils/hostedSession';
import { classifyRetryableError } from '../../../shared/retryClassification';
import { liveTurnKey } from '../../../shared/maestro-lib/client/live-turn';
import type { PeerMirrorConnection } from '../../../shared/maestro-lib/client/peer-mirror';
import {
	createMirroredPeer,
	type MirroredPeer,
	replacePeerAgents,
	setPeerConnection,
} from '../../../shared/maestro-lib/client/peer-mirror';
import type { SshReachabilityEvent } from '../../../shared/sshConnection';
import { createModeSession, resetStores } from '../../helpers';
import { createMockAITab } from '../../helpers/mockTab';

const toastMock = vi.hoisted(() => vi.fn());
vi.mock('../../../renderer/stores/notificationStore', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../renderer/stores/notificationStore')>()),
	notifyToast: toastMock,
}));

const maestro = window.maestro as unknown as Record<string, unknown>;
const transcript = vi.fn();
const act$ = vi.fn();
const flush = () => act(async () => undefined);

const QUESTION: LogEntry = { id: 'u1', timestamp: 10, source: 'user', text: 'Summarize the docs' };
/** This machine's copy of the reply text a cut turn streamed (R58). */
const PARTIAL_REPLY: LogEntry = {
	id: 'host-cut-reply-t1-11',
	timestamp: 12,
	source: 'stdout',
	text: 'Partial reply',
	cutReply: true,
};
/** A message the user sent on the same tab after QUESTION, and its answer. */
const LATER_MESSAGE: LogEntry = { id: 'u2', timestamp: 30, source: 'user', text: 'And the tests?' };
const LATER_ANSWER: LogEntry = { id: 'a2', timestamp: 40, source: 'ai', text: 'The tests...' };

/** The error main reports for an SSH agent's turn when its link is cut mid-turn. */
const sshTurnError: AgentError = {
	type: 'network_error',
	message: 'Unable to connect to "Box" over SSH. Connection closed.',
	recoverable: true,
	agentId: 'claude-code',
	sessionId: 'row-ai-t1',
	timestamp: 1,
	sshRemoteId: 'r1',
};

const hostOutage: SshReachabilityEvent = {
	remoteId: 'r1',
	remoteName: 'Box',
	reachable: false,
	message: 'The Maestro host on "Box" stopped answering.',
	since: 50,
	cause: 'host',
};

function peerWith(
	state: 'idle' | 'busy',
	connection: PeerMirrorConnection,
	thinkingStartTime?: number
) {
	const { peer } = replacePeerAgents(
		createMirroredPeer({ peerId: 'box', remoteId: 'r1', name: 'Box' }),
		[
			{
				id: 'h1',
				name: 'Docs',
				toolType: 'claude-code',
				activeTabId: 't1',
				aiTabs: [
					{
						id: 't1',
						name: 'Main',
						agentSessionId: 's1',
						state,
						...(thinkingStartTime !== undefined ? { thinkingStartTime } : {}),
					},
				],
			},
		],
		[],
		1
	);
	// As the mirror sets it: a link that is down forgets that the host reported since.
	return setPeerConnection(peer, connection).peer;
}

/**
 * `peer` as the mirror holds it once the link came back and before the host's first report since:
 * connected, still the agents it listed before the link went down (R35).
 */
function reconnectedBeforeReport(peer: MirroredPeer): MirroredPeer {
	return setPeerConnection(setPeerConnection(peer, 'reconnecting').peer, 'connected').peer;
}

/** Replace the host's report without dropping the transcripts read so far. */
function hostReports(
	state: 'idle' | 'busy',
	connection: PeerMirrorConnection,
	thinkingStartTime?: number
) {
	usePeerMirrorStore.setState((current) => ({
		enabled: true,
		order: ['box'],
		peers: { ...current.peers, box: peerWith(state, connection, thinkingStartTime) },
	}));
}

/**
 * A busy hosted record. `resilience` off (the default here) is the cut with no auto-retry to take
 * its message: the tab draws the link error and a note, and the host decides once it is back.
 */
function seedHosted(resilience = false): Session {
	const session = createModeSession('hosted', {
		id: 'row',
		...(resilience ? {} : { retryOnAvailabilityErrors: false }),
		name: 'Docs',
		state: 'busy',
		busySource: 'ai',
		activeTabId: 't1',
		aiTabs: [createMockAITab({ id: 't1', state: 'busy', logs: [QUESTION] })],
		executionQueue: [],
	});
	useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
	return session;
}

const tab = () => useSessionStore.getState().sessions[0].aiTabs[0];
const record = () => useSessionStore.getState().sessions[0];
const raised: Array<{ processSessionId: string; error: AgentError }> = [];

function confirmOutage() {
	useSshOutageStore.getState().applyReachability(hostOutage);
}

describe('a turn cut by a lost link (Agent Resilience off: the cut draws its note)', () => {
	beforeEach(() => {
		resetStores(usePeerMirrorStore, useSessionStore);
		useSshOutageStore.setState({ outages: {} });
		useRetryStore.setState({ retries: {}, outages: {} });
		useSettingsStore.setState({ federationHostedAgents: true });
		__resetHostedLinkLossForTests();
		toastMock.mockReset();
		transcript.mockReset();
		act$.mockReset();
		maestro.federation = { transcript, act: act$ };
		raised.length = 0;
		registerAgentErrorSurfacer((processSessionId, error) =>
			raised.push({ processSessionId, error })
		);
		registerDispatchDepsProvider(() => ({}) as never);
		usePeerMirrorStore.getState().hydrate([peerWith('busy', 'connected')]);
		seedHosted();
		syncHostedAgents();
	});

	afterEach(() => {
		delete maestro.federation;
		registerAgentErrorSurfacer(null);
		registerDispatchDepsProvider(null);
	});

	it('ends with the same retryable connection error an SSH turn gets, naming the remote', () => {
		hostReports('busy', 'reconnecting');
		confirmOutage();
		syncHostedAgents();
		const error = tab().agentError!;
		for (const candidate of [sshTurnError, error]) {
			expect(classifyRetryableError(candidate)).toBe('availability');
			expect(isSshTransportError(candidate)).toBe(true);
		}
		expect(error).toMatchObject({
			type: sshTurnError.type,
			recoverable: sshTurnError.recoverable,
			sshRemoteId: sshTurnError.sshRemoteId,
		});
	});

	it('stays Thinking while a reconnect is in progress, before the outage is confirmed', () => {
		hostReports('busy', 'reconnecting');
		syncHostedAgents();
		expect(tab().state).toBe('busy');
		expect(tab().agentError).toBeUndefined();
	});

	it('ends the tab once the outage is confirmed: not Thinking, the error, a note, and the dialog surfaced', () => {
		hostReports('busy', 'reconnecting');
		confirmOutage();
		syncHostedAgents();
		expect(tab().state).toBe('idle');
		expect(tab().thinkingStartTime).toBeUndefined();
		expect(tab().agentError?.message).toContain('Lost the connection to the Maestro host on "Box"');
		const note = tab().logs.at(-1)!;
		expect(note).toMatchObject({ source: 'error', agentError: tab().agentError });
		expect(record().state).toBe('error');
		expect(useSshOutageStore.getState().outages.r1.surfaced).toBe(true);

		// Settled: another pass writes nothing.
		const before = record();
		syncHostedAgents();
		expect(record()).toBe(before);
	});

	it.each(['lost', 'host-down'] as const)(
		'also ends the tab when the link is given up (%s)',
		(connection) => {
			hostReports('busy', connection);
			syncHostedAgents();
			expect(tab().state).toBe('idle');
			expect(tab().agentError?.source).toBe('host-link');
		}
	);

	it('draws one link card for one cut, reworded when the outage is confirmed after the connection was lost (R12)', () => {
		const linkNotes = () => tab().logs.filter((entry) => entry.agentError?.source === 'host-link');
		hostReports('busy', 'lost');
		syncHostedAgents();
		expect(linkNotes()).toHaveLength(1);
		const first = linkNotes()[0];

		confirmOutage();
		syncHostedAgents();
		expect(linkNotes()).toHaveLength(1);
		expect(linkNotes()[0].id).toBe(first.id);
		expect(linkNotes()[0].text).toContain(hostOutage.message);
		expect(tab().agentError?.timestamp).toBe(first.timestamp);

		// Back to "connection lost" only: still the one card.
		useSshOutageStore.getState().applyReachability({ ...hostOutage, reachable: true, since: 60 });
		syncHostedAgents();
		expect(linkNotes()).toHaveLength(1);
		expect(linkNotes()[0].id).toBe(first.id);
	});

	it('draws the host turn Thinking again when the host is back and still runs it, with the error cleared', async () => {
		hostReports('busy', 'reconnecting');
		confirmOutage();
		syncHostedAgents();
		expect(tab().state).toBe('idle');

		useSshOutageStore.getState().applyReachability({ ...hostOutage, reachable: true, since: 60 });
		hostReports('busy', 'connected');
		syncHostedAgents();
		expect(tab().state).toBe('busy');
		expect(tab().agentError).toBeUndefined();
		await flush();
		expect(raised).toEqual([]);
	});

	it('shows the answer of a turn that finished while the link was down, and sends nothing again', async () => {
		hostReports('busy', 'reconnecting');
		confirmOutage();
		syncHostedAgents();

		transcript.mockResolvedValue([
			QUESTION,
			{ id: 'a1', timestamp: 20, source: 'ai', text: 'The docs say...' },
		]);
		useSshOutageStore.getState().applyReachability({ ...hostOutage, reachable: true, since: 60 });
		hostReports('idle', 'connected');
		syncHostedAgents();
		await flush();
		syncHostedAgents();
		expect(tab().state).toBe('idle');
		expect(tab().agentError).toBeUndefined();
		expect(tab().logs.some((entry) => entry.id === 'a1')).toBe(true);
		expect(raised).toEqual([]);
	});

	it('keeps the message for a retry when the turn died with the host (no answer after it)', async () => {
		hostReports('busy', 'reconnecting');
		confirmOutage();
		syncHostedAgents();

		transcript.mockResolvedValue([QUESTION]);
		useSshOutageStore.getState().applyReachability({ ...hostOutage, reachable: true, since: 60 });
		hostReports('idle', 'connected');
		syncHostedAgents();
		await flush();
		expect(raised).toHaveLength(1);
		expect(raised[0].processSessionId).toBe('row-ai-t1');
		expect(raised[0].error).toMatchObject({ type: 'network_error', sshRemoteId: 'r1' });
		expect(raised[0].error.message).toContain('stopped before this turn finished');

		// Decided once: the next pass raises nothing more.
		syncHostedAgents();
		await flush();
		expect(raised).toHaveLength(1);
	});

	it('never sends the message again on a failed read, and decides on the next read that lands', async () => {
		hostReports('busy', 'reconnecting');
		confirmOutage();
		syncHostedAgents();

		transcript.mockRejectedValue(new Error('read failed'));
		useSshOutageStore.getState().applyReachability({ ...hostOutage, reachable: true, since: 60 });
		hostReports('idle', 'connected');
		syncHostedAgents();
		await flush();
		const reads = transcript.mock.calls.length;
		syncHostedAgents();
		await flush();
		syncHostedAgents();
		await flush();
		expect(raised).toEqual([]);
		// No read loop against a host that errors.
		expect(transcript).toHaveBeenCalledTimes(reads);

		// The tab's next read (a reconnect marked it stale, or the user opened it) lands.
		const version = usePeerMirrorStore.getState().beginTranscriptRead('box', 'h1', 't1');
		usePeerMirrorStore
			.getState()
			.finishTranscriptRead('box', 'h1', 't1', [QUESTION] as never, version);
		syncHostedAgents();
		await flush();
		expect(raised).toHaveLength(1);
		expect(raised[0].error.message).toContain('stopped before this turn finished');
	});

	// A tab nobody is looking at is read by nothing else. Both left the message, and every one kept
	// behind it, on the retry's countdown: up to 30 minutes after the host was back.
	it('reads again at a reconnect after a read that failed while the host was away', async () => {
		useSessionStore.setState({ activeSessionId: 'another' });
		hostReports('busy', 'reconnecting');
		confirmOutage();
		syncHostedAgents();
		transcript.mockRejectedValue(new Error('not connected'));
		hostReports('idle', 'connected');
		useSshOutageStore.getState().applyReachability({ ...hostOutage, reachable: true, since: 60 });
		syncHostedAgents();
		await flush();

		hostReports('idle', 'lost');
		syncHostedAgents();
		transcript.mockResolvedValue([QUESTION]);
		hostReports('idle', 'connected');
		syncHostedAgents();
		await flush();
		expect(raised).toHaveLength(1);
		expect(raised[0].error.message).toContain('stopped before this turn finished');
	});

	it('waits for a read still out from before the reconnect, then reads for the cut', async () => {
		useSessionStore.setState({ activeSessionId: 'another' });
		await flush();
		hostReports('busy', 'reconnecting');
		confirmOutage();
		syncHostedAgents();
		const mirror = usePeerMirrorStore.getState();
		mirror.beginTranscriptRead('box', 'h1', 't1');
		transcript.mockClear();
		transcript.mockResolvedValue([QUESTION]);
		useSshOutageStore.getState().applyReachability({ ...hostOutage, reachable: true, since: 60 });
		hostReports('idle', 'connected');
		syncHostedAgents();
		await flush();
		expect(transcript).not.toHaveBeenCalled();

		mirror.failTranscriptRead('box', 'h1', 't1', 'the link closed');
		syncHostedAgents();
		await flush();
		expect(raised).toHaveLength(1);
	});

	it.each([
		['once', 1, 1],
		['every time', Number.POSITIVE_INFINITY, 0],
	])(
		'reads again when the transcript changed %s while it was read, and never in a loop',
		async (_when, changes, decided) => {
			useSessionStore.setState({ activeSessionId: 'another' });
			hostReports('busy', 'reconnecting');
			confirmOutage();
			syncHostedAgents();
			let left = changes;
			transcript.mockImplementation(async () => {
				if (left-- > 0) {
					usePeerMirrorStore
						.getState()
						.applyPush({ peerId: 'box', event: { type: 'tab.stale', agentId: 'h1', tabId: 't1' } });
				}
				return [QUESTION];
			});
			useSshOutageStore.getState().applyReachability({ ...hostOutage, reachable: true, since: 60 });
			hostReports('idle', 'connected');
			syncHostedAgents();
			for (let i = 0; i < 20; i += 1) await flush();
			const reads = transcript.mock.calls.length;
			await flush();
			expect(raised).toHaveLength(decided);
			expect(transcript).toHaveBeenCalledTimes(reads);
		}
	);

	it.each(['before', 'after'] as const)(
		'never sends again a turn stopped here while the host could not be told (outage confirmed %s Stop)',
		async (order) => {
			hostReports('busy', 'reconnecting');
			if (order === 'before') {
				confirmOutage();
				syncHostedAgents();
				// Already ended by the outage: the tab is drawn idle, and Stop still finds its cut turn.
				expect(tab().state).toBe('idle');
			}
			syncHostedAgents();
			const result = await interruptTurn('row', { tabId: 't1' });
			expect(result).toMatchObject({ success: true, wasBusy: true, stoppedTabIds: ['t1'] });
			expect(act$).not.toHaveBeenCalled();
			if (order === 'after') {
				confirmOutage();
				syncHostedAgents();
			}

			transcript.mockResolvedValue([QUESTION]);
			useSshOutageStore.getState().applyReachability({ ...hostOutage, reachable: true, since: 60 });
			hostReports('idle', 'connected');
			syncHostedAgents();
			await flush();
			syncHostedAgents();
			await flush();
			expect(raised).toEqual([]);
		}
	);

	it('never sends again a stopped turn the host still ran, cut again by a later outage', async () => {
		hostReports('busy', 'reconnecting');
		syncHostedAgents();
		await interruptTurn('row', { tabId: 't1' });

		// Back, and the host still runs the stopped turn: Thinking again.
		transcript.mockResolvedValue([QUESTION]);
		hostReports('busy', 'connected');
		syncHostedAgents();
		await flush();
		expect(tab().state).toBe('busy');

		// The link drops again, the outage is confirmed, and the host comes back idle with no answer.
		hostReports('busy', 'reconnecting');
		confirmOutage();
		syncHostedAgents();
		useSshOutageStore.getState().applyReachability({ ...hostOutage, reachable: true, since: 60 });
		hostReports('idle', 'connected');
		syncHostedAgents();
		await flush();
		syncHostedAgents();
		await flush();
		expect(raised).toEqual([]);
	});

	it('Stop while the host is not connected ends the turn here and says the host was not told', async () => {
		hostReports('busy', 'reconnecting');
		syncHostedAgents();
		expect(tab().state).toBe('busy');

		const result = await interruptTurn('row', { tabId: 't1' });
		expect(result).toMatchObject({ success: true, stoppedTabIds: ['t1'] });
		expect(act$).not.toHaveBeenCalled();
		expect(tab().state).toBe('idle');
		expect(toastMock).toHaveBeenCalledWith(
			expect.objectContaining({ title: 'Stopped here', color: 'orange' })
		);
		// The host was not told, so it writes no line: the tab ends on the one a local Stop writes
		// (CodeRabbit on #2154).
		const canceled = () => tab().logs.filter((entry) => entry.text === TURN_CANCELED_NOTE);
		expect(canceled()).toHaveLength(1);
		// The mirror still says busy; the tab stays ended until the host reports again.
		syncHostedAgents();
		expect(tab().state).toBe('idle');
		expect(canceled()).toHaveLength(1);

		// Back, and the host still runs it: Thinking again, and Stop goes to the host.
		hostReports('busy', 'connected');
		syncHostedAgents();
		expect(tab().state).toBe('busy');
	});

	it('Stop with the host connected still goes to the host', async () => {
		act$.mockResolvedValue({ ok: true, result: { kind: 'interrupt' } });
		await interruptTurn('row', { tabId: 't1' });
		expect(act$).toHaveBeenCalledWith({ remoteId: 'r1' }, 'h1', { kind: 'interrupt', tabId: 't1' });
		expect(toastMock).not.toHaveBeenCalled();
	});

	// Pedsidian, 2026-12-17: an older desktop host served a stored `busy` that outlived its turn, so
	// the tab drew "Thinking" for 11 hours and Stop, which the host answered with nothing stopped,
	// changed nothing here.
	describe('a busy report the host disowns when told to stop it', () => {
		const disowned = { kind: 'interrupt', targetTabIds: ['t1'], stoppedTabIds: [] };

		it('draws the tab idle until the host reports the tab idle or a new turn', async () => {
			hostReports('busy', 'connected', 1_000);
			syncHostedAgents();
			expect(tab().state).toBe('busy');

			act$.mockResolvedValue({ ok: true, result: disowned });
			await interruptTurn('row', { tabId: 't1' });
			expect(tab().state).toBe('idle');
			expect(record().state).toBe('idle');

			// The same stale report again: still idle.
			hostReports('busy', 'connected', 1_000);
			syncHostedAgents();
			expect(tab().state).toBe('idle');

			// A new turn on the host: drawn running.
			hostReports('busy', 'connected', 2_000);
			syncHostedAgents();
			expect(tab().state).toBe('busy');
			expect(tab().thinkingStartTime).toBe(2_000);
		});

		it('forgets the disowned report once the host reports the tab idle', async () => {
			hostReports('busy', 'connected', 1_000);
			syncHostedAgents();
			act$.mockResolvedValue({ ok: true, result: disowned });
			await interruptTurn('row', { tabId: 't1' });

			hostReports('idle', 'connected');
			syncHostedAgents();
			// The host's next turn reuses no state from the old one, even with the same start stamp.
			hostReports('busy', 'connected', 1_000);
			syncHostedAgents();
			expect(tab().state).toBe('busy');
		});

		it('draws a turn the host streams after the Stop, though its record did not move', async () => {
			hostReports('busy', 'connected', 1_000);
			syncHostedAgents();
			act$.mockResolvedValue({ ok: true, result: disowned });
			await interruptTurn('row', { tabId: 't1' });
			expect(tab().state).toBe('idle');

			usePeerMirrorStore.setState((current) => ({
				peers: {
					...current.peers,
					box: {
						...current.peers.box!,
						liveTurns: {
							[liveTurnKey('h1', 't1')]: { startedAt: Date.now() + 1_000, entries: [], busy: true },
						},
					},
				},
			}));
			syncHostedAgents();
			expect(tab().state).toBe('busy');
		});

		it('leaves a tab the host did stop to the host', async () => {
			hostReports('busy', 'connected', 1_000);
			syncHostedAgents();
			act$.mockResolvedValue({
				ok: true,
				result: { kind: 'interrupt', targetTabIds: ['t1'], stoppedTabIds: ['t1'] },
			});
			await interruptTurn('row', { tabId: 't1' });
			syncHostedAgents();
			expect(tab().state).toBe('busy');
		});
	});

	it('draws a running turn running once the mirror is connected, while the SSH outage is still on record (R11)', async () => {
		// The SSH link drops: the SSH outage is confirmed, and the tab is drawn ended.
		const sshOutage: SshReachabilityEvent = { ...hostOutage, cause: 'ssh', message: 'ssh died' };
		hostReports('busy', 'reconnecting');
		useSshOutageStore.getState().applyReachability(sshOutage);
		syncHostedAgents();
		expect(tab().state).toBe('idle');

		// The mirror reconnects and the host still runs the turn. The SSH outage clears only on its
		// own 30 s re-probe, so it is still on record here.
		transcript.mockResolvedValue([QUESTION]);
		hostReports('busy', 'connected');
		syncHostedAgents();
		expect(useSshOutageStore.getState().outages.r1).toBeDefined();
		expect(tab().state).toBe('busy');
		expect(tab().agentError).toBeUndefined();
		expect(record().state).toBe('busy');

		// Stop goes to the host, as for any running hosted turn: nothing ends here.
		act$.mockResolvedValue({ ok: true, result: { kind: 'interrupt' } });
		await interruptTurn('row', { tabId: 't1' });
		expect(act$).toHaveBeenCalledWith({ remoteId: 'r1' }, 'h1', { kind: 'interrupt', tabId: 't1' });
		expect(toastMock).not.toHaveBeenCalled();

		// The cut is settled by the host's report: nothing is kept or sent again.
		await flush();
		syncHostedAgents();
		await flush();
		expect(raised).toEqual([]);
	});

	// Parity R54: no copy was kept at the cut (the link loss has no retry here) and no retry waits,
	// so there is no prompt to resend. The turn's own error (a retryable quota limit) is drawn once,
	// from the host's transcript; raising it here would add a second error entry and the error
	// state, then hold the message as well.
	it('draws a cut turn that ended on its own error once, and raises nothing with no prompt to resend (R54)', async () => {
		const QUOTA: LogEntry = {
			id: 'e1',
			timestamp: 20,
			source: 'error',
			text: 'Claude AI usage limit reached|1755500000',
			turnEnded: true,
		};
		expect(
			classifyRetryableError({ type: 'unknown', message: QUOTA.text, recoverable: true })
		).toBe('token-exhaustion');
		hostReports('busy', 'reconnecting');
		confirmOutage();
		syncHostedAgents();
		expect(record().executionQueue).toEqual([]);

		transcript.mockResolvedValue([QUESTION, QUOTA]);
		useSshOutageStore.getState().applyReachability({ ...hostOutage, reachable: true, since: 60 });
		hostReports('idle', 'connected');
		syncHostedAgents();
		await flush();
		syncHostedAgents();
		await flush();

		expect(raised).toEqual([]);
		expect(getRetryEntry('row', 't1')).toBeUndefined();
		// The turn's own error, once (the link card beside it is the cut's, as on an SSH tab).
		const turnErrors = tab().logs.filter(
			(entry) => entry.source === 'error' && entry.agentError?.source !== 'host-link'
		);
		expect(turnErrors).toEqual([expect.objectContaining({ id: 'e1' })]);
		expect(record().state).not.toBe('error');
		// Held for the user to send again, with a toast saying why (no retry card stands for it).
		expect(record().executionQueue).toEqual([
			expect.objectContaining({ text: QUESTION.text, paused: true }),
		]);
		expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ title: 'Not sent' }));
	});
});

describe('projectHostedSession with the link lost', () => {
	const linkLost: AgentError = {
		type: 'network_error',
		source: 'host-link',
		message: 'Lost the connection to the Maestro host on "Box" during this turn.',
		recoverable: true,
		agentId: 'claude-code',
		sshRemoteId: 'r1',
		timestamp: 50,
	};
	const agent = peerWith('busy', 'connected').agents[0];

	it('puts the note after the live entries of the turn, and settles on the second pass', () => {
		const local = createModeSession('hosted', {
			id: 'row',
			activeTabId: 't1',
			aiTabs: [createMockAITab({ id: 't1', state: 'busy', logs: [QUESTION] })],
		});
		const liveTurns = {
			[liveTurnKey('h1', 't1')]: {
				entries: [{ id: 'live1', timestamp: 70, source: 'stdout', text: 'partial' }],
			},
		} as never;
		const once = projectHostedSession(local, { agent, liveTurns, linkLost });
		expect(once.aiTabs[0].logs.map((entry) => entry.id)).toEqual([
			'u1',
			'live1',
			'host-link-t1-u1',
		]);
		expect(projectHostedSession(once, { agent, liveTurns, linkLost })).toBe(once);
	});

	it('still draws a live entry that moves on while the note is last', () => {
		const local = createModeSession('hosted', {
			id: 'row',
			activeTabId: 't1',
			aiTabs: [createMockAITab({ id: 't1', state: 'busy', logs: [QUESTION] })],
		});
		const live = (text: string) =>
			({
				[liveTurnKey('h1', 't1')]: {
					entries: [{ id: 'live1', timestamp: 70, source: 'stdout', text }],
				},
			}) as never;
		const once = projectHostedSession(local, { agent, liveTurns: live('partial'), linkLost });
		const twice = projectHostedSession(once, {
			agent,
			liveTurns: live('partial answer'),
			linkLost,
		});
		expect(twice.aiTabs[0].logs.find((entry) => entry.id === 'live1')?.text).toBe('partial answer');
		expect(twice.aiTabs[0].logs.at(-1)?.id).toBe('host-link-t1-u1');
	});

	// Parity R58: the reply text a turn streamed before the cut is drawn as an SSH turn's is: a
	// reply row (an SSH desktop flushes the streamed answer as data when the process ends), never a
	// thinking row, and it stays above the resend's answer.
	it('draws the reply text streamed before the cut as a reply row that stays, as SSH does (R58)', () => {
		const partial = 'Partial reply before the cut.';
		// What an SSH tab holds after its link is cut mid-reply: the message, then the reply text.
		const sshKinds = ['user', 'stdout'];
		const local = createModeSession('hosted', {
			id: 'row',
			activeTabId: 't1',
			aiTabs: [createMockAITab({ id: 't1', state: 'busy', showThinking: 'on', logs: [QUESTION] })],
		});
		const liveTurns = {
			[liveTurnKey('h1', 't1')]: {
				startedAt: 11,
				busy: true,
				entries: [{ id: 'live1', timestamp: 12, source: 'thinking', text: partial }],
				answerText: partial,
				answerAt: 12,
			},
		} as never;
		const during = projectHostedSession(local, { agent, liveTurns, linkLost });
		const rows = during.aiTabs[0].logs.filter((entry) => entry.agentError?.source !== 'host-link');
		expect(rows.map((entry) => entry.source)).toEqual(sshKinds);
		expect(rows[1]).toMatchObject({ source: 'stdout', text: partial, cutReply: true });
		expect(rows[1].hostLive).toBeUndefined();
		// Settles: the next pass makes no second copy.
		expect(projectHostedSession(during, { agent, liveTurns, linkLost })).toBe(during);

		// The host is back: no live tail, its transcript holds the resend's answer.
		const back = projectHostedSession(during, {
			agent: peerWith('idle', 'connected').agents[0],
			transcripts: {
				[liveTurnKey('h1', 't1')]: {
					loaded: true,
					entries: [QUESTION, { id: 'a1', timestamp: 90, source: 'ai', text: 'The docs say...' }],
				},
			} as never,
		});
		expect(
			back.aiTabs[0].logs
				.filter((entry) => entry.agentError?.source !== 'host-link')
				.map((entry) => entry.text)
		).toEqual([QUESTION.text, partial, 'The docs say...']);
	});

	// Parity R59: while the link is down, the kept message's bubble is drawn above the retry card,
	// as on SSH, also when the message reached this tab only as the turn's live tail (the host's
	// transcript was read before the turn began).
	it.each(['ssh', 'hosted'] as const)(
		'%s: draws the kept message above the retry card while the link is down (R59)',
		(mode) => {
			const card: LogEntry = {
				id: 'card',
				timestamp: 50,
				source: 'system',
				text: 'Connection lost',
				retryOutageId: 'o1',
			};
			const partial = 'Partial reply before the cut.';
			if (mode === 'ssh') {
				// SSH: the send drew the bubble, the exit flushed the streamed reply, the cut its card.
				const logs: LogEntry[] = [
					QUESTION,
					{ id: 'p', timestamp: 12, source: 'stdout', text: partial },
					card,
				];
				expect(logs.map((entry) => entry.source)).toEqual(['user', 'stdout', 'system']);
				return;
			}
			const local = createModeSession('hosted', {
				id: 'row',
				activeTabId: 't1',
				aiTabs: [createMockAITab({ id: 't1', state: 'busy', showThinking: 'on', logs: [card] })],
			});
			const liveTurns = {
				[liveTurnKey('h1', 't1')]: {
					startedAt: 10,
					busy: true,
					entries: [QUESTION, { id: 'live1', timestamp: 12, source: 'thinking', text: partial }],
					answerText: partial,
					answerAt: 12,
				},
			} as never;
			const during = projectHostedSession(local, {
				agent,
				liveTurns,
				linkLost,
				keptCuts: new Set(['t1']),
			});
			expect(during.aiTabs[0].logs.map((entry) => entry.source)).toEqual([
				'user',
				'stdout',
				'system',
			]);
			expect(during.aiTabs[0].logs[0]).toMatchObject({ id: 'u1', text: QUESTION.text });
			expect(during.aiTabs[0].logs[0].hostLive).toBeUndefined();
			expect(
				projectHostedSession(during, { agent, liveTurns, linkLost, keptCuts: new Set(['t1']) })
			).toBe(during);
			// The host is back with the message saved under the same id: drawn once, in its place.
			const back = projectHostedSession(during, {
				agent: peerWith('idle', 'connected').agents[0],
				transcripts: {
					[liveTurnKey('h1', 't1')]: { loaded: true, entries: [QUESTION] },
				} as never,
			});
			expect(back.aiTabs[0].logs.map((entry) => entry.id)).toEqual([
				'u1',
				'host-cut-reply-t1-10',
				'card',
			]);
		}
	);

	// CodeRabbit on #2177: a sticky tab keeps its thinking and tool cards at the cut, in the order
	// they streamed with the reply text, as at a local turn's end.
	it("keeps a sticky tab's cut rows in the order they streamed (R58)", () => {
		const local = createModeSession('hosted', {
			id: 'row',
			activeTabId: 't1',
			aiTabs: [
				createMockAITab({ id: 't1', state: 'busy', showThinking: 'sticky', logs: [QUESTION] }),
			],
		});
		const liveTurns = {
			[liveTurnKey('h1', 't1')]: {
				startedAt: 11,
				busy: true,
				entries: [
					{ id: 'k1', timestamp: 12, source: 'thinking', text: 'Looking' },
					{ id: 'o1', timestamp: 13, source: 'stdout', text: 'First' },
					{ id: 'tool-1', timestamp: 14, source: 'tool', text: 'Read' },
					{ id: 'o2', timestamp: 15, source: 'stdout', text: 'Second' },
				],
			},
		} as never;
		const during = projectHostedSession(local, { agent, liveTurns, linkLost });
		expect(
			during.aiTabs[0].logs
				.filter((entry) => entry.agentError?.source !== 'host-link')
				.map((entry) => entry.id)
		).toEqual(['u1', 'k1', 'o1', 'tool-1', 'o2']);
	});

	// CodeRabbit on #2177: a host clock a few seconds ahead of this one still draws the cut turn's
	// message and reply above the retry card the cut raised here.
	it('draws the cut rows above the retry card when the host clock runs ahead (R59)', () => {
		const card: LogEntry = {
			id: 'card',
			timestamp: 50,
			source: 'system',
			text: 'Connection lost',
			retryOutageId: 'o1',
		};
		const local = createModeSession('hosted', {
			id: 'row',
			activeTabId: 't1',
			aiTabs: [createMockAITab({ id: 't1', state: 'busy', showThinking: 'on', logs: [card] })],
		});
		const liveTurns = {
			[liveTurnKey('h1', 't1')]: {
				startedAt: 100,
				busy: true,
				entries: [
					{ ...QUESTION, timestamp: 100 },
					{ id: 'o1', timestamp: 101, source: 'stdout', text: 'Partial' },
				],
			},
		} as never;
		const during = projectHostedSession(local, {
			agent,
			liveTurns,
			linkLost,
			keptCuts: new Set(['t1']),
		});
		expect(during.aiTabs[0].logs.map((entry) => entry.id)).toEqual(['u1', 'o1', 'card']);
	});

	it.each([
		['5 s ahead, the bound itself', 5_050],
		['under the bound', 4_000],
	])(
		'keeps the cut message above the card once the host saves it, with the host clock %s (R59)',
		(_how, hostAt) => {
			const card: LogEntry = {
				id: 'card',
				timestamp: 50,
				source: 'system',
				text: 'Connection lost',
				retryOutageId: 'o1',
			};
			const local = createModeSession('hosted', {
				id: 'row',
				activeTabId: 't1',
				aiTabs: [createMockAITab({ id: 't1', state: 'busy', showThinking: 'on', logs: [card] })],
			});
			const message = { ...QUESTION, timestamp: hostAt };
			const liveTurns = {
				[liveTurnKey('h1', 't1')]: { startedAt: hostAt, busy: true, entries: [message] },
			} as never;
			const during = projectHostedSession(local, {
				agent,
				liveTurns,
				linkLost,
				keptCuts: new Set(['t1']),
			});
			expect(during.aiTabs[0].logs.map((entry) => entry.id)).toEqual(['u1', 'card']);
			// The host is back and its transcript holds the message, nothing after it.
			const back = projectHostedSession(during, {
				agent: peerWith('idle', 'connected').agents[0],
				transcripts: {
					[liveTurnKey('h1', 't1')]: { loaded: true, entries: [message] },
				} as never,
			});
			expect(back.aiTabs[0].logs.map((entry) => entry.id)).toEqual(['u1', 'card']);
		}
	);

	it('never draws reasoning as a reply row at the cut (R58)', () => {
		const local = createModeSession('hosted', {
			id: 'row',
			activeTabId: 't1',
			aiTabs: [createMockAITab({ id: 't1', state: 'busy', showThinking: 'on', logs: [QUESTION] })],
		});
		const liveTurns = {
			[liveTurnKey('h1', 't1')]: {
				startedAt: 11,
				busy: true,
				entries: [{ id: 'live1', timestamp: 12, source: 'thinking', text: 'Let me think' }],
			},
		} as never;
		const during = projectHostedSession(local, { agent, liveTurns, linkLost });
		expect(during.aiTabs[0].logs.map((entry) => entry.source)).toEqual(['user', 'error']);
	});

	it('keeps one note when the turn message lands after the cut was drawn (a late transcript read)', () => {
		const local = createModeSession('hosted', {
			id: 'row',
			activeTabId: 't1',
			aiTabs: [createMockAITab({ id: 't1', state: 'busy', logs: [] })],
		});
		const once = projectHostedSession(local, { agent, linkLost });
		expect(once.aiTabs[0].logs.map((entry) => entry.id)).toEqual(['host-link-t1-50']);

		// A read already in flight lands during the loss, with the turn's message before the note.
		const late = {
			...once,
			aiTabs: [{ ...once.aiTabs[0], logs: [QUESTION, ...once.aiTabs[0].logs] }],
		};
		const twice = projectHostedSession(late, { agent, linkLost });
		const notes = twice.aiTabs[0].logs.filter((entry) => entry.agentError?.source === 'host-link');
		expect(notes.map((entry) => entry.id)).toEqual(['host-link-t1-50']);
	});
});

/** What the agent-error listener does with a retryable error: hand it to Agent Resilience. */
/** The error listener's retry part, as `useAgentErrorListener` runs it (with the raised options). */
function listenerStandIn(processSessionId: string, error: AgentError, retry?: RaisedErrorRetry) {
	raised.push({ processSessionId, error });
	const parsed = parseSessionId(processSessionId);
	scheduleRetryForError(parsed.baseSessionId, parsed.tabId as string, error, retry);
}

describe('a turn cut by a lost link is kept under the retry card, drawn once (R13)', () => {
	const queue = () => record().executionQueue ?? [];
	const userBubbles = () => tab().logs.filter((entry) => entry.source === 'user');
	const linkNotes = () => tab().logs.filter((entry) => entry.agentError?.source === 'host-link');
	const sends = () => act$.mock.calls.filter(([, , action]) => action.kind === 'send');

	beforeEach(() => {
		resetStores(usePeerMirrorStore, useSessionStore);
		useSshOutageStore.setState({ outages: {} });
		useRetryStore.setState({ retries: {}, outages: {} });
		useSettingsStore.setState({ federationHostedAgents: true });
		__resetHostedLinkLossForTests();
		toastMock.mockReset();
		transcript.mockReset();
		act$.mockReset();
		maestro.federation = { transcript, act: act$ };
		raised.length = 0;
		registerAgentErrorSurfacer(listenerStandIn);
		registerDispatchDepsProvider(() => ({}) as never);
		usePeerMirrorStore.getState().hydrate([peerWith('busy', 'connected')]);
		seedHosted(true);
		syncHostedAgents();
	});

	afterEach(() => {
		delete maestro.federation;
		registerAgentErrorSurfacer(null);
		registerDispatchDepsProvider(null);
		useRetryStore.setState({ retries: {}, outages: {} });
	});

	/** The link drops mid-turn and the outage is confirmed. */
	function cut() {
		hostReports('busy', 'reconnecting');
		confirmOutage();
		syncHostedAgents();
	}

	/** The host is back and reports the tab `state`, with `entries` in its transcript. */
	async function hostBack(state: 'idle' | 'busy', entries: LogEntry[]) {
		transcript.mockResolvedValue(entries);
		useSshOutageStore.getState().applyReachability({ ...hostOutage, reachable: true, since: 60 });
		hostReports(state, 'connected');
		syncHostedAgents();
		await flush();
		syncHostedAgents();
		await flush();
	}

	it('shows the SSH outcome at the cut: the message under the retry card, once, with no link card', () => {
		const outcomes: Record<string, unknown> = {};
		// SSH: the turn was dispatched here; ssh dies with the link and main reports it.
		const ssh = createModeSession('ssh', {
			id: 'ssh-row',
			name: 'Docs',
			activeTabId: 't1',
			aiTabs: [createMockAITab({ id: 't1', logs: [QUESTION] })],
			executionQueue: [],
		});
		useSessionStore.setState({ sessions: [ssh, ...useSessionStore.getState().sessions] });
		noteDirectDispatch(ssh.id, {
			id: 'q-ssh',
			timestamp: 1,
			tabId: 't1',
			type: 'message',
			text: QUESTION.text,
		});
		listenerStandIn('ssh-row-ai-t1', { ...sshTurnError, sessionId: 'ssh-row-ai-t1' });
		cut();
		for (const id of ['ssh-row', 'row']) {
			const session = useSessionStore.getState().sessions.find((candidate) => candidate.id === id)!;
			const entry = getRetryEntry(id, 't1');
			const outage = entry ? useRetryStore.getState().outages[entry.outageId] : undefined;
			const tab1 = session.aiTabs[0];
			outcomes[id] = {
				state: tab1.state,
				retry: entry?.status,
				cause: outage?.cause,
				queued: (session.executionQueue ?? []).map((item) => item.text),
				bubbles: tab1.logs.filter((log) => log.source === 'user').map((log) => log.text),
				linkCards: tab1.logs.filter((log) => log.agentError?.source === 'host-link').length,
			};
		}
		expect(outcomes.row).toEqual(outcomes['ssh-row']);
		expect(outcomes.row).toEqual({
			state: 'idle',
			retry: 'scheduled',
			cause: 'connection',
			queued: [QUESTION.text],
			bubbles: [QUESTION.text],
			linkCards: 0,
		});
		// The kept message names the host's entry for it, so its resend draws no second bubble.
		expect(useSessionStore.getState().sessions[1].executionQueue?.[0]?.hostEntryId).toBe('u1');
		expect(useSshOutageStore.getState().outages.r1.surfaced).toBe(true);
	});

	it("keeps nothing for a turn whose own message has not reached this tab: never the previous turn's", () => {
		// The host started a turn after QUESTION (timestamp 10), and its message is not drawn here yet.
		hostReports('busy', 'reconnecting', 100);
		confirmOutage();
		syncHostedAgents();
		expect(queue()).toHaveLength(0);
		expect(getRetryEntry('row', 't1')).toBeUndefined();
		// The cut draws its note instead, as when no message can be kept.
		expect(linkNotes()).toHaveLength(1);
	});

	it('keeps the message drawn here a moment before the host stamped its turn', () => {
		updateSessionWith('row', (session) => ({
			...session,
			aiTabs: session.aiTabs.map((tab) => ({
				...tab,
				logs: tab.logs.map((entry) =>
					entry.id === QUESTION.id ? { ...entry, sentToHost: true } : entry
				),
			})),
		}));
		hostReports('busy', 'reconnecting', QUESTION.timestamp + 11);
		confirmOutage();
		syncHostedAgents();
		expect(queue().map((item) => item.text)).toEqual([QUESTION.text]);
	});

	// Parity R60: a reload while the host is down keeps the queue (the kept copy) and loses the cut
	// and the retry. The cut the reloaded window notes again keeps that same copy, never a second
	// one, and the card ends on "Connection restored" once it is sent.
	it('keeps one item after a reload while the host is down, and ends its card on Connection restored (R60)', async () => {
		updateSessionWith('row', (session) => ({
			...session,
			executionQueue: [
				{
					id: 'k1',
					timestamp: 1,
					tabId: 't1',
					type: 'message',
					text: QUESTION.text,
					hostEntryId: 'u1',
				},
			],
		}));
		cut();
		expect(queue().map((item) => item.id)).toEqual(['k1']);
		const entry = getRetryEntry('row', 't1')!;
		expect(entry.heldItemId).toBe('k1');
		act$.mockResolvedValue({ ok: true, result: { kind: 'send', receipt: { status: 'ran' } } });
		await hostBack('idle', [QUESTION]);
		await flush();
		expect(sends()).toHaveLength(1);
		expect(queue()).toHaveLength(0);
		expect(useRetryStore.getState().outages[entry.outageId]?.status).toBe('recovered');
	});

	it('leaves a copy the user stopped before the reload held, and keeps no other (R60)', () => {
		updateSessionWith('row', (session) => ({
			...session,
			executionQueue: [
				{
					id: 'k1',
					timestamp: 1,
					tabId: 't1',
					type: 'message',
					text: QUESTION.text,
					hostEntryId: 'u1',
					paused: true,
				},
			],
		}));
		cut();
		expect(queue().map((item) => [item.id, item.paused])).toEqual([['k1', true]]);
		expect(getRetryEntry('row', 't1')).toBeUndefined();
	});

	it('keeps the message the running turn answers (not older than the turn)', () => {
		hostReports('busy', 'reconnecting', QUESTION.timestamp);
		confirmOutage();
		syncHostedAgents();
		expect(queue().map((item) => item.hostEntryId)).toEqual(['u1']);
	});

	it('keeps the cut message once, however many passes the sync makes', () => {
		cut();
		syncHostedAgents();
		syncHostedAgents();
		expect(raised).toHaveLength(1);
		expect(queue()).toHaveLength(1);
		expect(linkNotes()).toHaveLength(0);
	});

	/** The retry cards in the tab, written as `useAgentErrorListener` does: once, at an outage's start. */
	const retryCards = () => tab().logs.filter((entry) => entry.retryOutageId);
	function drawRetryCards() {
		registerAgentErrorSurfacer((processSessionId, error, retry) => {
			listenerStandIn(processSessionId, error, retry);
			const entry = getRetryEntry('row', 't1');
			if (!entry || entry.attempt > 0) return;
			updateAiTab('row', 't1', (current) => ({
				...current,
				logs: [
					...current.logs,
					{
						id: `agent-error-t1-${entry.outageId}`,
						timestamp: error.timestamp,
						source: 'system',
						text: error.message,
						retryOutageId: entry.outageId,
					},
				],
			}));
		});
	}

	// Issue #2498: a laptop that sleeps mid-turn loses and regains the link on every dark wake, and
	// each cycle left a card behind for a message the host had all along.
	it('leaves no card behind when the host had the message, however often the link drops (#2498)', async () => {
		drawRetryCards();
		for (let wake = 0; wake < 3; wake += 1) {
			cut();
			expect(retryCards()).toHaveLength(1);
			await hostBack('busy', [QUESTION]);
			expect(tab().state).toBe('busy');
			expect(retryCards()).toHaveLength(0);
		}
		// The turn finished while the link was down: its answer is drawn, and no card.
		cut();
		await hostBack('idle', [QUESTION, { id: 'a1', timestamp: 20, source: 'ai', text: 'Done.' }]);
		expect(tab().logs.map((entry) => entry.id)).toEqual(['u1', 'a1']);
		expect(sends()).toHaveLength(0);
		expect(queue()).toHaveLength(0);
	});

	it('keeps the card of a message the host no longer has, which waits for the user (#2498)', async () => {
		drawRetryCards();
		cut();
		await hostBack('idle', [LATER_MESSAGE]);
		expect(retryCards()).toHaveLength(1);
		expect(queue().map((item) => item.paused)).toEqual([true]);
	});

	it('sends the kept message at once, naming its entry, when the host is back and the turn died', async () => {
		cut();
		act$.mockResolvedValue({ ok: true, result: { kind: 'send', receipt: { status: 'ran' } } });
		await hostBack('idle', [QUESTION]);
		expect(sends()).toHaveLength(1);
		expect(sends()[0][2]).toMatchObject({
			kind: 'send',
			tabId: 't1',
			text: QUESTION.text,
			entryId: 'u1',
		});
		expect(getRetryEntry('row', 't1')).toBeUndefined();
		expect(queue()).toHaveLength(0);
		expect(userBubbles()).toHaveLength(1);
	});

	// Parity R31, as the live pass caught it: a host that died mid-turn and was started again. The
	// mirror says connected while it still holds the host's report from before the cut (the tab
	// busy), and the tab's read lands before the restarted host's first snapshot.
	it('decides from the host report after the reconnect, never the one that drew the cut turn running (R31)', async () => {
		cut();
		act$.mockResolvedValue({ ok: true, result: { kind: 'send', receipt: { status: 'ran' } } });
		transcript.mockResolvedValue([QUESTION]);
		useSshOutageStore.getState().applyReachability({ ...hostOutage, reachable: true, since: 60 });
		usePeerMirrorStore.setState((current) => ({
			peers: { ...current.peers, box: { ...current.peers.box, connection: 'connected' } },
		}));
		syncHostedAgents();
		await flush();
		syncHostedAgents();
		await flush();
		// The read is in, the report is still the old one: nothing is settled, nothing sent.
		expect(sends()).toHaveLength(0);
		expect(getRetryEntry('row', 't1')).toBeDefined();
		expect(queue().map((item) => item.hostEntryId)).toEqual(['u1']);

		// The restarted host's snapshot: the tab is idle. Its turn died with the host: sent once.
		hostReports('idle', 'connected');
		syncHostedAgents();
		await flush();
		syncHostedAgents();
		await flush();
		syncHostedAgents();
		await flush();
		expect(sends()).toHaveLength(1);
		expect(sends()[0][2]).toMatchObject({ kind: 'send', text: QUESTION.text, entryId: 'u1' });
	});

	// Parity R39: a link that comes back without a new report (a resumed attach sends none) would
	// leave the cut waiting for ever, the card hanging: the host is asked for its report.
	it('asks the host for its report when none came within a few seconds of the reconnect (R39)', async () => {
		vi.useFakeTimers();
		try {
			cut();
			act$.mockResolvedValue({ ok: true, result: { kind: 'send', receipt: { status: 'ran' } } });
			transcript.mockResolvedValue([QUESTION]);
			const reconnect = vi.fn(async () => {
				// The host answers with its whole agent list: the tab is idle, the turn died.
				hostReports('idle', 'connected');
				return { ok: true };
			});
			maestro.federation = { transcript, act: act$, reconnect };
			useSshOutageStore.getState().applyReachability({ ...hostOutage, reachable: true, since: 60 });
			usePeerMirrorStore.setState((current) => ({
				peers: { ...current.peers, box: { ...current.peers.box, connection: 'connected' } },
			}));
			syncHostedAgents();
			await flush();
			expect(reconnect).not.toHaveBeenCalled();
			await act(async () => {
				vi.advanceTimersByTime(HOST_REPORT_REQUEST_MS);
			});
			expect(reconnect).toHaveBeenCalledTimes(1);
			expect(reconnect).toHaveBeenCalledWith('box');
			syncHostedAgents();
			await flush();
			syncHostedAgents();
			await flush();
			expect(sends()).toHaveLength(1);
			expect(sends()[0][2]).toMatchObject({ kind: 'send', text: QUESTION.text, entryId: 'u1' });
			// Asked once: no loop against the host.
			await act(async () => {
				vi.advanceTimersByTime(HOST_REPORT_REQUEST_MS * 2);
			});
			expect(reconnect).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it('never sends again a cut turn the host reports running after the reconnect (R31)', async () => {
		cut();
		transcript.mockResolvedValue([QUESTION]);
		useSshOutageStore.getState().applyReachability({ ...hostOutage, reachable: true, since: 60 });
		usePeerMirrorStore.setState((current) => ({
			peers: { ...current.peers, box: { ...current.peers.box, connection: 'connected' } },
		}));
		syncHostedAgents();
		await flush();
		// A fresh report (a desktop host that kept running): the turn runs there.
		hostReports('busy', 'connected');
		syncHostedAgents();
		await flush();
		syncHostedAgents();
		await flush();
		expect(sends()).toHaveLength(0);
		expect(getRetryEntry('row', 't1')).toBeUndefined();
		expect(queue()).toHaveLength(0);
	});

	it('keeps the station tab and never resends its accepted turn after a link cut', async () => {
		const before = record();
		useSessionStore.getState().updateSession(before.id, {
			liftedTo: { ...before.liftedTo!, stationRemoteId: 'r1' },
		});
		cut();
		expect(queue()).toHaveLength(0);
		const partial: LogEntry = { id: 'o1', timestamp: 15, source: 'stdout', text: 'Partial reply' };
		transcript.mockResolvedValue([QUESTION, partial]);
		useSshOutageStore.getState().applyReachability({ ...hostOutage, reachable: true, since: 60 });
		usePeerMirrorStore
			.getState()
			.hydrate([{ ...peerWith('idle', 'connected'), peerId: 'renamed', hostKind: 'desktop' }]);
		syncHostedAgents();
		await flush();
		syncHostedAgents();
		await flush();
		expect(record().id).toBe(before.id);
		expect(tab().id).toBe(before.activeTabId);
		expect(tab().logs).toEqual(expect.arrayContaining([expect.objectContaining(partial)]));
		expect(transcript).toHaveBeenCalledWith(
			{ remoteId: 'r1' },
			'h1',
			't1',
			expect.objectContaining({ tail: expect.any(Number) })
		);
		expect(sends()).toHaveLength(0);
		expect(queue()).toHaveLength(0);
	});

	it('never sends again a cut turn that ended on its own provider error on the host (R31)', async () => {
		cut();
		await hostBack('idle', [
			QUESTION,
			{ id: 'e1', timestamp: 20, source: 'error', text: 'The provider failed.' },
		]);
		expect(sends()).toHaveLength(0);
		// R40: an error no retry takes leaves the message held for the user, never dropped.
		expect(queue()).toEqual([
			expect.objectContaining({ text: QUESTION.text, paused: true, hostEntryId: undefined }),
		]);
	});

	// Parity R36: a desktop host writes streamed text into the tab as it arrives, so a crash after
	// some text leaves the message and that text, with no end stamp: a turn the host lost.
	it.each([
		['a desktop host that streamed some text before it died', 'desktop' as const, 1],
		['a headless host too old to stamp (its text is its answer)', 'headless' as const, 0],
	])('reads the end stamp, not the text, on %s (R36)', async (_how, hostKind, sent) => {
		cut();
		act$.mockResolvedValue({ ok: true, result: { kind: 'send', receipt: { status: 'ran' } } });
		transcript.mockResolvedValue([
			QUESTION,
			{ id: 'o1', timestamp: 15, source: 'stdout', text: 'The docs s' },
		]);
		useSshOutageStore.getState().applyReachability({ ...hostOutage, reachable: true, since: 60 });
		usePeerMirrorStore.setState((current) => ({
			peers: { ...current.peers, box: { ...peerWith('idle', 'connected'), hostKind } },
		}));
		syncHostedAgents();
		await flush();
		syncHostedAgents();
		await flush();
		expect(sends()).toHaveLength(sent);
		if (sent) expect(sends()[0][2]).toMatchObject({ kind: 'send', entryId: 'u1' });
	});

	it('never sends again a cut turn the desktop host stamped ended after its streamed text (R36)', async () => {
		cut();
		transcript.mockResolvedValue([
			QUESTION,
			{ id: 'o1', timestamp: 15, source: 'stdout', text: 'The docs say...', turnEnded: true },
		]);
		useSshOutageStore.getState().applyReachability({ ...hostOutage, reachable: true, since: 60 });
		usePeerMirrorStore.setState((current) => ({
			peers: { ...current.peers, box: { ...peerWith('idle', 'connected'), hostKind: 'desktop' } },
		}));
		syncHostedAgents();
		await flush();
		syncHostedAgents();
		await flush();
		expect(sends()).toHaveLength(0);
		expect(queue()).toHaveLength(0);
	});

	// Parity R37: a local turn that ends on a rate limit or an overload is retried by that error's
	// rule. A hosted turn that ended on one while this machine was disconnected is the same.
	const OVERLOADED: LogEntry = {
		id: 'e1',
		timestamp: 20,
		source: 'error',
		text: 'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
		turnEnded: true,
	};

	it("retries a cut turn that ended on its own retryable error by that error's rule, into its entry (R37)", async () => {
		cut();
		act$.mockResolvedValue({ ok: true, result: { kind: 'send', receipt: { status: 'ran' } } });
		await hostBack('idle', [QUESTION, OVERLOADED]);
		// Not "already had this message": the retry of the error holds it, counting down.
		expect(sends()).toHaveLength(0);
		expect(getRetryEntry('row', 't1')).toMatchObject({
			status: 'scheduled',
			lastMessage: OVERLOADED.text,
		});
		expect(queue().map((item) => item.hostEntryId)).toEqual(['u1']);
		expect(toastMock).not.toHaveBeenCalledWith(
			expect.objectContaining({ title: 'Not sent again' })
		);
		// The retry fires: sent once, into the same entry, never judged "already ran" again.
		retryNow('row', 't1');
		await flush();
		await flush();
		expect(sends()).toHaveLength(1);
		expect(sends()[0][2]).toMatchObject({ kind: 'send', text: QUESTION.text, entryId: 'u1' });
	});

	// Parity R44: the error's retry is raised through the error listener, as a local turn's error
	// is, so the listener writes the anchor its card is drawn from (countdown, Try now, Stop).
	it("raises a cut turn's provider error through the error listener, which draws its card (R44)", async () => {
		cut();
		raised.length = 0;
		await hostBack('idle', [QUESTION, OVERLOADED]);
		expect(raised).toEqual([
			{
				processSessionId: 'row-ai-t1',
				error: expect.objectContaining({ message: OVERLOADED.text }),
			},
		]);
		expect(getRetryEntry('row', 't1')).toMatchObject({ status: 'scheduled', attempt: 0 });
	});

	// Parity R41: one side owns a retry. A desktop host whose own Agent Resilience took the error
	// writes its retry card in the turn and sends the message itself: nothing is sent from here.
	const HOST_RETRY_CARD: LogEntry = {
		id: 'r1',
		timestamp: 20,
		source: 'system',
		text: 'API Error: 529 Overloaded',
		retryOutageId: 'host-outage',
		turnEnded: true,
	};

	it('leaves the retry to a desktop host whose own Agent Resilience holds the cut turn (R41)', async () => {
		cut();
		const outageId = getRetryEntry('row', 't1')!.outageId;
		await hostBack('idle', [QUESTION, HOST_RETRY_CARD]);
		retryNow('row', 't1');
		await flush();
		await flush();
		expect(sends()).toHaveLength(0);
		expect(getRetryEntry('row', 't1')).toBeUndefined();
		expect(queue()).toHaveLength(0);
		const outage = useRetryStore.getState().outages[outageId];
		expect(outage).toMatchObject({ settledByHost: true, hostRetry: 'host' });
		expect(hostSettledText(outage)).toBe(HOST_RETRIES_TEXT);
	});

	// Parity R45: the user stopped the host's own retry ON the host: its card says so, and the
	// message waits paused in the host's queue. This machine no longer says the host retries it,
	// and sends nothing (the host has the message).
	it('never says the host retries a message whose host retry was stopped there (R45)', async () => {
		cut();
		const outageId = getRetryEntry('row', 't1')!.outageId;
		await hostBack('idle', [QUESTION, { ...HOST_RETRY_CARD, retryStopped: true }]);
		retryNow('row', 't1');
		await flush();
		await flush();
		expect(sends()).toHaveLength(0);
		const outage = useRetryStore.getState().outages[outageId];
		expect(outage?.hostRetry).not.toBe('host');
		expect(hostSettledText(outage)).not.toBe(HOST_RETRIES_TEXT);
	});

	// Parity R56: the host's agent list says whether its own retry holds the tab's failed turn. A
	// desktop host that restarted lost its retry (it lives in memory) but kept the card in the
	// transcript and the failed message at the head of its queue: this machine no longer says the
	// host retries it, and sends nothing (the host's queue has the message), as after a Stop there
	// (R45). One whose retry still runs is left to it (R41).
	function hostBackReporting(retryPending: boolean) {
		transcript.mockResolvedValue([QUESTION, HOST_RETRY_CARD]);
		useSshOutageStore.getState().applyReachability({ ...hostOutage, reachable: true, since: 60 });
		const peer = peerWith('idle', 'connected');
		usePeerMirrorStore.setState((current) => ({
			peers: {
				...current.peers,
				box: {
					...peer,
					hostKind: 'desktop',
					agents: peer.agents.map((agent) => ({
						...agent,
						aiTabs: agent.aiTabs?.map((hostTab) => ({ ...hostTab, retryPending })),
					})),
				},
			},
		}));
	}

	it.each([
		['still runs', true, true],
		['was lost to a restart of the host', false, false],
	] as const)(
		'says the host retries the cut turn only while the host reports its retry %s (R56)',
		async (_how, retryPending, hostRetries) => {
			cut();
			const outageId = getRetryEntry('row', 't1')!.outageId;
			hostBackReporting(retryPending);
			syncHostedAgents();
			await flush();
			syncHostedAgents();
			await flush();
			retryNow('row', 't1');
			await flush();
			await flush();
			expect(sends()).toHaveLength(0);
			const outage = useRetryStore.getState().outages[outageId];
			expect(outage?.hostRetry === 'host').toBe(hostRetries);
			expect(hostSettledText(outage) === HOST_RETRIES_TEXT).toBe(hostRetries);
		}
	);

	// CodeRabbit on #2171: the host's turn wrote a provider error line, then its retry card, and the
	// user stopped that retry on the host. The error does not make the turn "errored" for this
	// machine's own retry: the host's queue holds the message, paused, so nothing is retried here.
	it('never retries here a cut turn whose host retry card was stopped after a provider error', async () => {
		cut();
		raised.length = 0;
		await hostBack('idle', [
			QUESTION,
			{ id: 'p1', timestamp: 15, source: 'error', text: 'API Error: 529 Overloaded' },
			{ ...HOST_RETRY_CARD, retryStopped: true },
		]);
		retryNow('row', 't1');
		await flush();
		await flush();
		expect(sends()).toHaveLength(0);
		expect(raised).toEqual([]);
		expect(getRetryEntry('row', 't1')).toBeUndefined();
	});

	it("starts a provider error's backoff at its first attempt after a long outage (R41)", async () => {
		cut();
		const linkRetry = getRetryEntry('row', 't1')!;
		// The link stayed down through several retries.
		useRetryStore.getState().setEntry(linkRetry.key, { ...linkRetry, attempt: 5 });
		// Main hears the tab's retry state on every write of the retry map (CodeRabbit on #2167):
		// the handover never reports it dropped, or a dispatch callback parked on it would fail.
		const notifyAiTabRetryState = vi.fn();
		const tabs = maestro.tabs;
		maestro.tabs = { ...(tabs as object), notifyAiTabRetryState };
		await hostBack('idle', [QUESTION, OVERLOADED]);
		maestro.tabs = tabs;
		expect(notifyAiTabRetryState).not.toHaveBeenCalledWith('row', 't1', false);
		const errorRetry = getRetryEntry('row', 't1')!;
		expect(errorRetry).toMatchObject({
			status: 'scheduled',
			attempt: 0,
			lastMessage: OVERLOADED.text,
		});
		expect(errorRetry.outageId).not.toBe(linkRetry.outageId);
		expect(errorRetry.heldItemId).toBe(linkRetry.heldItemId);
		// The link's card ends saying the error's own retry takes it from here.
		const linkOutage = useRetryStore.getState().outages[linkRetry.outageId];
		expect(linkOutage).toMatchObject({ status: 'recovered', hostRetry: 'here' });
		expect(hostSettledText(linkOutage)).toBe(HOST_TURN_ERRORED_TEXT);
		expect(queue().map((item) => item.hostEntryId)).toEqual(['u1']);
	});

	// CodeRabbit on #2167: the host runs a LATER message when it comes back. That is not the cut
	// turn running: the cut message's own end decides, here an error no retry takes (held, R40).
	it('decides a cut turn by its own end when the host is busy with a later message', async () => {
		cut();
		await hostBack('busy', [
			QUESTION,
			{
				id: 'e1',
				timestamp: 20,
				source: 'error',
				text: 'Invalid API key. Please run /login.',
				turnEnded: true,
			},
			{ id: 'u2', timestamp: 30, source: 'user', text: 'Something else' },
		]);
		expect(sends()).toHaveLength(0);
		expect(queue()).toEqual([
			expect.objectContaining({ text: QUESTION.text, paused: true, hostEntryId: undefined }),
		]);
	});

	// Parity R47: a message steered into the cut turn is part of that turn, not a later one. A
	// desktop host still running it holds the cut message, its streamed text (no end stamp yet) and
	// the steer: the turn still runs there, so the kept copy is never sent again.
	it('never resends a cut turn a desktop host still runs after a steer joined it (R47)', async () => {
		cut();
		act$.mockResolvedValue({ ok: true, result: { kind: 'send', receipt: { status: 'ran' } } });
		transcript.mockResolvedValue([
			QUESTION,
			{ id: 'o1', timestamp: 15, source: 'stdout', text: 'The docs s' },
			{ id: 's1', timestamp: 18, source: 'user', text: 'Also the README', steered: true },
		]);
		useSshOutageStore.getState().applyReachability({ ...hostOutage, reachable: true, since: 60 });
		usePeerMirrorStore.setState((current) => ({
			peers: { ...current.peers, box: { ...peerWith('busy', 'connected'), hostKind: 'desktop' } },
		}));
		syncHostedAgents();
		await flush();
		syncHostedAgents();
		await flush();
		retryNow('row', 't1');
		await flush();
		await flush();
		expect(sends()).toHaveLength(0);
		expect(queue()).toHaveLength(0);
	});

	// Bot review on #2171 (R49): a hosted agent's provider session lives on its host, and the
	// hidden compaction turn spawns here, where a hosted launch is refused. A cut turn that ended on
	// the context limit is never handed to a compaction that cannot land (which would drop the kept
	// message): it is held with its error, the same as any error no retry takes.
	it('holds a kept message whose turn hit the context limit, never dropped by a compaction (R49)', async () => {
		registerContextCompactionSpawner(vi.fn(async () => ({ success: true })));
		updateSessionWith('row', (s) => ({
			...s,
			aiTabs: s.aiTabs.map((t) => ({ ...t, agentSessionId: 'claude-session-1' })),
		}));
		cut();
		await hostBack('idle', [
			QUESTION,
			{
				id: 'e1',
				timestamp: 20,
				source: 'error',
				text: 'Prompt is too long',
				agentError: {
					type: 'token_exhaustion',
					message: 'Prompt is too long',
					recoverable: true,
					agentId: 'claude-code',
					timestamp: 20,
				},
				turnEnded: true,
			},
		]);
		registerContextCompactionSpawner(null);
		expect(sends()).toHaveLength(0);
		expect(getRetryEntry('row', 't1')?.compaction).toBeUndefined();
		expect(queue()).toEqual([
			expect.objectContaining({ text: QUESTION.text, paused: true, hostEntryId: undefined }),
		]);
	});

	// Parity R51: a steer the agent could not fold in ran as a turn of its own after the first one
	// ended (`steerState: 'queued'`). The link is cut during that follow-up: it is the cut turn, so
	// its message is the one kept and sent again once it died with the host, never the first one.
	it("keeps the queued steer's message when the link is cut during its follow-up (R51)", async () => {
		// As a host writes them: the steer joins while the first turn runs, before its end.
		const PARTIAL: LogEntry = { id: 'a0', timestamp: 11, source: 'stdout', text: 'The docs' };
		const STEER: LogEntry = {
			id: 'b1',
			timestamp: 12,
			source: 'user',
			text: 'Also the README',
			steered: true,
			steerState: 'queued',
		};
		const ANSWER: LogEntry = {
			id: 'a1',
			timestamp: 13,
			source: 'stdout',
			text: ' say...',
			turnEnded: true,
		};
		updateSessionWith('row', (s) => ({
			...s,
			aiTabs: s.aiTabs.map((t) => ({ ...t, logs: [QUESTION, PARTIAL, STEER, ANSWER] })),
		}));
		cut();
		expect(queue().map((item) => item.hostEntryId)).toEqual(['b1']);
		act$.mockResolvedValue({ ok: true, result: { kind: 'send', receipt: { status: 'ran' } } });
		transcript.mockResolvedValue([
			QUESTION,
			PARTIAL,
			STEER,
			ANSWER,
			{ id: 'o2', timestamp: 16, source: 'stdout', text: 'The READ' },
		]);
		useSshOutageStore.getState().applyReachability({ ...hostOutage, reachable: true, since: 60 });
		usePeerMirrorStore.setState((current) => ({
			peers: { ...current.peers, box: { ...peerWith('idle', 'connected'), hostKind: 'desktop' } },
		}));
		syncHostedAgents();
		await flush();
		syncHostedAgents();
		await flush();
		expect(sends().map(([, , action]) => action.entryId)).toEqual(['b1']);
		expect(sends()[0][2]).toMatchObject({ text: STEER.text });
	});

	// Parity R53: the steer rule never fires early. A queued steer is written, and its verdict
	// stamped, while the turn it was sent into still runs; its own turn starts only after that turn's
	// end. Both host kinds: a headless host writes the first turn's answer only at its end.
	const R53_STEER: LogEntry = {
		id: 'b1',
		timestamp: 12,
		source: 'user',
		text: 'Also the README',
		steered: true,
		steerState: 'queued',
	};
	const R53_PARTIAL: LogEntry = { id: 'a0', timestamp: 11, source: 'stdout', text: 'The docs' };
	const R53_ANSWER: LogEntry = {
		id: 'a1',
		timestamp: 13,
		source: 'stdout',
		text: 'The docs say...',
		turnEnded: true,
	};
	async function r53HostBack(hostKind: 'desktop' | 'headless', entries: LogEntry[]) {
		act$.mockResolvedValue({ ok: true, result: { kind: 'send', receipt: { status: 'ran' } } });
		transcript.mockResolvedValue(entries);
		useSshOutageStore.getState().applyReachability({ ...hostOutage, reachable: true, since: 60 });
		usePeerMirrorStore.setState((current) => ({
			peers: { ...current.peers, box: { ...peerWith('idle', 'connected'), hostKind } },
		}));
		syncHostedAgents();
		await flush();
		syncHostedAgents();
		await flush();
	}

	// (b) Cut during the first turn, with the steer stamped queued but its turn not begun: the first
	// message is the cut one, kept and sent again once; the steer stays in the transcript behind it,
	// never sent in its place.
	it.each([
		['desktop', [QUESTION, R53_PARTIAL, R53_STEER]],
		['headless', [QUESTION, R53_STEER]],
	] as const)(
		'keeps the first message when the link is cut before a queued steer began, on a %s host (R53)',
		async (hostKind, entries) => {
			updateSessionWith('row', (s) => ({
				...s,
				aiTabs: s.aiTabs.map((t) => ({ ...t, logs: [...entries] })),
			}));
			cut();
			expect(queue().map((item) => item.hostEntryId)).toEqual(['u1']);
			await r53HostBack(hostKind, [...entries]);
			expect(sends().map(([, , action]) => action.entryId)).toEqual(['u1']);
			expect(sends()[0][2]).toMatchObject({ text: QUESTION.text });
			expect(tab().logs.find((entry) => entry.id === 'b1')).toMatchObject({
				steered: true,
				steerState: 'queued',
			});
		}
	);

	// (c) on a headless host: the first turn ended (its answer and stamp after the steer), and the
	// link is cut during the steer's follow-up: the steer is kept and sent, the first never again.
	it("keeps the queued steer's message when the link is cut during its follow-up on a headless host (R53)", async () => {
		const entries = [QUESTION, R53_STEER, R53_ANSWER];
		updateSessionWith('row', (s) => ({
			...s,
			aiTabs: s.aiTabs.map((t) => ({ ...t, logs: [...entries] })),
		}));
		cut();
		expect(queue().map((item) => item.hostEntryId)).toEqual(['b1']);
		await r53HostBack('headless', [...entries]);
		expect(sends().map(([, , action]) => action.entryId)).toEqual(['b1']);
	});

	// CodeRabbit on #2171: a headless host starts the steer's follow-up as a turn of its own, so the
	// turn's start is later than the steer's entry (written during the turn before). The cut still
	// keeps the steer; a steer whose own turn ended is a previous turn's, and keeps nothing.
	it.each([
		['its follow-up runs', [QUESTION, R53_STEER, R53_ANSWER], ['b1']],
		[
			'its follow-up ended and a later turn runs',
			[
				QUESTION,
				R53_STEER,
				R53_ANSWER,
				{ id: 'a2', timestamp: 16, source: 'stdout', text: 'The README...', turnEnded: true },
			],
			[],
		],
	] as const)(
		'keeps a queued steer whose turn started after its entry only while %s',
		(_how, entries, kept) => {
			updateSessionWith('row', (s) => ({
				...s,
				aiTabs: s.aiTabs.map((t) => ({ ...t, logs: [...entries] })),
			}));
			hostReports('busy', 'reconnecting', 20);
			confirmOutage();
			syncHostedAgents();
			expect(queue().map((item) => item.hostEntryId)).toEqual(kept);
		}
	);

	// (a) The first turn finished with the steer inside it, and the steer's follow-up finished too,
	// while the link was down: both read ended, and nothing is sent again.
	it.each(['desktop', 'headless'] as const)(
		'sends nothing for a turn and its queued steer that both finished while cut, on a %s host (R53)',
		async (hostKind) => {
			updateSessionWith('row', (s) => ({
				...s,
				aiTabs: s.aiTabs.map((t) => ({ ...t, logs: [QUESTION, R53_STEER] })),
			}));
			cut();
			await r53HostBack(hostKind, [
				QUESTION,
				R53_STEER,
				R53_ANSWER,
				{ id: 'a2', timestamp: 16, source: 'stdout', text: 'The README...', turnEnded: true },
			]);
			expect(sends()).toHaveLength(0);
		}
	);

	// CodeRabbit on #2167: the retry of an errored turn was stopped. A later send of the same entry
	// asks the host's transcript again, never going straight out on the stale record.
	it('asks the host again for an errored entry once its retry was stopped (R37)', async () => {
		cut();
		await hostBack('idle', [QUESTION, OVERLOADED]);
		const heldId = getRetryEntry('row', 't1')!.heldItemId!;
		stopRetriesForAgent('row', 't1');
		expect(getRetryEntry('row', 't1')).toBeUndefined();
		const fate = cutTurnFate(
			'row',
			{
				id: heldId,
				timestamp: 1,
				tabId: 't1',
				type: 'message',
				hostEntryId: 'u1',
				text: QUESTION.text,
			},
			{ peerId: 'box', agentId: 'h1' },
			true
		);
		expect(fate).not.toBeNull();
		await act(async () => {
			await fate;
		});
	});

	// Parity R43: Stop, then Force Send. A local agent's Force Send sends at once; so does a hosted
	// one whose turn ended on its own error: no new countdown of that error's retry.
	it('sends at once on Force Send after Stop, never a new countdown (R43)', async () => {
		cut();
		act$.mockResolvedValue({ ok: true, result: { kind: 'send', receipt: { status: 'ran' } } });
		await hostBack('idle', [QUESTION, OVERLOADED]);
		expect(getRetryEntry('row', 't1')?.status).toBe('scheduled');
		stopRetriesForAgent('row', 't1');
		const parked = queue().find((item) => item.hostEntryId === 'u1')!;
		expect(parked.paused).toBe(true);

		await act(async () => {
			await sendTakenItemToHost('row', parked);
		});
		await flush();
		expect(getRetryEntry('row', 't1')).toBeUndefined();
		expect(sends()).toHaveLength(1);
		expect(sends()[0][2]).toMatchObject({ kind: 'send', text: QUESTION.text, entryId: 'u1' });
	});

	// CodeRabbit on #2167: a retry ran into the same entry and failed again, differently. The LAST
	// attempt's error decides by its own rule: here a login error, which no retry takes.
	it("retries by the last attempt's error, not the first one's (R37)", async () => {
		cut();
		const authError: LogEntry = {
			id: 'e2',
			timestamp: 30,
			source: 'error',
			text: 'Invalid API key. Please run /login.',
			agentError: {
				type: 'auth_expired',
				message: 'Invalid API key. Please run /login.',
				recoverable: true,
				agentId: 'claude-code',
				timestamp: 30,
			},
			turnEnded: true,
		};
		const outageId = getRetryEntry('row', 't1')!.outageId;
		await hostBack('idle', [QUESTION, OVERLOADED, authError]);
		expect(sends()).toHaveLength(0);
		expect(getRetryEntry('row', 't1')).toBeUndefined();
		// R40: never dropped as answered. The kept copy is held with the error, and the card says why.
		expect(queue()).toEqual([
			expect.objectContaining({ text: QUESTION.text, paused: true, hostEntryId: undefined }),
		]);
		const outage = useRetryStore.getState().outages[outageId];
		expect(outage).toMatchObject({ settledByHost: true, hostError: authError.text });
		expect(notOnHostText(heldOnHostOf(outage)!)).toContain(authError.text);
		expect(notOnHostText(heldOnHostOf(outage)!)).toContain('held in the queue');
	});

	// CodeRabbit on #2167: the tab's retry holds another message when the cut message's turn ends on
	// its own error. That error must not reschedule the other message; the cut copy waits behind
	// it, unsent, and is decided from the host again when its own turn comes.
	it("never reschedules another message's retry with a cut message's error (R37)", async () => {
		const other = { id: 'other', timestamp: 2, tabId: 't1', type: 'message' as const, text: 'x' };
		noteDirectDispatch('row', other);
		expect(
			scheduleRetryForError('row', 't1', {
				type: 'network_error',
				message: 'Connection reset',
				recoverable: true,
				agentId: 'claude-code',
				timestamp: 1,
			})
		).toBe(true);
		const before = getRetryEntry('row', 't1')!;
		expect(before.heldItemId).toBe('other');
		cut();
		expect(queue().map((item) => item.hostEntryId)).toContain('u1');
		await hostBack('idle', [QUESTION, OVERLOADED]);
		expect(sends()).toHaveLength(0);
		expect(getRetryEntry('row', 't1')).toMatchObject({
			heldItemId: 'other',
			lastMessage: 'Connection reset',
			attempt: before.attempt,
		});
		expect(queue().map((item) => item.hostEntryId)).toContain('u1');
	});

	it('sends the kept message when only a LATER message of the tab was answered: its own turn died (R23)', async () => {
		cut();
		// Died with the host: what streamed before the cut stays, as an SSH turn's does (R58).
		updateAiTab('row', 't1', (current) => ({
			...current,
			logs: [...current.logs, { ...PARTIAL_REPLY }],
		}));
		act$.mockResolvedValue({ ok: true, result: { kind: 'send', receipt: { status: 'ran' } } });
		// The answer a2 is u2's: u1's turn died with the host, so u1 never ran.
		await hostBack('idle', [QUESTION, LATER_MESSAGE, LATER_ANSWER]);
		expect(sends()).toHaveLength(1);
		expect(sends()[0][2]).toMatchObject({ kind: 'send', text: QUESTION.text, entryId: 'u1' });
		expect(tab().logs.filter((entry) => entry.cutReply)).toEqual([PARTIAL_REPLY]);
	});

	it('holds the kept message, unsent, and says the message is gone when the host tab was cleared (R23)', async () => {
		cut();
		const outageId = getRetryEntry('row', 't1')!.outageId;
		await hostBack('idle', []);
		expect(sends()).toHaveLength(0);
		expect(getRetryEntry('row', 't1')).toBeUndefined();
		// Kept for the user to send again, as a new message: it no longer names the host's entry.
		expect(queue()).toEqual([
			expect.objectContaining({ text: QUESTION.text, paused: true, hostEntryId: undefined }),
		]);
		expect(useRetryStore.getState().outages[outageId]).toMatchObject({
			settledByHost: true,
			notOnHost: 'message',
		});
		expect(notOnHostText('message')).toContain('no longer on the host');
	});

	it.each([
		[
			'finished while the link was down',
			'idle' as const,
			[QUESTION, { id: 'a1', timestamp: 20, source: 'ai' as const, text: 'The docs say...' }],
		],
		['is still running on the host', 'busy' as const, [QUESTION]],
	])('never sends the kept message again when the turn %s', async (_how, state, entries) => {
		cut();
		// This machine's copy of what streamed before the cut (R58): the host's own answer draws it.
		updateAiTab('row', 't1', (current) => ({
			...current,
			logs: [...current.logs, { ...PARTIAL_REPLY }],
		}));
		const outageId = getRetryEntry('row', 't1')!.outageId;
		await hostBack(state, entries);
		expect(tab().logs.some((entry) => entry.cutReply)).toBe(false);
		expect(sends()).toHaveLength(0);
		expect(getRetryEntry('row', 't1')).toBeUndefined();
		expect(queue()).toHaveLength(0);
		expect(useRetryStore.getState().outages[outageId]).toMatchObject({
			status: 'recovered',
			settledByHost: true,
		});
		expect(tab().agentError).toBeUndefined();
	});

	it('a resend that fires before the host has answered waits for it, and is not sent when the host had it', async () => {
		cut();
		// The host is back, but its transcript read has not landed yet.
		let land: (entries: LogEntry[]) => void = () => undefined;
		transcript.mockReturnValue(new Promise<LogEntry[]>((resolve) => (land = resolve)));
		useSshOutageStore.getState().applyReachability({ ...hostOutage, reachable: true, since: 60 });
		hostReports('idle', 'connected');
		syncHostedAgents();
		retryNow('row', 't1');
		await flush();
		expect(sends()).toHaveLength(0);

		land([QUESTION, { id: 'a1', timestamp: 20, source: 'ai', text: 'The docs say...' }]);
		await flush();
		syncHostedAgents();
		await flush();
		expect(sends()).toHaveLength(0);
		expect(getRetryEntry('row', 't1')).toBeUndefined();
		expect(queue()).toHaveLength(0);
	});

	/** The host is back and its transcript read is still out; `land` answers it. */
	function hostBackReadPending() {
		let land: (entries: LogEntry[]) => void = () => undefined;
		transcript.mockReturnValue(new Promise<LogEntry[]>((resolve) => (land = resolve)));
		useSshOutageStore.getState().applyReachability({ ...hostOutage, reachable: true, since: 60 });
		hostReports('idle', 'connected');
		syncHostedAgents();
		return (entries: LogEntry[]) => land(entries);
	}

	it('sends nothing when Stop lands while a resend waits for the host, and parks the message held', async () => {
		cut();
		const land = hostBackReadPending();
		retryNow('row', 't1');
		await flush();
		stopRetriesForAgent('row', 't1');

		// The host says the turn died: the message would go, but the user stopped it.
		land([QUESTION]);
		await flush();
		syncHostedAgents();
		await flush();
		expect(sends()).toHaveLength(0);
		expect(queue().map((item) => [item.text, item.paused === true])).toEqual([
			[QUESTION.text, true],
		]);
		expect(getRetryEntry('row', 't1')).toBeUndefined();
	});

	it('leaves the retry of a message sent after a Stop alone when the host answers the stopped resend', async () => {
		cut();
		const land = hostBackReadPending();
		retryNow('row', 't1');
		await flush();
		stopRetriesForAgent('row', 't1');
		// A new message on the tab is kept under a retry of its own.
		keepTurnForHost(
			'row',
			{ id: 'b1', timestamp: 1, tabId: 't1', type: 'message', text: 'later' },
			'down'
		);
		const later = getRetryEntry('row', 't1')!;

		land([QUESTION, { id: 'a1', timestamp: 20, source: 'ai', text: 'The docs say...' }]);
		await flush();
		syncHostedAgents();
		await flush();
		expect(getRetryEntry('row', 't1')).toMatchObject({
			outageId: later.outageId,
			heldItemId: 'b1',
		});
		expect(queue().map((item) => item.id)).toContain('b1');
		expect(sends()).toHaveLength(0);
	});

	it('sends a message edited while it was kept as its own message, even when the host had the original', async () => {
		cut();
		const edited = 'Summarize the docs, briefly';
		useSessionStore.setState((state) => ({
			sessions: state.sessions.map((session) => ({
				...session,
				executionQueue: (session.executionQueue ?? []).map((item) => ({ ...item, text: edited })),
			})),
		}));
		act$.mockResolvedValue({ ok: true, result: { kind: 'send', receipt: { status: 'ran' } } });
		await hostBack('idle', [
			QUESTION,
			{ id: 'a1', timestamp: 20, source: 'ai', text: 'The docs say...' },
		]);
		expect(sends()).toHaveLength(1);
		expect(sends()[0][2]).toMatchObject({ kind: 'send', text: edited });
		// Its own entry (drawn at the send), never the original's, which the host already answered.
		expect((sends()[0][2] as { entryId?: string }).entryId).not.toBe(QUESTION.id);
		expect(
			useSessionStore
				.getState()
				.sessions[0].aiTabs[0].logs.filter((entry) => entry.id === QUESTION.id)
		).toHaveLength(1);
		expect(queue()).toHaveLength(0);
	});

	it('drops the kept copy that waits behind another retry when the host had it, and leaves that retry alone', async () => {
		// An earlier message of this tab already waits for its retry.
		keepTurnForHost(
			'row',
			{ id: 'b1', timestamp: 1, tabId: 't1', type: 'message', text: 'earlier' },
			'down'
		);
		const other = getRetryEntry('row', 't1')!;
		cut();
		expect(queue().map((item) => item.text)).toEqual(['earlier', QUESTION.text]);

		await hostBack('busy', [QUESTION]);
		expect(queue().map((item) => item.text)).toEqual(['earlier']);
		expect(getRetryEntry('row', 't1')).toMatchObject({
			outageId: other.outageId,
			heldItemId: 'b1',
		});
		expect(sends()).toHaveLength(0);
	});

	it('a resend after a failed read starts one read of its own, and sends once it says the turn died (R20)', async () => {
		cut();
		transcript.mockRejectedValueOnce(new Error('read failed'));
		await hostBack('idle', [QUESTION]);
		// The read after the reconnect failed: nothing is sent, the message stays kept.
		expect(sends()).toHaveLength(0);
		const reads = transcript.mock.calls.length;

		act$.mockResolvedValue({ ok: true, result: { kind: 'send', receipt: { status: 'started' } } });
		transcript.mockResolvedValue([QUESTION]);
		retryNow('row', 't1');
		await flush();
		syncHostedAgents();
		await flush();
		expect(transcript.mock.calls.length).toBe(reads + 1);
		expect(sends()).toHaveLength(1);
		expect(sends()[0][2]).toMatchObject({ kind: 'send', entryId: 'u1' });
	});

	it('a resend after a failed read reads once per try, never in a loop, while the host keeps failing (R20)', async () => {
		cut();
		transcript.mockRejectedValueOnce(new Error('read failed'));
		await hostBack('idle', [QUESTION]);
		transcript.mockRejectedValue(new Error('read failed'));
		const reads = transcript.mock.calls.length;
		retryNow('row', 't1');
		await flush();
		await flush();
		syncHostedAgents();
		await flush();
		expect(transcript.mock.calls.length).toBe(reads + 1);
		expect(sends()).toHaveLength(0);
		expect(queue()).toHaveLength(1);
		expect(getRetryEntry('row', 't1')?.status).toBe('scheduled');
	});

	it.each([
		[
			'never sends it when the host had answered it',
			[QUESTION, { id: 'a1', timestamp: 20, source: 'ai' as const, text: 'The docs say...' }],
			0,
		],
		['sends it, naming its entry, when the turn died with the host', [QUESTION], 1],
	])(
		'Force Send on the copy a Stop parked reads the host first: %s (R21)',
		async (_what, entries, sent) => {
			cut();
			// Stop on the cut turn, then on its retry card: the kept copy is parked held.
			await interruptTurn('row', { tabId: 't1' });
			stopRetriesForAgent('row', 't1');
			const parked = queue()[0];
			expect(parked).toMatchObject({ paused: true, hostEntryId: 'u1' });

			act$.mockResolvedValue({
				ok: true,
				result: { kind: 'send', receipt: { status: 'started' } },
			});
			await hostBack('idle', entries);
			expect(sends()).toHaveLength(0);

			// Force Send: the drain takes the copy out of the queue and hands it to the host.
			useSessionStore.setState((state) => ({
				sessions: state.sessions.map((session) => ({ ...session, executionQueue: [] })),
			}));
			await sendTakenItemToHost('row', parked);
			await flush();
			expect(sends()).toHaveLength(sent);
			if (sent) expect(sends()[0][2]).toMatchObject({ kind: 'send', entryId: 'u1' });
			else {
				expect(toastMock).toHaveBeenCalledWith(
					expect.objectContaining({ title: 'Not sent again' })
				);
			}
		}
	);

	it.each([
		[
			'the agent is deleted',
			() => useSessionStore.setState({ sessions: [], activeSessionId: '' }),
			// Nothing is left to keep: no timer at all, the 10 s wait for the fate included.
			() => expect(vi.getTimerCount()).toBe(0),
		],
		[
			'its peer is removed',
			() =>
				usePeerMirrorStore.setState((state) => ({ peers: {}, order: [], enabled: state.enabled })),
			// The resend stops waiting at once and its message stays kept under the card.
			() => expect(getRetryEntry('row', 't1')).toMatchObject({ status: 'scheduled' }),
		],
	])(
		'forgets its cut turns and ends a waiting resend when %s (R22)',
		async (_when, remove, check) => {
			vi.useFakeTimers();
			try {
				cut();
				// The host is back but its read is still out, so a resend waits on the cut's fate.
				hostBackReadPending();
				retryNow('row', 't1');
				await vi.advanceTimersByTimeAsync(0);
				expect(cutHostedTurnTabs('row')).toEqual(['t1']);
				expect(getRetryEntry('row', 't1')?.status).toBe('in-flight');

				remove();
				syncHostedAgents();
				await vi.advanceTimersByTimeAsync(0);
				expect(cutHostedTurnTabs('row')).toEqual([]);
				expect(hostedCutsKept('row')).toBeUndefined();
				expect(sends()).toHaveLength(0);
				check();
			} finally {
				vi.useRealTimers();
			}
		}
	);

	it('a resend while the host is still down stays kept under the same card', async () => {
		cut();
		const outageId = getRetryEntry('row', 't1')!.outageId;
		retryNow('row', 't1');
		await flush();
		expect(sends()).toHaveLength(0);
		expect(getRetryEntry('row', 't1')).toMatchObject({ outageId, status: 'scheduled', attempt: 1 });
		expect(queue()).toHaveLength(1);
	});
});

describe('a kept cut message after the app restarted asks the host how its turn ended (R19)', () => {
	const ANSWER: LogEntry = { id: 'a1', timestamp: 20, source: 'ai', text: 'The docs say...' };
	const queue = () => record().executionQueue ?? [];
	const sends = () => act$.mock.calls.filter(([, , action]) => action.kind === 'send');

	beforeEach(() => {
		resetStores(usePeerMirrorStore, useSessionStore);
		useSshOutageStore.setState({ outages: {} });
		useRetryStore.setState({ retries: {}, outages: {} });
		useSettingsStore.setState({ federationHostedAgents: true });
		// A relaunch: nothing about the cut survives in memory, only the saved queue does.
		__resetHostedLinkLossForTests();
		// The retry's prompt is held in memory only: a relaunch has none.
		resetDispatchSnapshotsForTests();
		toastMock.mockReset();
		transcript.mockReset();
		act$.mockReset();
		act$.mockResolvedValue({ ok: true, result: { kind: 'send', receipt: { status: 'started' } } });
		maestro.federation = { transcript, act: act$ };
		registerDispatchDepsProvider(() => ({}) as never);
		// The error listener, as the relaunched app has it: an errored turn's retry is raised there.
		raised.length = 0;
		registerAgentErrorSurfacer(listenerStandIn);
	});

	afterEach(() => {
		delete maestro.federation;
		registerDispatchDepsProvider(null);
		registerAgentErrorSurfacer(null);
	});

	/** The relaunched state: the host connected with its tab `state`, the kept copy in the queue. */
	function relaunch(state: 'idle' | 'busy', entries: LogEntry[], text = QUESTION.text) {
		usePeerMirrorStore.getState().hydrate([peerWith(state, 'connected')]);
		const session = createModeSession('hosted', {
			id: 'row',
			name: 'Docs',
			activeTabId: 't1',
			aiTabs: [createMockAITab({ id: 't1', logs: entries })],
			executionQueue: [
				{ id: 'k1', timestamp: 1, tabId: 't1', type: 'message', text, hostEntryId: 'u1' },
			],
		});
		useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
		transcript.mockResolvedValue(entries);
	}

	it.each([
		['finished while this app was closed', 'idle' as const, [QUESTION, ANSWER]],
		['is still running on the host', 'busy' as const, [QUESTION]],
	])('never sends the kept message again when its turn %s', async (_how, state, entries) => {
		relaunch(state, entries);
		expect(handQueuedItemToHost('row', 'k1')).toBe(true);
		await flush();
		await flush();
		expect(transcript).toHaveBeenCalledWith('box', 'h1', 't1', expect.anything());
		expect(sends()).toHaveLength(0);
		expect(queue()).toHaveLength(0);
		expect(toastMock).toHaveBeenCalledWith(
			expect.objectContaining({
				message: 'The host already had this message, so it was not sent again.',
			})
		);
	});

	// Parity R47: a steer joined the turn; the desktop host still runs it (no end stamp yet).
	it('never sends the kept message again while a desktop host runs its turn with a steer in it (R47)', async () => {
		relaunch('busy', [
			QUESTION,
			{ id: 'o1', timestamp: 15, source: 'stdout', text: 'The docs s' },
			{ id: 's1', timestamp: 18, source: 'user', text: 'Also the README', steered: true },
		]);
		usePeerMirrorStore.setState((current) => ({
			peers: { ...current.peers, box: { ...current.peers.box, hostKind: 'desktop' } },
		}));
		handQueuedItemToHost('row', 'k1');
		await flush();
		await flush();
		expect(sends()).toHaveLength(0);
		expect(queue()).toHaveLength(0);
	});

	it('sends the kept message, naming its entry, when the turn died with the host', async () => {
		relaunch('idle', [QUESTION]);
		handQueuedItemToHost('row', 'k1');
		await flush();
		await flush();
		expect(sends()).toHaveLength(1);
		expect(sends()[0][2]).toMatchObject({ kind: 'send', text: QUESTION.text, entryId: 'u1' });
	});

	it('keeps the message, unsent, when the host tab cannot be read', async () => {
		relaunch('idle', [QUESTION]);
		transcript.mockRejectedValue(new Error('read failed'));
		handQueuedItemToHost('row', 'k1');
		await flush();
		await flush();
		expect(sends()).toHaveLength(0);
		expect(queue().map((item) => item.hostEntryId)).toEqual(['u1']);
	});

	it('sends the kept message when only a LATER message of the tab was answered (R23)', async () => {
		// Stopped while cut, parked, then u2 went straight to the host and was answered a2.
		relaunch('idle', [QUESTION, LATER_MESSAGE, LATER_ANSWER]);
		handQueuedItemToHost('row', 'k1');
		await flush();
		await flush();
		expect(sends()).toHaveLength(1);
		expect(sends()[0][2]).toMatchObject({ kind: 'send', text: QUESTION.text, entryId: 'u1' });
	});

	it.each([
		['its tab was closed on the host', 'tab' as const],
		['the host tab was cleared', 'message' as const],
	])('holds the kept message, unsent, saying so, when %s (R23)', async (_how, notOnHost) => {
		relaunch('idle', notOnHost === 'tab' ? [QUESTION] : []);
		if (notOnHost === 'tab') {
			const peer = peerWith('idle', 'connected');
			usePeerMirrorStore
				.getState()
				.hydrate([{ ...peer, agents: peer.agents.map((agent) => ({ ...agent, aiTabs: [] })) }]);
		}
		handQueuedItemToHost('row', 'k1');
		await flush();
		await flush();
		expect(sends()).toHaveLength(0);
		expect(queue()).toEqual([
			expect.objectContaining({
				id: 'k1',
				text: QUESTION.text,
				paused: true,
				hostEntryId: undefined,
			}),
		]);
		expect(toastMock).toHaveBeenCalledWith(
			expect.objectContaining({ title: 'Not sent', message: notOnHostText(notOnHost) })
		);
		expect(toastMock).not.toHaveBeenCalledWith(
			expect.objectContaining({
				message: 'The host already had this message, so it was not sent again.',
			})
		);
	});

	// Parity R35: the host crashed mid-turn and the user reloaded the window. The mirror in main
	// still holds the report from before the crash and says connected before the restarted host's
	// snapshot lands.
	it('decides from the restarted host after a reload, never its busy report from before the crash (R35)', async () => {
		relaunch('busy', [QUESTION]);
		usePeerMirrorStore.getState().hydrate([reconnectedBeforeReport(peerWith('busy', 'connected'))]);
		handQueuedItemToHost('row', 'k1');
		await flush();
		await flush();
		expect(sends()).toHaveLength(0);
		expect(toastMock).not.toHaveBeenCalledWith(
			expect.objectContaining({
				message: 'The host already had this message, so it was not sent again.',
			})
		);
		// The restarted host's snapshot: the tab is idle, and its turn died with the host.
		usePeerMirrorStore.getState().applyPush({
			peerId: 'box',
			event: { type: 'peer.agents', agents: peerWith('idle', 'connected').agents, groups: [] },
		});
		await flush();
		await flush();
		expect(sends()).toHaveLength(1);
		expect(sends()[0][2]).toMatchObject({ kind: 'send', text: QUESTION.text, entryId: 'u1' });
	});

	it('never says the tab is gone from an agent list not in yet after a reload (R35)', async () => {
		relaunch('idle', [QUESTION]);
		const before = peerWith('idle', 'connected');
		usePeerMirrorStore.getState().hydrate([reconnectedBeforeReport({ ...before, agents: [] })]);
		handQueuedItemToHost('row', 'k1');
		await flush();
		await flush();
		expect(sends()).toHaveLength(0);
		expect(toastMock).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'Not sent' }));
		usePeerMirrorStore.getState().applyPush({
			peerId: 'box',
			event: { type: 'peer.agents', agents: before.agents, groups: [] },
		});
		await flush();
		await flush();
		expect(sends()).toHaveLength(1);
		expect(sends()[0][2]).toMatchObject({ kind: 'send', text: QUESTION.text, entryId: 'u1' });
		expect(toastMock).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'Not sent' }));
	});

	it('retries a kept message whose turn ended on its own retryable error after a restart (R37)', async () => {
		relaunch('idle', [
			QUESTION,
			{
				id: 'e1',
				timestamp: 20,
				source: 'error',
				text: 'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
				turnEnded: true,
			},
		]);
		handQueuedItemToHost('row', 'k1');
		await flush();
		await flush();
		expect(sends()).toHaveLength(0);
		expect(getRetryEntry('row', 't1')).toMatchObject({ status: 'scheduled' });
		expect(queue().map((item) => item.id)).toEqual(['k1']);
		retryNow('row', 't1');
		await flush();
		await flush();
		expect(sends()).toHaveLength(1);
		expect(sends()[0][2]).toMatchObject({ kind: 'send', text: QUESTION.text, entryId: 'u1' });
	});

	it("sends nothing after a restart when the desktop host's own retry holds the message (R41)", async () => {
		relaunch('idle', [
			QUESTION,
			{
				id: 'r1',
				timestamp: 20,
				source: 'system',
				text: 'API Error: 529 Overloaded',
				retryOutageId: 'host-outage',
				turnEnded: true,
			},
		]);
		handQueuedItemToHost('row', 'k1');
		await flush();
		await flush();
		expect(sends()).toHaveLength(0);
		expect(getRetryEntry('row', 't1')).toBeUndefined();
		expect(queue()).toHaveLength(0);
		expect(toastMock).toHaveBeenCalledWith(
			expect.objectContaining({ title: 'Not sent again', message: HOST_RETRIES_TEXT })
		);
	});

	// CodeRabbit on #2171: after a reload, the same stopped host retry card after a provider error.
	// Nothing is retried from here on its own; the user's Force Send of the copy still goes.
	const STOPPED_AFTER_ERROR: LogEntry[] = [
		QUESTION,
		{ id: 'p1', timestamp: 15, source: 'error', text: 'API Error: 529 Overloaded' },
		{
			id: 'r1',
			timestamp: 20,
			source: 'system',
			text: 'API Error: 529 Overloaded',
			retryOutageId: 'host-outage',
			retryStopped: true,
			turnEnded: true,
		},
	];

	it('never retries a kept copy on its own after a reload when its host retry card was stopped', async () => {
		relaunch('idle', STOPPED_AFTER_ERROR);
		raised.length = 0;
		handQueuedItemToHost('row', 'k1');
		await flush();
		await flush();
		expect(sends()).toHaveLength(0);
		expect(raised).toEqual([]);
		expect(getRetryEntry('row', 't1')).toBeUndefined();
	});

	it("sends a kept copy on the user's Force Send when its host retry card was stopped", async () => {
		relaunch('idle', STOPPED_AFTER_ERROR);
		act$.mockResolvedValue({ ok: true, result: { kind: 'send', receipt: { status: 'ran' } } });
		// Parked held (as a Stop here leaves it), so the send is the user's own.
		const kept = { ...queue().find((item) => item.id === 'k1')!, paused: true };
		updateSessionWith('row', (s) => ({ ...s, executionQueue: [kept] }));
		await act(async () => {
			await sendTakenItemToHost('row', kept);
		});
		await flush();
		await flush();
		expect(sends()).toHaveLength(1);
		expect(sends()[0][2]).toMatchObject({ kind: 'send', text: QUESTION.text, entryId: 'u1' });
	});

	it('takes the host saying its own retry holds the message as "the host retries it" (R41)', async () => {
		relaunch('idle', [QUESTION]);
		act$.mockResolvedValue({ ok: true, result: { kind: 'send', receipt: { status: 'retrying' } } });
		handQueuedItemToHost('row', 'k1');
		await flush();
		await flush();
		expect(sends()).toHaveLength(1);
		expect(queue()).toHaveLength(0);
		expect(toastMock).toHaveBeenCalledWith(
			expect.objectContaining({ title: 'Not sent again', message: HOST_RETRIES_TEXT })
		);
	});

	// Parity R40: after a reload no retry holds a prompt to resend. A rate-limited kept message
	// records itself as the prompt (above), and one whose error no retry takes is held with it.
	it('holds a kept message whose turn ended on an error no retry takes, after a restart (R40)', async () => {
		const AUTH = 'Invalid API key. Please run /login.';
		relaunch('idle', [
			QUESTION,
			{ id: 'e1', timestamp: 20, source: 'error', text: AUTH, turnEnded: true },
		]);
		handQueuedItemToHost('row', 'k1');
		await flush();
		await flush();
		expect(sends()).toHaveLength(0);
		expect(getRetryEntry('row', 't1')).toBeUndefined();
		// Kept, held for the user to send again as a new message, with the error's own words.
		expect(queue()).toEqual([
			expect.objectContaining({ id: 'k1', paused: true, hostEntryId: undefined }),
		]);
		expect(toastMock).toHaveBeenCalledWith(
			expect.objectContaining({ title: 'Not sent', message: expect.stringContaining(AUTH) })
		);
		expect(toastMock).not.toHaveBeenCalledWith(
			expect.objectContaining({ title: 'Not sent again' })
		);
	});

	// Parity R46: an error no retry takes records no prompt for the tab. One left behind would be
	// resent by the retry of a LATER error on this tab, as the wrong message.
	it('records no prompt for an error no retry takes, so a later error resends nothing stale (R46)', async () => {
		relaunch('idle', [
			QUESTION,
			{
				id: 'e1',
				timestamp: 20,
				source: 'error',
				text: 'Invalid API key. Please run /login.',
				turnEnded: true,
			},
		]);
		handQueuedItemToHost('row', 'k1');
		await flush();
		await flush();
		expect(queue()).toEqual([expect.objectContaining({ id: 'k1', paused: true })]);
		// A later turn of this tab fails on an overload: no prompt of the held copy to resend.
		expect(
			scheduleRetryForError('row', 't1', {
				type: 'rate_limited',
				message: 'API Error: 529 Overloaded',
				recoverable: true,
				agentId: 'claude-code',
				timestamp: 30,
			})
		).toBe(false);
	});

	// CodeRabbit on #2167: the link drops while the tab's read is out. The busy tab held now is the
	// report from before the drop: nothing is decided from it, and the message stays kept.
	it('decides nothing from a busy tab when the link dropped during the read', async () => {
		relaunch('busy', [QUESTION]);
		transcript.mockImplementation(async () => {
			usePeerMirrorStore.setState((current) => ({
				peers: {
					...current.peers,
					box: setPeerConnection(current.peers.box, 'reconnecting').peer,
				},
			}));
			return [QUESTION];
		});
		handQueuedItemToHost('row', 'k1');
		await flush();
		await flush();
		expect(sends()).toHaveLength(0);
		expect(toastMock).not.toHaveBeenCalledWith(
			expect.objectContaining({
				message: 'The host already had this message, so it was not sent again.',
			})
		);
		expect(queue().map((item) => item.hostEntryId)).toEqual(['u1']);
	});

	it('takes the host saying the message already ran as "already ran"', async () => {
		// The host's own check (`userEntryAnswered()`) answers before this machine's read could.
		relaunch('idle', [QUESTION]);
		act$.mockResolvedValue({ ok: true, result: { kind: 'send', receipt: { status: 'answered' } } });
		handQueuedItemToHost('row', 'k1');
		await flush();
		await flush();
		expect(sends()).toHaveLength(1);
		expect(queue()).toHaveLength(0);
		expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ title: 'Not sent again' }));
	});
});
