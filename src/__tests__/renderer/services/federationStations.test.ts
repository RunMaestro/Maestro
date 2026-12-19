import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	answerFederationStationRequest,
	followFederationStationLinks,
	linkFederationStation,
	setFederationStationCollapsed,
	startFederationStationSync,
	unlinkFederationStation,
	useFederationStationStore,
} from '../../../renderer/services/federationStations';
import {
	hostedTargetOf,
	interruptHostedTurn,
	sendHostedTurn,
} from '../../../renderer/services/hostedTurns';
import { startLiftedAgentSettingsSync } from '../../../renderer/services/liftedAgentSettingsSync';
import {
	projectStationSidebar,
	setStationGroupCollapsed,
	stationGroupCollapsed,
	stationRemoteOfGroup,
} from '../../../renderer/hooks/federation/useStationSidebar';
import { useHostedAgentSettingsStore } from '../../../renderer/stores/hostedAgentSettingsStore';
import {
	clearHostReportRequests,
	HOST_REPORT_REQUEST_MS,
} from '../../../renderer/services/peerMirror';
import { registerSessionPersistenceFlush } from '../../../renderer/services/sessionPersistenceFlush';
import { usePeerMirrorStore } from '../../../renderer/stores/peerMirrorStore';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import type { Session } from '../../../renderer/types';
import {
	createMirroredPeer,
	replacePeerAgents,
	type MirroredPeer,
} from '../../../shared/maestro-lib/client/peer-mirror';
import type { AgentRecord } from '../../../shared/maestro-lib/store/records';
import { createMockSession, resetStores } from '../../helpers';
import { createMockAITab, createMockGroup } from '../../helpers/mockTab';

const agent = (id: string, liftedTo?: AgentRecord['liftedTo']): AgentRecord => ({
	id,
	name: 'Same label',
	toolType: 'claude-code',
	cwd: '/host/checkout',
	liftedTo,
});

function report(remoteId: string, agents: AgentRecord[], peerId = remoteId): MirroredPeer {
	const peer = createMirroredPeer({ peerId, remoteId, name: 'Same station label' });
	return { ...replacePeerAgents(peer, agents, [], 1).peer, connection: 'connected' };
}

const rows = () => useSessionStore.getState().sessions;
const hydrate = (...peers: MirroredPeer[]) => usePeerMirrorStore.getState().hydrate(peers);
const ready = (sessions: Session[] = []) =>
	useSessionStore.setState({ sessions, sessionsLoaded: true, sessionsReadOk: true });

describe('linked station sidebar hierarchy', () => {
	const stationLink = (peer: MirroredPeer) => ({
		remoteId: peer.remoteId,
		peerId: peer.peerId,
		name: peer.name,
		linked: true,
	});
	const stationRow = (peer: MirroredPeer, hostAgentId: string, localId: string) =>
		createMockSession({
			id: localId,
			liftedTo: {
				peer: peer.peerId,
				agentId: hostAgentId,
				at: 1,
				stationRemoteId: peer.remoteId,
			},
		});

	it('projects host groups and worktrees with local parent IDs while preserving the original rows', () => {
		const peer = {
			...report('ssh:build', [
				{ ...agent('parent'), groupId: 'sub:group' },
				{
					...agent('tree'),
					groupId: 'projects',
					parentSessionId: 'parent',
					worktreeBranch: 'feature/tree',
				},
				agent('ungrouped'),
			]),
			groups: [
				{ id: 'projects', name: 'Projects', emoji: '💻' },
				{ id: 'sub:group', parentGroupId: 'projects', name: 'Services', emoji: '🔧' },
			],
		};
		const sessions = [
			stationRow(peer, 'tree', 'local-tree'),
			stationRow(peer, 'parent', 'local-parent'),
			stationRow(peer, 'ungrouped', 'local-ungrouped'),
		];
		const groups = [createMockGroup({ id: 'projects', name: 'Local Projects' })];
		const original = structuredClone({ sessions, groups, peer });
		const projected = projectStationSidebar(
			sessions,
			groups,
			[stationLink(peer)],
			[peer],
			true,
			false
		);
		const stationId = 'federation-station:ssh:build';
		const projects = projected.groups.find((group) => group.name === 'Projects')!;
		const services = projected.groups.find((group) => group.name === 'Services')!;

		expect([...projected.stationsByGroupId.keys()]).toEqual([stationId]);
		expect(projects).toMatchObject({ parentGroupId: stationId, emoji: '💻' });
		expect(projects.id).not.toBe(groups[0].id);
		expect(services).toMatchObject({ parentGroupId: projects.id, emoji: '🔧' });
		expect(stationRemoteOfGroup(projects.id)).toBe(peer.remoteId);
		expect(stationRemoteOfGroup(services.id)).toBe(peer.remoteId);
		expect(stationRemoteOfGroup(stationId)).toBe(peer.remoteId);
		expect(projected.groups).toContain(groups[0]);
		expect(projected.sessions).toEqual([
			expect.objectContaining({
				id: 'local-tree',
				groupId: services.id,
				parentSessionId: 'local-parent',
				worktreeBranch: 'feature/tree',
			}),
			expect.objectContaining({ id: 'local-parent', groupId: services.id }),
			expect.objectContaining({ id: 'local-ungrouped', groupId: stationId }),
		]);
		expect({ sessions, groups, peer }).toEqual(original);
	});

	it('isolates host IDs between stations and attaches worktrees to the preferred existing row', () => {
		const hostAgents = [
			{ ...agent('parent'), groupId: 'shared-group' },
			{ ...agent('tree'), parentSessionId: 'parent', worktreeBranch: 'feature/tree' },
			{ ...agent('orphan'), parentSessionId: 'absent-parent', worktreeBranch: 'feature/orphan' },
		];
		const hostGroups = [{ id: 'shared-group', name: 'Shared' }];
		const first = { ...report('ssh-first', hostAgents), groups: hostGroups };
		const second = { ...report('ssh-second', hostAgents), groups: hostGroups };
		const manual = createMockSession({
			id: 'manual-parent',
			groupId: 'original-group',
			liftedTo: { peer: first.peerId, agentId: 'parent', at: 1, hostRemoteId: first.remoteId },
		});
		const localTree = createMockSession({ id: 'local-child', parentSessionId: manual.id });
		const sessions = [
			stationRow(first, 'parent', 'duplicate-parent'),
			stationRow(first, 'tree', 'first-tree'),
			manual,
			localTree,
			stationRow(second, 'parent', 'second-parent'),
			stationRow(second, 'tree', 'second-tree'),
			stationRow(second, 'orphan', 'second-orphan'),
		];
		const groups = [createMockGroup({ id: 'original-group' })];
		const peers = [first, second];
		const links = peers.map(stationLink);
		const projected = projectStationSidebar(sessions, groups, links, peers, true, false);
		const firstGroup = projected.groups.find(
			(group) => group.name === 'Shared' && stationRemoteOfGroup(group.id) === first.remoteId
		)!;
		const secondGroup = projected.groups.find(
			(group) => group.name === 'Shared' && stationRemoteOfGroup(group.id) === second.remoteId
		)!;

		expect(firstGroup.id).not.toBe(secondGroup.id);
		expect(projected.sessions.map((session) => session.id)).toEqual([
			'first-tree',
			'manual-parent',
			'local-child',
			'second-parent',
			'second-tree',
			'second-orphan',
		]);
		expect(projected.sessions[0]).toMatchObject({
			parentSessionId: manual.id,
			groupId: firstGroup.id,
		});
		expect(projected.sessions[1].groupId).toBe(firstGroup.id);
		expect(projected.sessions[2].parentSessionId).toBeUndefined();
		expect(projected.sessions[4]).toMatchObject({
			parentSessionId: 'second-parent',
			groupId: secondGroup.id,
		});
		expect(projected.sessions[5].parentSessionId).toBeUndefined();
		expect(stationRemoteOfGroup(projected.sessions[5].groupId)).toBe(second.remoteId);

		// A secondary window can own a worktree without owning the parent row.
		const secondary = projectStationSidebar([sessions[1]], groups, links, peers, true, true);
		expect([...secondary.stationsByGroupId.keys()]).toEqual(['federation-station:ssh-first']);
		expect(secondary.sessions[0].parentSessionId).toBeUndefined();
		expect(stationRemoteOfGroup(secondary.sessions[0].groupId)).toBe(first.remoteId);

		// Unlinking restores the manually added row's existing local placement.
		const unlinked = projectStationSidebar(sessions, groups, [links[1]], peers, true, false);
		expect(unlinked.sessions.find((session) => session.id === manual.id)).toBe(manual);
		expect(unlinked.sessions.find((session) => session.id === localTree.id)).toBe(localTree);
	});

	it('uses the last known hierarchy while disconnected and follows host changes on reconnect', () => {
		const connected = {
			...report('ssh-build', [
				{ ...agent('parent'), groupId: 'initial-group' },
				{ ...agent('tree'), parentSessionId: 'parent', worktreeBranch: 'feature/tree' },
			]),
			groups: [{ id: 'initial-group', name: 'Initial' }],
		};
		const links = [stationLink(connected)];
		const sessions = [
			stationRow(connected, 'parent', 'local-parent'),
			stationRow(connected, 'tree', 'local-tree'),
		];
		const offline = projectStationSidebar(
			sessions,
			[],
			links,
			[{ ...connected, connection: 'lost', reportedSinceLink: false }],
			true,
			false
		);
		const previousGroup = offline.groups.find((group) => group.name === 'Initial')!;
		expect(offline.sessions[1]).toMatchObject({
			parentSessionId: 'local-parent',
			groupId: previousGroup.id,
		});

		const refreshed = projectStationSidebar(
			sessions,
			[],
			links,
			[
				{
					...connected,
					agents: [{ ...connected.agents[0], groupId: 'new-group' }, connected.agents[1]],
					groups: [{ id: 'new-group', name: 'New' }],
				},
			],
			true,
			false
		);
		const newGroup = refreshed.groups.find((group) => group.name === 'New')!;
		expect(refreshed.groups).not.toContainEqual(previousGroup);
		expect(refreshed.sessions.map((session) => session.groupId)).toEqual([
			newGroup.id,
			newGroup.id,
		]);
		expect(refreshed.sessions[1].parentSessionId).toBe('local-parent');
	});

	it('keeps projected group collapse state local to the conductor', () => {
		resetStores(usePeerMirrorStore, useSettingsStore, useFederationStationStore);
		useSettingsStore.setState({ federationHostedAgents: true });
		const peer = {
			...report('ssh-collapse', [{ ...agent('parent'), groupId: 'projects' }]),
			groups: [{ id: 'projects', name: 'Projects', collapsed: false }],
		};
		hydrate(peer);
		expect(linkFederationStation(peer.remoteId)).toBe(true);
		const sessions = [stationRow(peer, 'parent', 'local-parent')];
		const project = () => {
			const { links, collapsedGroups } = useFederationStationStore.getState();
			return projectStationSidebar(sessions, [], links, [peer], true, false, collapsedGroups);
		};
		const projects = project().groups.find((group) => group.name === 'Projects')!;
		const stationId = 'federation-station:ssh-collapse';
		expect(stationGroupCollapsed(projects.id)).toBe(false);
		expect(setStationGroupCollapsed(projects.id, true)).toBe(true);
		expect(stationGroupCollapsed(projects.id)).toBe(true);
		expect(stationGroupCollapsed(stationId)).toBe(false);
		expect(project().groups.find((group) => group.id === projects.id)?.collapsed).toBe(true);
		expect(peer.groups[0].collapsed).toBe(false);

		resetStores(useFederationStationStore);
		const stopFollowing = followFederationStationLinks();
		try {
			expect(stationGroupCollapsed(projects.id)).toBe(true);
			expect(setStationGroupCollapsed(projects.id, false)).toBe(true);
			expect(project().groups.find((group) => group.id === projects.id)?.collapsed).toBe(false);
		} finally {
			stopFollowing();
		}
	});
});

describe('linked station membership', () => {
	let stop: () => void;
	let stopFollowing: () => void;
	const flush = vi.fn(async (_sessions?: Session[]) => {});

	beforeEach(() => {
		resetStores(usePeerMirrorStore, useSessionStore, useSettingsStore, useFederationStationStore);
		useSettingsStore.setState({ federationHostedAgents: true });
		flush.mockClear();
		registerSessionPersistenceFlush(flush);
		stopFollowing = followFederationStationLinks();
		stop = startFederationStationSync();
	});

	afterEach(() => {
		stop();
		stopFollowing();
		clearHostReportRequests();
		registerSessionPersistenceFlush(null);
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	it('waits for loaded sessions, reuses existing local rows and applies additions idempotently', async () => {
		const build = report('ssh-build', [agent('existing'), agent('new'), agent('new')], 'renamed');
		const second = report('ssh-second', [agent('new')], 'second');
		const individual = createMockSession({
			id: 'keep-this-id',
			groupId: 'original-group',
			liftedTo: { peer: 'renamed', agentId: 'existing', at: 1 },
			sessionSshRemoteConfig: { enabled: true, remoteId: build.remoteId },
		});
		hydrate(build, second);
		expect(linkFederationStation(build.remoteId)).toBe(true);
		expect(linkFederationStation(second.remoteId)).toBe(true);
		await Promise.resolve();
		expect(rows()).toEqual([]);
		expect(flush).not.toHaveBeenCalled();

		ready([individual]);
		await Promise.resolve();
		const first = rows();
		expect(first).toHaveLength(3);
		expect(first[0]).toMatchObject({
			id: individual.id,
			groupId: individual.groupId,
			liftedTo: { peer: 'renamed', agentId: 'existing', at: 1, hostRemoteId: build.remoteId },
		});
		expect(first[0].aiTabs).toBe(individual.aiTabs);
		expect(hostedTargetOf(first[0])?.agent?.id).toBe('existing');
		expect(first[1].liftedTo).toMatchObject({ stationRemoteId: 'ssh-build', agentId: 'new' });
		expect(first[2].liftedTo).toMatchObject({ stationRemoteId: 'ssh-second', agentId: 'new' });
		expect(flush).toHaveBeenCalledTimes(1);
		expect(flush).toHaveBeenCalledWith(first);

		hydrate({ ...build, peerId: 'renamed-again' }, second);
		await Promise.resolve();
		expect(hostedTargetOf(rows()[0])).toMatchObject({
			peerId: 'renamed-again',
			agent: { id: 'existing' },
		});
		expect(rows()[1]).toBe(first[1]);
		expect(rows()[2]).toBe(first[2]);
		expect(flush).toHaveBeenCalledTimes(2);
	});

	it('sends and stops on a reused row’s SSH remote while its saved label is stale', async () => {
		const api = window.maestro.federation;
		const act = vi
			.fn()
			.mockResolvedValueOnce({ ok: true, result: { kind: 'send', receipt: { status: 'started' } } })
			.mockResolvedValueOnce({ ok: true, result: { kind: 'interrupt' } });
		window.maestro.federation = { ...api, act };
		try {
			const hostAgent = { ...agent('existing'), aiTabs: [{ id: 'tab' }] };
			const original = report('ssh-build', [hostAgent], 'previous-label');
			hydrate(original);
			expect(linkFederationStation(original.remoteId)).toBe(true);
			ready([
				createMockSession({
					liftedTo: { peer: original.peerId, agentId: hostAgent.id, at: 1 },
					sessionSshRemoteConfig: { enabled: true, remoteId: original.remoteId },
					aiTabs: [createMockAITab({ id: 'tab' })],
					activeTabId: 'tab',
				}),
			]);
			await Promise.resolve();

			const replacement = report('ssh-other', [hostAgent], original.peerId);
			hydrate(replacement, { ...original, peerId: 'renamed', reportedSinceLink: false });
			await Promise.resolve();
			const [reused] = rows();
			expect(reused.liftedTo?.peer).toBe(original.peerId);
			expect(await sendHostedTurn(reused, 'tab', 'hello', [])).toEqual({ status: 'started' });
			expect(await interruptHostedTurn(reused, 'tab')).toEqual({ notStoppedTabIds: [] });
			expect(act.mock.calls).toEqual([
				[
					{ remoteId: original.remoteId },
					hostAgent.id,
					expect.objectContaining({ kind: 'send', tabId: 'tab', text: 'hello' }),
				],
				[{ remoteId: original.remoteId }, hostAgent.id, { kind: 'interrupt', tabId: 'tab' }],
			]);

			hydrate(replacement);
			expect(await sendHostedTurn(reused, 'tab', 'offline', [])).toBeNull();
			useSettingsStore.setState({ federationHostedAgents: false });
			// A reused row still takes the ordinary SSH path with hosting switched off.
			expect(hostedTargetOf(reused)).toBeUndefined();
			expect(await interruptHostedTurn(reused, 'tab')).toBeUndefined();
			expect(act).toHaveBeenCalledTimes(2);
		} finally {
			window.maestro.federation = api;
		}
	});

	it('keeps restored rows through stale and offline reports and removes them after a fresh deletion', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		const reconnect = vi.fn().mockResolvedValue({ ok: true });
		const previousApi = window.maestro.federation;
		window.maestro.federation = { ...previousApi, reconnect };
		try {
			ready();
			hydrate(report('ssh-restart', [agent('a1')]));
			expect(linkFederationStation('ssh-restart')).toBe(true);
			await Promise.resolve();
			const [saved] = JSON.parse(JSON.stringify(rows())) as Session[];
			stop();
			stopFollowing();
			resetStores(usePeerMirrorStore, useSessionStore, useFederationStationStore);

			// A new window reads both the saved local link and the saved session row.
			stopFollowing = followFederationStationLinks();
			stop = startFederationStationSync();
			ready([saved]);
			await Promise.resolve();
			expect(useFederationStationStore.getState().links).toEqual([
				{
					remoteId: 'ssh-restart',
					name: 'Same station label',
					linked: true,
					peerId: 'ssh-restart',
					collapsed: false,
				},
			]);
			const empty = report('ssh-restart', []);
			hydrate({ ...empty, connection: 'lost' });
			await Promise.resolve();
			expect(rows()).toEqual([saved]);
			hydrate({ ...empty, reportedSinceLink: false });
			await Promise.resolve();
			expect(rows()).toEqual([saved]);
			await vi.advanceTimersByTimeAsync(HOST_REPORT_REQUEST_MS);
			expect(reconnect).toHaveBeenCalledWith('ssh-restart');

			hydrate(empty);
			await Promise.resolve();
			expect(rows()).toEqual([]);
		} finally {
			window.maestro.federation = previousApi;
		}
	});

	it('waits for the real station to report before pulling or pushing settings after a label is reused', async () => {
		vi.useFakeTimers();
		resetStores(useHostedAgentSettingsStore);
		const api = window.maestro.federation;
		const act = vi.fn().mockResolvedValue({ ok: true, result: { kind: 'update-agent' } });
		window.maestro.federation = { ...api, act };
		const stored = { ...agent('existing'), nudgeMessage: 'original', customModel: 'base' };
		const original = report('ssh-build', [stored], 'old-label');
		hydrate(original);
		expect(linkFederationStation(original.remoteId)).toBe(true);
		ready([
			createMockSession({
				...stored,
				id: 'reused',
				liftedTo: { peer: original.peerId, agentId: stored.id, at: 1 },
				sessionSshRemoteConfig: { enabled: true, remoteId: original.remoteId },
			}),
		]);
		const stopSettings = startLiftedAgentSettingsSync();
		try {
			await vi.advanceTimersByTimeAsync(300);
			const replacement = report(
				'ssh-other',
				[{ ...stored, nudgeMessage: 'other host' }],
				original.peerId
			);
			const renamed = report('ssh-build', [{ ...stored, nudgeMessage: 'real host' }], 'new-label');
			hydrate(replacement);
			useSessionStore
				.getState()
				.setSessions((sessions) =>
					sessions.map((session) => ({ ...session, customModel: 'edited here' }))
				);
			await vi.advanceTimersByTimeAsync(300);
			expect(rows()[0].liftedTo?.peer).toBe(original.peerId);
			expect.soft(rows()[0].nudgeMessage).toBe('original');
			expect.soft(act).not.toHaveBeenCalled();

			hydrate(replacement, { ...renamed, reportedSinceLink: false });
			await vi.advanceTimersByTimeAsync(300);
			expect(rows()[0].liftedTo?.peer).toBe(original.peerId);
			expect(rows()[0].nudgeMessage).toBe('original');
			expect(act).not.toHaveBeenCalled();

			hydrate(replacement, renamed);
			await vi.advanceTimersByTimeAsync(300);
			expect(rows()[0].liftedTo?.peer).toBe(renamed.peerId);
			expect(rows()[0].nudgeMessage).toBe('real host');
			expect(act.mock.calls).toEqual([
				[
					{ remoteId: original.remoteId },
					stored.id,
					{ kind: 'update-agent', patch: { model: 'edited here' } },
				],
			]);
		} finally {
			stopSettings();
			window.maestro.federation = api;
		}
	});

	it('keeps a legacy row under its station after a peer rename if its saved label is unclaimed', () => {
		const saved = createMockSession({
			id: 'reused',
			liftedTo: { peer: 'old-label', agentId: 'existing', at: 1 },
			sessionSshRemoteConfig: { enabled: false, remoteId: 'ssh-build' },
		});
		const links = [{ remoteId: 'ssh-build', name: 'Build', peerId: 'old-label', linked: true }];
		const renamed = report('ssh-build', [], 'new-label');
		const other = report('ssh-other', [], 'old-label');
		const groupOf = (peers: MirroredPeer[]) =>
			projectStationSidebar([saved], [], links, peers, true, false).sessions[0].groupId;
		expect(groupOf([renamed])).toBe('federation-station:ssh-build');
		expect(groupOf([renamed, other])).toBe(saved.groupId);
	});

	it('keeps an approved settings resolution with its original station until its report is current', async () => {
		vi.useFakeTimers();
		resetStores(useHostedAgentSettingsStore);
		const api = window.maestro.federation;
		const act = vi.fn().mockResolvedValue({ ok: true, result: { kind: 'update-agent' } });
		window.maestro.federation = { ...api, act };
		const originalAgent = { ...agent('shared-id'), nudgeMessage: 'base' };
		const first = report('ssh-first', [originalAgent], 'old-label');
		const second = report('ssh-second', [originalAgent], 'other-label');
		const pointer = (peer: MirroredPeer) =>
			createMockSession({
				...originalAgent,
				id: peer.remoteId,
				liftedTo: { peer: peer.peerId, agentId: originalAgent.id, at: 1 },
				sessionSshRemoteConfig: { enabled: true, remoteId: peer.remoteId },
			});
		ready([pointer(first), pointer(second)]);
		hydrate(first, second);
		expect(linkFederationStation(first.remoteId)).toBe(true);
		expect(linkFederationStation(second.remoteId)).toBe(true);
		const stopSettings = startLiftedAgentSettingsSync();
		try {
			await vi.advanceTimersByTimeAsync(300);
			const firstChanged = report(
				first.remoteId,
				[{ ...originalAgent, nudgeMessage: 'first host edit' }],
				first.peerId
			);
			useSessionStore
				.getState()
				.setSessions((rows) =>
					rows.map((row) =>
						row.id === first.remoteId ? { ...row, nudgeMessage: 'first local edit' } : row
					)
				);
			hydrate(firstChanged, second);
			await vi.advanceTimersByTimeAsync(300);
			const [key, conflictSet] = Object.entries(
				useHostedAgentSettingsStore.getState().conflicts
			)[0];
			const [conflict] = conflictSet.conflicts;
			expect(conflict).toMatchObject({ local: 'first local edit', host: 'first host edit' });
			const approved = 'merge approved for first station';
			useHostedAgentSettingsStore
				.getState()
				.resolve(key, conflict.id, { take: 'value', value: approved });
			hydrate(
				report(
					second.remoteId,
					[{ ...originalAgent, nudgeMessage: 'second host edit' }],
					first.peerId
				),
				{ ...firstChanged, peerId: 'new-label', reportedSinceLink: false }
			);
			await vi.advanceTimersByTimeAsync(300);
			expect.soft(act).not.toHaveBeenCalled();
			expect
				.soft(rows().find((row) => row.id === second.remoteId)?.nudgeMessage)
				.toBe('second host edit');
			expect
				.soft(rows().find((row) => row.id === first.remoteId)?.nudgeMessage)
				.toBe('first local edit');
			expect.soft(useHostedAgentSettingsStore.getState().resolutions[key]?.[conflict.id]).toEqual({
				take: 'value',
				value: approved,
			});

			hydrate(second, { ...firstChanged, peerId: 'new-label' });
			await vi.advanceTimersByTimeAsync(600);
			expect(act.mock.calls).toEqual([
				[
					{ remoteId: first.remoteId },
					originalAgent.id,
					{ kind: 'update-agent', patch: { nudgeMessage: approved } },
				],
			]);
			expect(rows().find((row) => row.id === first.remoteId)?.nudgeMessage).toBe(approved);
			expect(useHostedAgentSettingsStore.getState().resolutions[key]).toBeUndefined();
		} finally {
			stopSettings();
			window.maestro.federation = api;
		}
	});

	it('drains a queued station edit and its approval only through the keyed remote', async () => {
		vi.useFakeTimers();
		resetStores(useHostedAgentSettingsStore);
		stop();
		ready();
		const host = { ...agent('shared-id'), nudgeMessage: 'host edit' };
		const station = report('ssh-first', [host], 'old-label');
		hydrate(station);
		expect(linkFederationStation(station.remoteId)).toBe(true);
		const store = useHostedAgentSettingsStore.getState();
		const target = 'station/ssh-first/shared-id';
		store.setPending(target, {
			values: { nudgeMessage: 'queued edit' },
			base: { nudgeMessage: 'base' },
			envKeys: [],
		});
		const api = window.maestro.federation;
		const act = vi.fn().mockResolvedValue({
			ok: true,
			result: { kind: 'update-agent' },
		});
		window.maestro.federation = { ...api, act };
		const stopSettings = startLiftedAgentSettingsSync();
		try {
			await vi.advanceTimersByTimeAsync(300);
			expect(useHostedAgentSettingsStore.getState().conflicts[target]?.conflicts).toEqual([
				expect.objectContaining({ id: 'nudgeMessage', local: 'queued edit', host: 'host edit' }),
			]);
			store.resolve(target, 'nudgeMessage', { take: 'local' });

			const renamed = { ...station, peerId: 'new-label' };
			const other = report('ssh-second', [host], station.peerId);
			hydrate(other, { ...renamed, reportedSinceLink: false });
			await vi.advanceTimersByTimeAsync(300);
			expect(act).not.toHaveBeenCalled();
			expect(useHostedAgentSettingsStore.getState().pending[target]).toBeDefined();
			expect(useHostedAgentSettingsStore.getState().resolutions[target]).toBeDefined();

			hydrate(other, renamed);
			await vi.advanceTimersByTimeAsync(600);
			expect(act.mock.calls).toEqual([
				[
					{ remoteId: station.remoteId },
					host.id,
					{ kind: 'update-agent', patch: { nudgeMessage: 'queued edit' } },
				],
			]);
			expect(useHostedAgentSettingsStore.getState().pending[target]).toBeUndefined();
			expect(useHostedAgentSettingsStore.getState().resolutions[target]).toBeUndefined();
		} finally {
			stopSettings();
			store.setPending(target, null);
			window.maestro.federation = api;
		}
	});

	it('reuses and routes an unbound legacy row after an unclaimed station label changes', async () => {
		const hostAgent = { ...agent('existing'), aiTabs: [{ id: 'tab' }] };
		const oldReport = report('ssh-build', [hostAgent], 'old-label');
		const legacy = createMockSession({
			id: 'reused',
			aiTabs: [createMockAITab({ id: 'tab' })],
			activeTabId: 'tab',
			liftedTo: { peer: 'old-label', agentId: 'existing', at: 1 },
			sessionSshRemoteConfig: { enabled: false, remoteId: 'ssh-build' },
		});
		hydrate(oldReport);
		expect(linkFederationStation(oldReport.remoteId)).toBe(true);
		const renamed = report('ssh-build', oldReport.agents, 'new-label');
		hydrate(renamed);
		ready([legacy]);
		await Promise.resolve();
		const shown = projectStationSidebar(
			rows(),
			[],
			useFederationStationStore.getState().links,
			[renamed],
			true,
			false
		).sessions;
		expect(shown.map((row) => [row.id, row.groupId])).toEqual([
			[legacy.id, 'federation-station:ssh-build'],
		]);
		expect.soft(rows().map((row) => row.id)).toEqual([legacy.id]);
		expect.soft(hostedTargetOf(shown[0])).toMatchObject({
			peerId: 'new-label',
			agent: { id: 'existing' },
			address: { remoteId: oldReport.remoteId },
		});
		const api = window.maestro.federation;
		const act = vi
			.fn()
			.mockResolvedValueOnce({ ok: true, result: { kind: 'send', receipt: { status: 'started' } } })
			.mockResolvedValueOnce({ ok: true, result: { kind: 'interrupt' } });
		window.maestro.federation = { ...api, act };
		try {
			hydrate(
				report('ssh-other', [hostAgent], 'old-label'),
				report('ssh-build', [hostAgent], 'third-label')
			);
			await Promise.resolve();
			expect(rows().map((row) => row.id)).toEqual([legacy.id]);
			const [row] = rows();
			expect(await sendHostedTurn(row, 'tab', 'hello', [])).toEqual({ status: 'started' });
			expect(await interruptHostedTurn(row, 'tab')).toEqual({ notStoppedTabIds: [] });
			expect(act.mock.calls).toEqual([
				[
					{ remoteId: oldReport.remoteId },
					hostAgent.id,
					expect.objectContaining({ kind: 'send', tabId: 'tab' }),
				],
				[{ remoteId: oldReport.remoteId }, hostAgent.id, { kind: 'interrupt', tabId: 'tab' }],
			]);
		} finally {
			window.maestro.federation = api;
		}
	});

	it('holds an unbound row outside the station when two remotes claim its saved label', async () => {
		const hostAgent = { ...agent('existing'), aiTabs: [{ id: 'tab' }] };
		const station = report('ssh-build', [hostAgent], 'old-label');
		const legacy = createMockSession({
			id: 'reused',
			groupId: 'original-group',
			liftedTo: { peer: 'old-label', agentId: hostAgent.id, at: 1 },
			aiTabs: [createMockAITab({ id: 'tab' })],
		});
		hydrate(station);
		expect(linkFederationStation(station.remoteId)).toBe(true);
		const renamed = { ...station, peerId: 'new-label' };
		const other = report('ssh-other', [hostAgent], station.peerId);
		hydrate(renamed, other);
		ready([legacy]);
		await Promise.resolve();
		const shown = projectStationSidebar(
			rows(),
			[],
			useFederationStationStore.getState().links,
			[renamed, other],
			true,
			false
		).sessions;
		expect(shown.find((row) => row.id === legacy.id)).toBe(legacy);
		expect(rows().filter((row) => row.liftedTo?.stationRemoteId === station.remoteId)).toHaveLength(
			1
		);
		const api = window.maestro.federation;
		const act = vi.fn();
		window.maestro.federation = { ...api, act };
		try {
			expect(await sendHostedTurn(legacy, 'tab', 'hello', [])).toBeNull();
			expect(await interruptHostedTurn(legacy, 'tab')).toBeUndefined();
			expect(act).not.toHaveBeenCalled();
		} finally {
			window.maestro.federation = api;
		}

		hydrate(renamed);
		await Promise.resolve();
		expect(rows()).toEqual([
			expect.objectContaining({
				id: legacy.id,
				liftedTo: { ...legacy.liftedTo, peer: renamed.peerId, hostRemoteId: station.remoteId },
			}),
		]);
	});

	it('lets CLI requests read and change the same station links as the Left Bar', async () => {
		const peer = report('ssh-cli', [agent('a1')], 'box');
		ready();
		hydrate(peer);
		expect(
			await answerFederationStationRequest({ action: 'link-station', remoteId: 'box' })
		).toMatchObject({
			success: false,
		});
		expect(
			await answerFederationStationRequest({ action: 'link-station', remoteId: peer.remoteId })
		).toMatchObject({ success: true, stations: [{ remoteId: peer.remoteId, peerId: 'box' }] });
		await Promise.resolve();
		expect(rows()).toHaveLength(1);

		expect(setFederationStationCollapsed(peer.remoteId, true)).toBe(true);
		expect((await answerFederationStationRequest({ action: 'stations' })).stations).toMatchObject([
			{ collapsed: true },
		]);
		useSettingsStore.setState({ federationHostedAgents: false });
		usePeerMirrorStore.getState().reset();
		expect(
			(await answerFederationStationRequest({ action: 'expand-station', remoteId: peer.remoteId }))
				.stations
		).toMatchObject([{ collapsed: false, connection: 'federation-off' }]);
		expect(
			await answerFederationStationRequest({ action: 'unlink-station', remoteId: peer.remoteId })
		).toEqual({ success: true, stations: [] });
		await Promise.resolve();
		expect(rows()).toEqual([]);
	});

	it('restores a station’s collapsed state independently of the session store', async () => {
		const peer = report('ssh-collapse', []);
		hydrate(peer);
		ready();
		expect(linkFederationStation(peer.remoteId)).toBe(true);
		expect(setFederationStationCollapsed(peer.remoteId, true)).toBe(true);
		stopFollowing();
		useFederationStationStore.setState({ links: [] });
		stopFollowing = followFederationStationLinks();
		expect(useFederationStationStore.getState().links[0]).toMatchObject({
			remoteId: peer.remoteId,
			collapsed: true,
		});
		await Promise.resolve();
		expect(flush).not.toHaveBeenCalled();
	});

	it('follows additions and removals after a linked empty station reports its roster', async () => {
		const peer = report('ssh-empty', []);
		const mirror = usePeerMirrorStore.getState();
		ready();
		hydrate(peer);
		expect(linkFederationStation(peer.remoteId)).toBe(true);
		await Promise.resolve();
		expect(rows()).toEqual([]);
		expect(flush).not.toHaveBeenCalled();

		mirror.applyPush({
			peerId: peer.peerId,
			event: { type: 'agent.updated', agent: agent('new') },
		});
		await Promise.resolve();
		const [fresh] = rows();
		expect(fresh.liftedTo).toMatchObject({ stationRemoteId: peer.remoteId, agentId: 'new' });
		useSessionStore.getState().setActiveSessionId(fresh.id);

		mirror.applyPush({ peerId: peer.peerId, event: { type: 'agent.removed', agentId: 'new' } });
		await Promise.resolve();
		expect(rows()).toEqual([]);
		expect(useSessionStore.getState().activeSessionId).toBe('');
		expect(flush).toHaveBeenLastCalledWith([]);
	});

	it('keeps the existing local row when a move to the host finishes after the roster changed', async () => {
		const moving = createMockSession({ id: 'moving', groupId: 'original-group' });
		const peer = report('ssh-move', [agent('moved')]);
		ready([moving]);
		hydrate(peer);
		expect(linkFederationStation(peer.remoteId)).toBe(true);
		await Promise.resolve();
		expect(rows()).toHaveLength(2);

		useSessionStore.getState().updateSession(moving.id, {
			liftedTo: { peer: peer.peerId, agentId: 'moved', at: 1 },
			sessionSshRemoteConfig: { enabled: true, remoteId: peer.remoteId },
		});
		await Promise.resolve();
		expect(rows()).toEqual([expect.objectContaining({ id: moving.id, groupId: moving.groupId })]);
	});

	it('unlinks offline, removes only its generated rows and finishes a pending unlink after restart', async () => {
		const firstHost = report('ssh-first', [agent('moved'), agent('generated')]);
		const otherHost = report('ssh-other', [agent('generated')]);
		const legacy = createMockSession({
			id: 'moved-local',
			groupId: 'original-group',
			liftedTo: { peer: firstHost.peerId, agentId: 'moved', at: 1 },
		});
		ready([legacy]);
		hydrate(firstHost, otherHost);
		expect(linkFederationStation(firstHost.remoteId)).toBe(true);
		expect(linkFederationStation(otherHost.remoteId)).toBe(true);
		await Promise.resolve();
		const [reused, removed, kept] = rows();
		expect(reused).toEqual({
			...legacy,
			liftedTo: { ...legacy.liftedTo, hostRemoteId: firstHost.remoteId },
		});
		useSessionStore.getState().setActiveSessionId(removed.id);
		usePeerMirrorStore.getState().reset();
		useSettingsStore.setState({ federationHostedAgents: false });

		// The link write lands, then the app closes before the session write.
		stop();
		expect(unlinkFederationStation(firstHost.remoteId)).toBe(true);
		expect(rows()).toEqual([reused, removed, kept]);
		stopFollowing();
		resetStores(useFederationStationStore);
		stopFollowing = followFederationStationLinks();
		stop = startFederationStationSync();
		await Promise.resolve();

		expect(rows()).toEqual([reused, kept]);
		expect(rows()[0]).toBe(reused);
		expect(useSessionStore.getState().activeSessionId).toBe(legacy.id);
		expect(flush).toHaveBeenLastCalledWith([reused, kept]);
		expect(window.maestro.stats.recordSessionClosed).toHaveBeenCalledWith(
			removed.id,
			expect.any(Number)
		);
		expect(window.maestro.shell.trashItem).not.toHaveBeenCalled();
	});

	it('shows each side of a reciprocal link once, even if a report includes hosted rows', async () => {
		for (const [own, remote] of [
			['a', 'b'],
			['b', 'a'],
		]) {
			const local = createMockSession({ id: own, name: 'Same label' });
			ready([local]);
			hydrate(
				report(remote, [
					agent(remote),
					agent('foreign-station-pointer', {
						peer: own,
						agentId: own,
						at: 1,
						stationRemoteId: own,
					}),
					agent('foreign-individual-pointer', { peer: own, agentId: own, at: 1 }),
				])
			);
			expect(linkFederationStation(remote)).toBe(true);
			await Promise.resolve();
			expect(rows()).toHaveLength(2);
			expect(rows()[0]).toBe(local);
			expect(rows()[1].liftedTo?.agentId).toBe(remote);
		}
	});
});
