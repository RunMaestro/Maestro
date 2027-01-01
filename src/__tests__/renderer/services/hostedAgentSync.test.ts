/**
 * Tests for `services/hostedAgentSync.ts`: every hosted agent's Left Bar record follows its host,
 * the tab on screen is read lazily, and a record that already matches is left alone.
 */

import { act } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startHostedAgentSync, syncHostedAgents } from '../../../renderer/services/hostedAgentSync';
import * as crossAgentHandoff from '../../../renderer/services/crossAgentHandoff';
import * as hostedAutoDrive from '../../../renderer/services/hostedAutoDrive';
import * as hostedQueuedTurn from '../../../renderer/services/hostedQueuedTurn';
import {
	HOST_QUEUE_START_GRACE_MS,
	resetHostEntryClaims,
} from '../../../renderer/services/crossAgentHandoff';
import { useBatchStore } from '../../../renderer/stores/batchStore';
import { useAutoRunSteeringStore } from '../../../renderer/stores/autoRunSteeringStore';
import { usePeerMirrorStore } from '../../../renderer/stores/peerMirrorStore';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { useAuthOutageStore } from '../../../renderer/stores/authOutageStore';
import { useModalStore } from '../../../renderer/stores/modalStore';
import type { AgentError } from '../../../renderer/types';
import { liveTurnKey } from '../../../shared/maestro-lib/client/live-turn';
import {
	createMirroredPeer,
	replacePeerAgents,
} from '../../../shared/maestro-lib/client/peer-mirror';
import { resetStores } from '../../helpers';
import { createMockSession } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';
import { nextHostHandOverDeadline } from '../../../renderer/utils/hostedTabLine';

const toastMock = vi.hoisted(() => vi.fn());
vi.mock('../../../renderer/stores/notificationStore', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../renderer/stores/notificationStore')>()),
	notifyToast: toastMock,
}));

const maestro = window.maestro as unknown as Record<string, unknown>;
const transcript = vi.fn();

function hydrateHost(state: 'idle' | 'busy' = 'busy', agentPatch: Record<string, unknown> = {}) {
	const { peer } = replacePeerAgents(
		createMirroredPeer({ peerId: 'box', remoteId: 'r1', name: 'Box' }),
		[
			{
				id: 'h1',
				name: 'Docs',
				toolType: 'claude-code',
				activeTabId: 't1',
				aiTabs: [{ id: 't1', name: 'Main', agentSessionId: 's1', state }],
				...agentPatch,
			},
		],
		[],
		1
	);
	usePeerMirrorStore.getState().hydrate([{ ...peer, connection: 'connected' }]);
}

const row = () =>
	createMockSession({
		id: 'row',
		liftedTo: { peer: 'box', agentId: 'h1', at: 1 },
		activeTabId: 't1',
		aiTabs: [createMockAITab({ id: 't1', logs: [] })],
		state: 'idle',
	});

const flush = () => act(async () => undefined);

// A host entry matched to one message in a test is never held for another test's message.
beforeEach(() => resetHostEntryClaims());

describe('hostedAgentSync', () => {
	beforeEach(() => {
		resetStores(usePeerMirrorStore, useSessionStore);
		useSettingsStore.setState({ federationHostedAgents: true });
		transcript.mockReset();
		transcript.mockResolvedValue([{ id: 'e1', timestamp: 1, source: 'ai', text: 'from the host' }]);
		maestro.federation = { transcript };
	});

	afterEach(() => {
		delete maestro.federation;
	});

	it('folds the host tab into the record and reads the tab on screen', async () => {
		useSessionStore.setState({ sessions: [row()], activeSessionId: 'row' });
		hydrateHost('busy');
		syncHostedAgents();
		const synced = useSessionStore.getState().sessions[0];
		expect(synced.aiTabs[0]).toMatchObject({ name: 'Main', state: 'busy' });
		expect(synced.state).toBe('busy');
		expect(transcript).toHaveBeenCalledWith('box', 'h1', 't1', expect.any(Object));
		await flush();
		syncHostedAgents();
		expect(useSessionStore.getState().sessions[0].aiTabs[0].logs.map((e) => e.text)).toEqual([
			'from the host',
		]);
	});

	it('forgets a hand-over of an agent it no longer draws, so its limit never re-arms the recheck (CodeRabbit on #2166)', () => {
		// The host's own time for the hand-over: now, so its limit is still running (U9).
		const since = Date.now();
		const withHandOver = () =>
			usePeerMirrorStore.setState((state) => ({
				peers: {
					...state.peers,
					box: {
						...state.peers.box,
						queues: {
							h1: [
								{
									itemId: 'next',
									tabId: 't1',
									queuedAt: since,
									kind: 'message' as const,
									text: 'next',
									paused: false,
									handOver: true,
									handOverSince: since,
								},
							],
						},
					},
				},
			}));
		useSessionStore.setState({ sessions: [row()], activeSessionId: 'someone-else' });
		hydrateHost('idle');
		withHandOver();
		syncHostedAgents();
		expect(useSessionStore.getState().sessions[0].aiTabs[0].state).toBe('busy');
		expect(nextHostHandOverDeadline()).toBeDefined();
		// Hosting is turned off: the sync draws nothing, and the limit no longer counts.
		useSettingsStore.setState({ federationHostedAgents: false });
		syncHostedAgents();
		expect(nextHostHandOverDeadline()).toBeUndefined();

		// The agent is deleted while its hand-over waits.
		useSettingsStore.setState({ federationHostedAgents: true });
		syncHostedAgents();
		expect(nextHostHandOverDeadline()).toBeDefined();
		useSessionStore.setState({ sessions: [] });
		syncHostedAgents();
		expect(nextHostHandOverDeadline()).toBeUndefined();
	});

	describe('a sign-in failure on the host', () => {
		const authError = (timestamp = 5): AgentError => ({
			type: 'auth_expired',
			message: 'Please log out and sign in again.',
			recoverable: true,
			agentId: 'claude-code',
			timestamp,
		});
		const errorEntry = (id: string, error = authError()) => ({
			id,
			timestamp: error.timestamp,
			source: 'error' as const,
			text: error.message,
			agentError: error,
		});
		/** The host's running turn reports `entries` live. */
		const reportLive = (entries: ReturnType<typeof errorEntry>[]) => {
			hydrateHost('busy');
			usePeerMirrorStore.setState((state) => ({
				peers: {
					...state.peers,
					box: {
						...state.peers.box,
						liveTurns: { [liveTurnKey('h1', 't1')]: { startedAt: 1, entries, busy: true } },
					},
				},
			}));
		};
		const reauthOpen = () => useModalStore.getState().isOpen('reauth');
		const dismiss = () => {
			useAuthOutageStore.setState({ outages: {} });
			useModalStore.getState().closeModal('reauth');
		};

		beforeEach(() => {
			dismiss();
			useSessionStore.setState({ sessions: [row()], activeSessionId: 'other' });
		});
		afterEach(dismiss);

		it('opens the sign-in dialog, with the tab that failed on its roster', () => {
			reportLive([errorEntry('live-1')]);
			syncHostedAgents();
			expect(reauthOpen()).toBe(true);
			const [outage] = Object.values(useAuthOutageStore.getState().outages);
			expect(outage.blocked).toEqual([
				{ sessionId: 'row', tabIds: ['t1'], lastFailureAt: outage.startedAt },
			]);
		});

		it('opens it once for one failure, also when the host repeats it after a reconnect', () => {
			reportLive([errorEntry('live-1')]);
			syncHostedAgents();
			dismiss();
			syncHostedAgents();
			reportLive([errorEntry('live-1-again')]);
			syncHostedAgents();
			expect(reauthOpen()).toBe(false);

			// The next turn fails too: that is a new failure.
			reportLive([errorEntry('live-2', authError(9))]);
			syncHostedAgents();
			expect(reauthOpen()).toBe(true);
		});

		it('opens nothing for an old failure in a transcript that loads', async () => {
			transcript.mockResolvedValue([errorEntry('saved')]);
			useSessionStore.setState({ activeSessionId: 'row' });
			hydrateHost('idle');
			syncHostedAgents();
			await flush();
			syncHostedAgents();
			expect(useSessionStore.getState().sessions[0].aiTabs[0].logs.map((e) => e.id)).toEqual([
				'saved',
			]);
			expect(reauthOpen()).toBe(false);
			expect(useAuthOutageStore.getState().outages).toEqual({});
		});

		it('opens nothing for another kind of failure', () => {
			reportLive([errorEntry('live-1', { ...authError(), type: 'rate_limited' })]);
			syncHostedAgents();
			expect(reauthOpen()).toBe(false);
		});

		it('leaves the dialog to the main window', async () => {
			const stop = startHostedAgentSync({ readOnlyProjection: true });
			act(() => reportLive([errorEntry('live-1')]));
			await flush();
			expect(reauthOpen()).toBe(false);
			stop();
		});
	});

	it('does not read a tab nobody looks at', () => {
		useSessionStore.setState({ sessions: [row()], activeSessionId: 'someone-else' });
		hydrateHost();
		syncHostedAgents();
		expect(transcript).not.toHaveBeenCalled();
		expect(useSessionStore.getState().sessions[0].aiTabs[0].state).toBe('busy');
	});

	it('leaves local agents and a record that already matches untouched', () => {
		const localAgent = createMockSession({ id: 'local' });
		useSessionStore.setState({ sessions: [row(), localAgent], activeSessionId: 'local' });
		hydrateHost('idle');
		syncHostedAgents();
		const once = useSessionStore.getState().sessions;
		syncHostedAgents();
		expect(useSessionStore.getState().sessions).toBe(once);
		expect(once[1]).toBe(localAgent);
	});

	it('follows the mirror once started, and stops following when stopped', async () => {
		useSessionStore.setState({ sessions: [row()], activeSessionId: 'other' });
		const stop = startHostedAgentSync();
		act(() => hydrateHost('busy'));
		await flush();
		expect(useSessionStore.getState().sessions[0].aiTabs[0].state).toBe('busy');
		stop();
		act(() => hydrateHost('idle'));
		await flush();
		expect(useSessionStore.getState().sessions[0].aiTabs[0].state).toBe('busy');
	});

	// A quiet host sends nothing to run the sync, so the start grace of a hand-off that left the
	// host queue runs out on a timer, not on the next unrelated change (CodeRabbit on #2148).
	it('drops a hand-off whose start grace ran out with no change from the host', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
		try {
			const tab = createMockAITab({
				id: 't1',
				logs: [],
				pendingMentionHandoff: {
					targets: [{ targetSessionId: 'backend', targetAgentName: 'Backend' }],
					message: 'then tell @Backend',
					hostTurn: {
						stage: 'sent',
						queueItemId: 'gone',
						seenQueued: true,
						turnStartedAt: 100,
						goneAt: Date.now(),
					},
				},
			});
			useSessionStore.setState({
				sessions: [{ ...row(), aiTabs: [tab] }],
				activeSessionId: 'other',
			});
			hydrateHost('idle');
			const stop = startHostedAgentSync();
			await flush();
			expect(useSessionStore.getState().sessions[0].aiTabs[0].pendingMentionHandoff).toBeDefined();
			await act(async () => {
				vi.advanceTimersByTime(HOST_QUEUE_START_GRACE_MS + 2);
			});
			await flush();
			const after = useSessionStore.getState().sessions[0].aiTabs[0];
			expect(after.pendingMentionHandoff).toBeUndefined();
			expect(after.logs.some((log) => log.text.includes('removed before it ran'))).toBe(true);
			stop();
		} finally {
			vi.useRealTimers();
		}
	});

	it('with hosted agents off, folds nothing in and releases each record once', () => {
		useSessionStore.setState({ sessions: [row()], activeSessionId: 'row' });
		hydrateHost('busy');
		syncHostedAgents();
		expect(useSessionStore.getState().sessions[0].aiTabs[0].state).toBe('busy');

		useSettingsStore.setState({ federationHostedAgents: false });
		syncHostedAgents();
		const released = useSessionStore.getState().sessions[0];
		expect(released.aiTabs[0].state).toBe('idle');
		expect(released.state).toBe('idle');
		expect(transcript).toHaveBeenCalledTimes(1);

		// A local SSH turn that starts afterwards is never idled by a later pass.
		useSessionStore.setState({
			sessions: [{ ...released, state: 'busy', busySource: 'ai' }],
		});
		syncHostedAgents();
		expect(useSessionStore.getState().sessions[0].state).toBe('busy');

		// Back on: the host is folded in again.
		useSettingsStore.setState({ federationHostedAgents: true });
		syncHostedAgents();
		expect(useSessionStore.getState().sessions[0].aiTabs[0].state).toBe('busy');
	});

	describe('Auto Run the host drives', () => {
		const frame = (completedTasks: number) => ({
			isRunning: true,
			totalTasks: 4,
			completedTasks,
			currentTaskIndex: completedTasks,
			documents: ['phase-1'],
			lockedDocuments: ['phase-1'],
			currentDocTasksTotal: 4,
			currentDocTasksCompleted: completedTasks,
			startTime: 50,
		});
		const pushRun = (state: ReturnType<typeof frame> | null) =>
			usePeerMirrorStore
				.getState()
				.applyPush({ peerId: 'box', event: { type: 'agent.autorun', agentId: 'h1', state } });

		beforeEach(() => {
			useBatchStore.setState({ batchRunStates: {} });
			useSessionStore.setState({ sessions: [row()], activeSessionId: 'other' });
			hydrateHost('idle');
		});

		it('draws the host run as the record run, follows it, and drops it when the host clears it', () => {
			pushRun(frame(1));
			syncHostedAgents();
			expect(useBatchStore.getState().batchRunStates.row).toMatchObject({
				mirrored: true,
				isRunning: true,
				documents: ['phase-1'],
				lockedDocuments: ['phase-1'],
				completedTasks: 1,
				currentDocTasksCompleted: 1,
				startTime: 50,
			});

			pushRun(frame(2));
			syncHostedAgents();
			expect(useBatchStore.getState().batchRunStates.row?.completedTasks).toBe(2);

			pushRun(null);
			syncHostedAgents();
			expect(useBatchStore.getState().batchRunStates.row).toBeUndefined();
		});

		it("reads the host's steering notes when it first sees the run, and when the run moves on", async () => {
			const act = vi.fn(async () => ({
				ok: true,
				result: {
					kind: 'steer-auto-run',
					result: {
						success: true,
						steerable: true,
						pending: [{ id: 'n1', text: 'Sent from another client', timestamp: 3 }],
						deliveries: [],
					},
				},
			}));
			maestro.federation = { transcript, act };
			pushRun(frame(1));
			syncHostedAgents();
			await flush();
			expect(act).toHaveBeenCalledTimes(1);
			expect(act).toHaveBeenCalledWith('box', 'h1', {
				kind: 'steer-auto-run',
				input: { action: 'list' },
			});
			expect(useAutoRunSteeringStore.getState().notes.row).toEqual([
				{ id: 'n1', text: 'Sent from another client', timestamp: 3 },
			]);

			// The same place again: the notes still wait, so the host is asked whether a task took them.
			act.mockClear();
			pushRun(frame(2));
			syncHostedAgents();
			await flush();
			expect(act).toHaveBeenCalledTimes(1);
			useAutoRunSteeringStore.setState({ notes: {}, delivered: {} });
		});

		it('drops the run of a record that is no longer hosted', () => {
			pushRun(frame(1));
			syncHostedAgents();
			expect(useBatchStore.getState().batchRunStates.row?.mirrored).toBe(true);
			useSessionStore.setState({ sessions: [{ ...row(), liftedTo: undefined }] });
			syncHostedAgents();
			expect(useBatchStore.getState().batchRunStates.row).toBeUndefined();
		});

		it('reads the steering again when a record hosted again shows the run it left (P11)', async () => {
			const act = vi.fn(async () => ({
				ok: true,
				result: {
					kind: 'steer-auto-run',
					result: { success: true, steerable: true, pending: [], deliveries: [] },
				},
			}));
			maestro.federation = { transcript, act };
			pushRun(frame(1));
			syncHostedAgents();
			await flush();
			expect(act).toHaveBeenCalledTimes(1);

			// The record stops being hosted mid-run, then is hosted again at the same place.
			useSessionStore.setState({ sessions: [{ ...row(), liftedTo: undefined }] });
			syncHostedAgents();
			useSessionStore.setState({ sessions: [row()] });
			syncHostedAgents();
			await flush();
			expect(act).toHaveBeenCalledTimes(2);
		});

		describe('the end of the host run', () => {
			const across = (done: number, extra: Record<string, unknown> = {}) => ({
				...frame(done),
				totalTasksAcrossAllDocs: 4,
				completedTasksAcrossAllDocs: done,
				initialCompletedTasks: 0,
				...extra,
			});
			let stop: () => void = () => undefined;
			const cueReport = vi.fn().mockResolvedValue(0);
			beforeEach(() => {
				toastMock.mockClear();
				cueReport.mockClear();
				maestro.cue = { notifyAutoRunCompleted: cueReport };
			});
			afterEach(() => stop());

			it('reports the run to Cue once, so autorun.completed fires for a hosted agent', () => {
				stop = startHostedAgentSync({ announcesRunEnds: true });
				pushRun(across(2, { isStopping: true }) as never);
				syncHostedAgents();
				expect(cueReport).not.toHaveBeenCalled();
				pushRun(null);
				syncHostedAgents();
				syncHostedAgents();
				expect(cueReport).toHaveBeenCalledTimes(1);
				expect(cueReport).toHaveBeenCalledWith(
					expect.objectContaining({
						sessionId: 'row',
						documents: ['phase-1'],
						completedTasks: 2,
						totalTasks: 4,
						status: 'stopped',
					})
				);
			});

			it('raises the same Auto-Run Complete toast a local run raises', () => {
				stop = startHostedAgentSync({ announcesRunEnds: true });
				pushRun(across(3) as never);
				syncHostedAgents();
				pushRun(across(4) as never);
				syncHostedAgents();
				expect(toastMock).not.toHaveBeenCalled();
				pushRun(null);
				syncHostedAgents();
				expect(toastMock).toHaveBeenCalledTimes(1);
				expect(toastMock).toHaveBeenCalledWith(
					expect.objectContaining({
						type: 'success',
						title: 'Auto-Run Complete',
						message: 'All 4 tasks completed successfully',
						sessionId: 'row',
					})
				);
				// The run is gone; a later sync raises nothing more.
				syncHostedAgents();
				expect(toastMock).toHaveBeenCalledTimes(1);
			});

			it('reads how a run ended from the host History when it ended while the link was down', async () => {
				const row = (id: string, timestamp: number, extra: Record<string, unknown>) => ({
					id,
					type: 'AUTO',
					timestamp,
					projectPath: '/p',
					...extra,
				});
				const historyPage = vi.fn(async () => ({
					entries: [
						row('end', 90, { summary: 'Auto Run completed: 4 tasks', elapsedTimeMs: 38_000 }),
						row('b', 80, { summary: 'did b', completedTaskCount: 3, success: true }),
						row('a', 60, { summary: 'did a', completedTaskCount: 1, success: true }),
						row('old', 10, { summary: 'earlier run', completedTaskCount: 9, success: true }),
					],
				}));
				maestro.federation = { transcript, historyPage };
				stop = startHostedAgentSync({ announcesRunEnds: true });
				pushRun(across(1) as never);
				syncHostedAgents();
				const link = (connection: 'connected' | 'reconnecting', autoRun: 'keep' | 'gone') => {
					const { peers } = usePeerMirrorStore.getState();
					const peer = peers.box;
					usePeerMirrorStore
						.getState()
						.hydrate([{ ...peer, connection, ...(autoRun === 'gone' ? { autoRuns: {} } : {}) }]);
					syncHostedAgents();
				};
				link('reconnecting', 'keep');
				link('connected', 'gone');
				await flush();
				await flush();
				expect(historyPage).toHaveBeenCalledTimes(1);
				expect(toastMock).toHaveBeenCalledTimes(1);
				expect(toastMock).toHaveBeenCalledWith(
					expect.objectContaining({ message: 'All 4 tasks completed successfully' })
				);
				expect(cueReport).toHaveBeenCalledWith(
					expect.objectContaining({ completedTasks: 4, status: 'completed' })
				);
			});

			it('says a stopped run stopped', () => {
				stop = startHostedAgentSync({ announcesRunEnds: true });
				pushRun(across(2, { isStopping: true }) as never);
				syncHostedAgents();
				pushRun(null);
				syncHostedAgents();
				expect(toastMock).toHaveBeenCalledWith(
					expect.objectContaining({
						type: 'warning',
						message: 'Stopped after completing 2 of 4 tasks',
					})
				);
			});

			it('raises it in one window only, and not when the record stops being hosted', () => {
				stop = startHostedAgentSync();
				pushRun(across(4) as never);
				syncHostedAgents();
				pushRun(null);
				syncHostedAgents();
				expect(toastMock).not.toHaveBeenCalled();
				stop();

				stop = startHostedAgentSync({ announcesRunEnds: true });
				pushRun(across(4) as never);
				syncHostedAgents();
				useSessionStore.setState({ sessions: [{ ...row(), liftedTo: undefined }] });
				syncHostedAgents();
				expect(toastMock).not.toHaveBeenCalled();
				expect(cueReport).not.toHaveBeenCalled();
			});
		});

		it('never overwrites a run this window owns for the record', () => {
			useBatchStore.setState({
				batchRunStates: {
					row: { ...frame(0), isRunning: true, isStopping: false } as never,
				},
			});
			pushRun(frame(3));
			syncHostedAgents();
			expect(useBatchStore.getState().batchRunStates.row?.mirrored).toBeUndefined();
			expect(useBatchStore.getState().batchRunStates.row?.completedTasks).toBe(0);
		});
	});

	it('leaves the turns to a headless host only while that host answers them', () => {
		const follow = vi.spyOn(hostedAutoDrive, 'followHostedAutoDrive').mockReturnValue(undefined);
		const answersFor = (agentPatch: Record<string, unknown>) => {
			follow.mockClear();
			useSessionStore.setState({ sessions: [row()], activeSessionId: 'row' });
			hydrateHost('idle', agentPatch);
			syncHostedAgents();
			return follow.mock.calls.at(-1)?.[3].hostAnswers;
		};
		const autoDrive = { enabled: true, instructions: 'Say yes.' };
		try {
			expect(answersFor({ autoDrive, hostAutoDrives: true })).toBe(true);
			// The host's switch is off, so nobody but this Maestro would answer.
			expect(answersFor({ autoDrive })).toBe(false);
			// The switch is on, and this agent has no Auto Drive on the host.
			expect(answersFor({ hostAutoDrives: true })).toBe(false);
		} finally {
			follow.mockRestore();
		}
	});

	it('drains only window-owned consults and deferred hand-offs under readOnlyProjection without releasing shared hand-offs', () => {
		const fireMentionsSpy = vi.spyOn(hostedQueuedTurn, 'fireHostStartedMentions');
		const drainDeferredSpy = vi.spyOn(crossAgentHandoff, 'drainDeferredHostedHandoffs');
		const followHandoffsSpy = vi.spyOn(crossAgentHandoff, 'followHostedHandoffs');
		const stop = startHostedAgentSync({ readOnlyProjection: true });
		try {
			hydrateHost('busy');
			useSessionStore.setState({ sessions: [row()], activeSessionId: 'row' });
			fireMentionsSpy.mockClear();
			drainDeferredSpy.mockClear();
			followHandoffsSpy.mockClear();

			syncHostedAgents();

			expect(fireMentionsSpy).toHaveBeenCalledTimes(1);
			expect(drainDeferredSpy).toHaveBeenCalledWith('row');
			expect(followHandoffsSpy).not.toHaveBeenCalled();
		} finally {
			stop();
			fireMentionsSpy.mockRestore();
			drainDeferredSpy.mockRestore();
			followHandoffsSpy.mockRestore();
		}
	});
});
