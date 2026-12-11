/**
 * Tests for the History panel's two sources: a local agent's History through
 * `window.maestro.history` (with the shared History of its project), and a Federation peer's
 * mirrored agent through `window.maestro.federation.history*`, which deletes and validates on
 * the host and reads again when the window's mirror bumps the agent's History version.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	localHistorySource,
	mirrorHistorySource,
	type HistorySourceQuery,
} from '../../../../renderer/components/History/historySource';
import { openHostedHistoryConversation } from '../../../../renderer/services/quickChatRouter';
import { usePeerMirrorStore } from '../../../../renderer/stores/peerMirrorStore';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import {
	createMirroredPeer,
	replacePeerAgents,
} from '../../../../shared/maestro-lib/client/peer-mirror';
import type { HistoryEntry } from '../../../../renderer/types';
import { resetStores } from '../../../helpers';
import { createMockSession } from '../../../helpers/mockSession';
import { createMockAITab } from '../../../helpers/mockTab';

const entry: HistoryEntry = {
	id: 'h1',
	type: 'USER',
	timestamp: 1,
	summary: 's',
	projectPath: '/p',
};

const query: HistorySourceQuery = {
	lookbackHours: 24,
	types: ['USER', 'AUTO'],
	hostKey: 'laptop',
	groupCue: true,
	pagination: { offset: 10, limit: 5 },
};

const GRAPH = { buckets: [], earliestTimestamp: 0, latestTimestamp: 0, hostCounts: {} };

describe('historySource', () => {
	let history: Record<string, ReturnType<typeof vi.fn>>;
	let federation: Record<string, ReturnType<typeof vi.fn>>;
	let onHistoryEntryAdded: ReturnType<typeof vi.fn>;
	let entryListener: ((entry: unknown, sourceSessionId: string) => void) | undefined;
	let originalMaestro: unknown;

	beforeEach(() => {
		resetStores(usePeerMirrorStore, useSessionStore, useSettingsStore);
		history = {
			getAllPaginated: vi.fn(async () => ({
				entries: [entry],
				hasMore: true,
				total: 7,
				limit: 5,
				offset: 10,
			})),
			getGraphData: vi.fn(async () => GRAPH),
			getOffsetForTimestamp: vi.fn(async () => 3),
			delete: vi.fn(async () => true),
			update: vi.fn(async () => true),
		};
		federation = {
			historyPage: vi.fn(async () => ({
				entries: [entry],
				hasMore: false,
				total: 1,
				limit: 5,
				offset: 0,
			})),
			historyGraph: vi.fn(async () => GRAPH),
			historyOffset: vi.fn(async () => 2),
			historyDelete: vi.fn(async () => true),
			historyUpdate: vi.fn(async () => true),
		};
		const unsubscribe = vi.fn();
		onHistoryEntryAdded = vi.fn((listener) => {
			entryListener = listener;
			return unsubscribe;
		});
		const win = window as unknown as { maestro?: Record<string, unknown> };
		originalMaestro = win.maestro;
		win.maestro = {
			...(win.maestro ?? {}),
			history,
			federation,
			directorNotes: { onHistoryEntryAdded },
		};
	});

	afterEach(() => {
		(window as unknown as { maestro?: unknown }).maestro = originalMaestro;
		entryListener = undefined;
	});

	describe('localHistorySource', () => {
		const local = { id: 'agent-1', cwd: '/work/cwd', projectRoot: '/work/root' };

		it('pages through getAllPaginated with the project path and every filter', async () => {
			const page = await localHistorySource(local).getPage(query);
			expect(history.getAllPaginated).toHaveBeenCalledWith({
				sessionId: 'agent-1',
				projectPath: '/work/root',
				sharedContext: undefined,
				lookbackHours: 24,
				types: ['USER', 'AUTO'],
				hostKey: 'laptop',
				groupCue: true,
				pagination: { offset: 10, limit: 5 },
			});
			expect(page).toEqual({ entries: [entry], hasMore: true, total: 7 });
		});

		it('falls back to cwd for the project path, and sends the SSH shared context when it syncs', async () => {
			const ssh = {
				id: 'agent-2',
				cwd: '/remote/cwd',
				projectRoot: '',
				sessionSshRemoteConfig: { enabled: true, remoteId: 'r1', syncHistory: true },
			};
			const source = localHistorySource(ssh as never);
			await source.getPage(query);
			expect(history.getAllPaginated).toHaveBeenLastCalledWith(
				expect.objectContaining({
					projectPath: '/remote/cwd',
					sharedContext: { sshRemoteId: 'r1', remoteCwd: '/remote/cwd' },
				})
			);
			await source.getGraphData(12, null);
			expect(history.getGraphData).toHaveBeenCalledWith(
				'agent-2',
				12,
				null,
				{ sshRemoteId: 'r1', remoteCwd: '/remote/cwd' },
				'/remote/cwd'
			);
		});

		it('passes the graph and the offset reads through with the agent id', async () => {
			const source = localHistorySource(local);
			expect(await source.getGraphData(24, 168)).toBe(GRAPH);
			expect(history.getGraphData).toHaveBeenCalledWith(
				'agent-1',
				24,
				168,
				undefined,
				'/work/root'
			);
			expect(await source.getOffsetForTimestamp(500, 24, ['USER'])).toBe(3);
			expect(history.getOffsetForTimestamp).toHaveBeenCalledWith('agent-1', 500, 24, ['USER']);
		});

		it('streams only the entries of its own agent', () => {
			const onEntry = vi.fn();
			const onReset = vi.fn();
			const unsubscribe = localHistorySource(local).subscribe({ onEntry, onReset });
			entryListener?.(entry, 'someone-else');
			entryListener?.(entry, 'agent-1');
			expect(onEntry).toHaveBeenCalledTimes(1);
			expect(onEntry).toHaveBeenCalledWith(entry);
			expect(onReset).not.toHaveBeenCalled();
			unsubscribe();
			expect(onHistoryEntryAdded.mock.results[0].value).toHaveBeenCalledTimes(1);
		});

		it('deletes and updates with the agent id', async () => {
			const source = localHistorySource(local);
			expect(await source.remove?.('h1')).toBe(true);
			expect(history.delete).toHaveBeenCalledWith('h1', 'agent-1');
			expect(await source.update?.('h1', { validated: true })).toBe(true);
			expect(history.update).toHaveBeenCalledWith('h1', { validated: true }, 'agent-1');
		});
	});

	describe('mirrorHistorySource', () => {
		it('opens a host-owned History entry on the station identified by the SSH remote ID', async () => {
			const remoteId = 'r-build';
			const agentId = 'host-agent';
			const pointer = { peer: 'buildbox', agentId, at: 1 };
			const station = createMockSession({
				id: 'station-row',
				liftedTo: { ...pointer, stationRemoteId: remoteId },
			});
			const otherStation = createMockSession({
				id: 'other-station',
				liftedTo: { ...pointer, stationRemoteId: 'r-other' },
			});
			const local = createMockSession({ id: agentId });
			useSessionStore.setState({ sessions: [otherStation, local, station] });
			useSettingsStore.setState({ federationHostedAgents: true });
			const { peer } = replacePeerAgents(
				createMirroredPeer({ remoteId, peerId: 'renamed-box', name: 'Renamed Box' }),
				[
					{
						id: agentId,
						name: 'Builder',
						toolType: 'claude-code',
						aiTabs: [{ id: 'open-tab', agentSessionId: 'still-open' }],
					},
				],
				[],
				1
			);
			usePeerMirrorStore.getState().hydrate([{ ...peer, connection: 'connected' }]);
			const act = vi
				.fn()
				.mockResolvedValueOnce({
					ok: true,
					result: {
						kind: 'closed-tabs',
						closedTabs: [
							{ tabId: 'old-tab', type: 'ai', agentSessionId: 'past-session', closedAt: 1 },
						],
					},
				})
				.mockResolvedValueOnce({ ok: true, result: { kind: 'reopen-tab', tabId: 'reopened-tab' } });
			federation.act = act;
			const source = mirrorHistorySource('renamed-box', agentId, { remoteId });
			const selected = { id: 'history-past', sessionId: agentId, agentSessionId: 'past-session' };
			expect(await source.reopenHostedEntry?.(selected)).toBe(station.id);
			expect(act.mock.calls).toEqual([
				[{ remoteId }, agentId, { kind: 'closed-tabs' }],
				[{ remoteId }, agentId, { kind: 'reopen-tab', tabId: 'old-tab' }],
			]);
			const shown = () =>
				useSessionStore.getState().sessions.find((session) => session.id === station.id);
			expect(shown()?.activeTabId).toBe('reopened-tab');
			expect(await source.reopenHostedEntry?.({ ...selected, agentSessionId: 'still-open' })).toBe(
				station.id
			);
			expect(shown()?.activeTabId).toBe('open-tab');
			expect(
				await source.reopenHostedEntry?.({ ...selected, sessionId: 'shared' })
			).toBeUndefined();

			useSessionStore.setState({ sessions: [otherStation, local] });
			expect(await source.reopenHostedEntry?.(selected)).toBe(false);
			expect(act).toHaveBeenCalledTimes(2);
		});

		it('does not focus a cached open tab while its station is disconnected', async () => {
			const remoteId = 'r-build';
			const agentId = 'host-agent';
			const station = createMockSession({
				id: 'station-row',
				liftedTo: { peer: 'build', agentId, at: 1, stationRemoteId: remoteId },
			});
			useSessionStore.setState({ sessions: [station] });
			useSettingsStore.setState({ federationHostedAgents: true });
			const { peer } = replacePeerAgents(
				createMirroredPeer({ remoteId, peerId: 'build', name: 'Build' }),
				[
					{
						id: agentId,
						name: 'Builder',
						toolType: 'claude-code',
						aiTabs: [{ id: 'old-open', agentSessionId: 'past-session' }],
					},
				],
				[],
				1
			);
			usePeerMirrorStore.getState().hydrate([{ ...peer, connection: 'disconnected' }]);
			const source = mirrorHistorySource('build', agentId, { remoteId });
			const selected = { id: 'history-past', sessionId: agentId, agentSessionId: 'past-session' };
			expect.soft(await source.reopenHostedEntry?.(selected)).toBe(false);
			expect.soft(useSessionStore.getState().sessions[0].activeTabId).not.toBe('old-open');
		});

		it.each([
			'matching',
			'owner-renamed',
			'mismatched',
			'missing',
			'evicted',
			'evicted-after-list',
			'unavailable',
		] as const)('uses only the fresh retained stack for scoped History (%s)', async (kind) => {
			const remoteId = 'r-build';
			const agentId = 'host-agent';
			const nativeSessionBinding = {
				version: 1,
				state: 'bound',
				provider: 'grok',
				nativeSessionId: 'past-session',
				accountRef: 'fixture-account',
				host: { kind: 'ssh', identity: 'fixture-host' },
				cwd: '/host/checkout',
			} as const;
			const station = createMockSession({
				id: 'station-row',
				toolType: 'grok',
				liftedTo: {
					peer: 'build',
					agentId,
					at: 1,
					...(kind === 'owner-renamed' ? {} : { stationRemoteId: remoteId }),
				},
				unifiedClosedTabHistory: [
					{
						type: 'ai',
						tab: createMockAITab({
							id: 'closed-on-host',
							agentSessionId: nativeSessionBinding.nativeSessionId,
							nativeSessionBinding,
						}),
						closedAt: 1,
						unifiedIndex: 0,
					},
				],
			});
			useSessionStore.setState({ sessions: [station] });
			useSettingsStore.setState({ federationHostedAgents: true });
			const { peer } = replacePeerAgents(
				createMirroredPeer({ remoteId, peerId: 'build', name: 'Build' }),
				[{ id: agentId, name: 'Builder', toolType: 'grok' }],
				[],
				1
			);
			usePeerMirrorStore.getState().hydrate([{ ...peer, connection: 'connected' }]);
			const retained = {
				tabId: 'closed-on-host',
				type: 'ai',
				agentSessionId: 'past-session',
				closedAt: 1,
				nativeSessionBinding,
			};
			const listed = {
				matching: [retained],
				'owner-renamed': [retained],
				mismatched: [
					{
						...retained,
						nativeSessionBinding: { ...nativeSessionBinding, accountRef: 'different' },
					},
				],
				missing: [{ ...retained, nativeSessionBinding: undefined }],
				evicted: [],
				'evicted-after-list': [retained],
				unavailable: [],
			}[kind];
			const act = vi
				.fn()
				.mockResolvedValueOnce(
					kind === 'unavailable'
						? { ok: false, error: 'The host could not read its archive.' }
						: { ok: true, result: { kind: 'closed-tabs', closedTabs: listed } }
				);
			if (kind === 'matching' || kind === 'owner-renamed') {
				act.mockResolvedValueOnce({
					ok: true,
					result: { kind: 'reopen-tab', tabId: 'reopened-tab' },
				});
			}
			if (kind === 'evicted-after-list') {
				act.mockResolvedValueOnce({ ok: false, error: 'No closed tab with id closed-on-host' });
			}
			federation.act = act;
			const entry = { agentSessionId: 'past-session', nativeSessionBinding };
			if (kind === 'owner-renamed') {
				const reopen = openHostedHistoryConversation(station, entry, () => true);
				useSessionStore.getState().updateSession(station.id, {
					liftedTo: { peer: 'renamed', agentId, at: 1, hostRemoteId: remoteId },
				});
				usePeerMirrorStore.getState().hydrate([
					{ ...peer, remoteId: 'replacement-remote', connection: 'connected' },
					{ ...peer, peerId: 'renamed', connection: 'connected' },
				]);
				await expect(reopen).resolves.toBe(true);
				expect(act).toHaveBeenNthCalledWith(1, { remoteId }, agentId, { kind: 'closed-tabs' });
				expect(act).toHaveBeenNthCalledWith(2, { remoteId }, agentId, {
					kind: 'reopen-tab',
					tabId: 'closed-on-host',
					expectedNativeSessionBinding: nativeSessionBinding,
				});
				return;
			}
			const source = mirrorHistorySource('build', agentId, { remoteId });
			const reopened = await source.reopenHostedEntry?.({
				id: 'history-past',
				sessionId: agentId,
				agentSessionId: 'past-session',
				nativeSessionBinding,
			});
			const noMatch = { error: 'The host has no matching retained tab for this History entry.' };
			expect(reopened).toEqual(
				{
					matching: station.id,
					mismatched: noMatch,
					missing: noMatch,
					evicted: noMatch,
					'evicted-after-list': { error: 'No closed tab with id closed-on-host' },
					unavailable: { error: 'Could not read the host’s retained tabs. Try again.' },
				}[kind]
			);
			expect(act).toHaveBeenNthCalledWith(1, { remoteId }, agentId, { kind: 'closed-tabs' });
			if (kind === 'matching' || kind === 'evicted-after-list') {
				expect(act).toHaveBeenNthCalledWith(2, { remoteId }, agentId, {
					kind: 'reopen-tab',
					tabId: 'closed-on-host',
					expectedNativeSessionBinding: nativeSessionBinding,
				});
				expect(act).toHaveBeenCalledTimes(2);
			} else {
				expect(act).toHaveBeenCalledTimes(1);
			}
			if (kind !== 'matching') expect(useSessionStore.getState().sessions[0]).toEqual(station);
		});

		it('keeps a host-accepted reopen in the background after a newer History selection', async () => {
			const remoteId = 'r-build';
			const agentId = 'host-agent';
			const station = createMockSession({
				id: 'station-row',
				toolType: 'claude-code',
				liftedTo: { peer: 'build', agentId, at: 1, stationRemoteId: remoteId },
			});
			useSessionStore.setState({ sessions: [station] });
			useSettingsStore.setState({ federationHostedAgents: true });
			const { peer } = replacePeerAgents(
				createMirroredPeer({ remoteId, peerId: 'build', name: 'Build' }),
				[
					{
						id: agentId,
						name: 'Builder',
						toolType: 'claude-code',
						aiTabs: [{ id: 'open-b', agentSessionId: 'native-b' }],
					},
				],
				[],
				1
			);
			usePeerMirrorStore.getState().hydrate([{ ...peer, connection: 'connected' }]);
			const response = Promise.withResolvers<unknown>();
			const dispatch = Promise.withResolvers<void>();
			federation.act = vi
				.fn()
				.mockResolvedValueOnce({
					ok: true,
					result: {
						kind: 'closed-tabs',
						closedTabs: [
							{ tabId: 'closed-a', type: 'ai', agentSessionId: 'native-a', closedAt: 1 },
						],
					},
				})
				.mockImplementationOnce(() => {
					dispatch.resolve();
					return response.promise;
				});
			const source = mirrorHistorySource('build', agentId, { remoteId });
			const earlier = source.reopenHostedEntry?.({
				id: 'a',
				sessionId: agentId,
				agentSessionId: 'native-a',
			});
			await dispatch.promise;
			expect(
				await source.reopenHostedEntry?.({
					id: 'b',
					sessionId: agentId,
					agentSessionId: 'native-b',
				})
			).toBe(station.id);
			response.resolve({ ok: true, result: { kind: 'reopen-tab', tabId: 'reopened-a' } });
			expect(await earlier).toBe(false);
			const shown = useSessionStore.getState().sessions[0];
			expect(shown.activeTabId).toBe('open-b');
			expect(shown.aiTabs.some((tab) => tab.id === 'reopened-a')).toBe(true);
		});

		it('pages through federation.historyPage with the Cue grouping a local read takes', async () => {
			// A hosted agent's Cue runs run on this machine and are merged into the host's page,
			// so the grouping setting reaches them as it does a local agent's.
			const page = await mirrorHistorySource('buildbox', 'a1').getPage(query);
			expect(federation.historyPage).toHaveBeenCalledWith('buildbox', 'a1', {
				lookbackHours: 24,
				types: ['USER', 'AUTO'],
				hostKey: 'laptop',
				groupCue: true,
				pagination: { offset: 10, limit: 5 },
			});
			expect(page).toEqual({ entries: [entry], hasMore: false, total: 1 });
			expect(history.getAllPaginated).not.toHaveBeenCalled();
		});

		it('reads the graph and the offset from the host', async () => {
			const source = mirrorHistorySource('buildbox', 'a1');
			expect(await source.getGraphData(24, null)).toBe(GRAPH);
			expect(federation.historyGraph).toHaveBeenCalledWith('buildbox', 'a1', 24, null);
			expect(await source.getOffsetForTimestamp(900, 48, ['AUTO'])).toBe(2);
			expect(federation.historyOffset).toHaveBeenCalledWith('buildbox', 'a1', 900, 48, ['AUTO']);
		});

		it('deletes and validates on the host, as a local source does in the desktop', async () => {
			const source = mirrorHistorySource('buildbox', 'a1');
			expect(await source.remove?.('h1')).toBe(true);
			expect(federation.historyDelete).toHaveBeenCalledWith('buildbox', 'a1', 'h1');
			expect(await source.update?.('h1', { validated: false })).toBe(true);
			expect(federation.historyUpdate).toHaveBeenCalledWith('buildbox', 'a1', 'h1', {
				validated: false,
			});
		});

		it('sends no update that changes nothing', async () => {
			const source = mirrorHistorySource('buildbox', 'a1');
			expect(await source.update?.('h1', {})).toBe(false);
			expect(federation.historyUpdate).not.toHaveBeenCalled();
		});

		it('uses the stored SSH identity for station History mutations', async () => {
			const address = { remoteId: 'original-remote' };
			const source = mirrorHistorySource('buildbox', 'a1', address);
			expect(await source.remove?.('h1')).toBe(true);
			expect(federation.historyDelete).toHaveBeenCalledWith(address, 'a1', 'h1');
		});

		it('resets when its own agent History version moves, and only then', () => {
			usePeerMirrorStore.setState({ historyVersions: { 'buildbox:a1': 1, 'buildbox:a2': 1 } });
			const onEntry = vi.fn();
			const onReset = vi.fn();
			const unsubscribe = mirrorHistorySource('buildbox', 'a1').subscribe({ onEntry, onReset });

			usePeerMirrorStore.setState({ historyVersions: { 'buildbox:a1': 1, 'buildbox:a2': 2 } });
			usePeerMirrorStore.setState({ drafts: { x: 'typing' } });
			expect(onReset).not.toHaveBeenCalled();

			usePeerMirrorStore.setState({ historyVersions: { 'buildbox:a1': 2, 'buildbox:a2': 2 } });
			expect(onReset).toHaveBeenCalledTimes(1);
			// The same version again is no change.
			usePeerMirrorStore.setState({ historyVersions: { 'buildbox:a1': 2 } });
			expect(onReset).toHaveBeenCalledTimes(1);

			unsubscribe();
			usePeerMirrorStore.setState({ historyVersions: { 'buildbox:a1': 3 } });
			expect(onReset).toHaveBeenCalledTimes(1);
			expect(onEntry).not.toHaveBeenCalled();
		});

		it('treats a dropped version (peer removed) as a change from the one it held', () => {
			usePeerMirrorStore.setState({ historyVersions: { 'buildbox:a1': 4 } });
			const onReset = vi.fn();
			mirrorHistorySource('buildbox', 'a1').subscribe({ onEntry: vi.fn(), onReset });
			usePeerMirrorStore.setState({ historyVersions: {} });
			expect(onReset).toHaveBeenCalledTimes(1);
		});
	});
});
