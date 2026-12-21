import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	answerFederationStationRequest,
	followFederationStationLinks,
	linkFederationStation,
	linkFederationStationAsync,
	refreshFederationStationLinks,
	setFederationStationCollapsed,
	stationGroupCollapsed,
	stationGroupId,
	unlinkFederationStation,
	unlinkFederationStationAsync,
	useFederationStationStore,
	type LinkedStationRecord,
} from '../../../renderer/services/federationStations';
import { usePeerMirrorStore } from '../../../renderer/stores/peerMirrorStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import {
	createMirroredPeer,
	replacePeerAgents,
	type MirroredPeer,
} from '../../../shared/maestro-lib/client/peer-mirror';
import { resetStores } from '../../helpers';

function connectedPeer(remoteId: string, name: string, peerId = remoteId): MirroredPeer {
	const peer = createMirroredPeer({
		peerId,
		remoteId,
		name,
		transport: remoteId.startsWith('paired:') ? 'paired' : 'ssh',
		transportKind: remoteId.startsWith('paired:') ? 'tailscale' : 'ssh',
	});
	return { ...replacePeerAgents(peer, [], [], 1).peer, connection: 'connected' };
}

async function flushMicrotasks(): Promise<void> {
	for (let i = 0; i < 6; i++) {
		await Promise.resolve();
	}
}

describe('federationStations main-process sync', () => {
	let previousApi: typeof window.maestro.federation;
	let mainRecords: LinkedStationRecord[];
	let changeListeners: Set<(links: LinkedStationRecord[]) => void>;
	let stationsMock: ReturnType<typeof vi.fn>;
	let linkStationMock: ReturnType<typeof vi.fn>;
	let unlinkStationMock: ReturnType<typeof vi.fn>;
	let migrateStationsMock: ReturnType<typeof vi.fn>;
	let onStationsChangedMock: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		resetStores(usePeerMirrorStore, useSettingsStore, useFederationStationStore);
		useSettingsStore.setState({ federationHostedAgents: true });
		window.localStorage.clear();

		previousApi = window.maestro.federation;
		mainRecords = [];
		changeListeners = new Set();

		const broadcast = () => {
			const snapshot = mainRecords.map((item) => ({ ...item }));
			for (const listener of changeListeners) listener(snapshot);
		};

		stationsMock = vi.fn(async () => mainRecords.map((item) => ({ ...item })));
		linkStationMock = vi.fn(async (input: { remoteId: string; name: string; peerId?: string }) => {
			const next: LinkedStationRecord = {
				remoteId: input.remoteId,
				name: input.name,
				...(input.peerId !== undefined ? { peerId: input.peerId } : {}),
				linked: true,
			};
			const idx = mainRecords.findIndex((item) => item.remoteId === input.remoteId);
			mainRecords =
				idx >= 0
					? [...mainRecords.slice(0, idx), next, ...mainRecords.slice(idx + 1)]
					: [...mainRecords, next];
			broadcast();
			return mainRecords.map((item) => ({ ...item }));
		});
		unlinkStationMock = vi.fn(async (remoteId: string) => {
			const idx = mainRecords.findIndex((item) => item.remoteId === remoteId);
			const existing = idx >= 0 ? mainRecords[idx] : undefined;
			const next: LinkedStationRecord = {
				remoteId,
				name: existing?.name ?? remoteId,
				...(existing?.peerId !== undefined ? { peerId: existing.peerId } : {}),
				linked: false,
			};
			mainRecords =
				idx >= 0
					? [...mainRecords.slice(0, idx), next, ...mainRecords.slice(idx + 1)]
					: [...mainRecords, next];
			broadcast();
			return mainRecords.map((item) => ({ ...item }));
		});
		migrateStationsMock = vi.fn(async (records: LinkedStationRecord[]) => {
			const existingIds = new Set(mainRecords.map((item) => item.remoteId));
			for (const record of records) {
				if (!existingIds.has(record.remoteId)) {
					existingIds.add(record.remoteId);
					mainRecords.push({ ...record });
				}
			}
			return mainRecords.map((item) => ({ ...item }));
		});
		onStationsChangedMock = vi.fn((handler: (links: LinkedStationRecord[]) => void) => {
			changeListeners.add(handler);
			return () => {
				changeListeners.delete(handler);
			};
		});

		window.maestro.federation = {
			...previousApi,
			stations: stationsMock,
			linkStation: linkStationMock,
			unlinkStation: unlinkStationMock,
			migrateStations: migrateStationsMock,
			onStationsChanged: onStationsChangedMock,
		} as typeof window.maestro.federation;
	});

	afterEach(() => {
		window.maestro.federation = previousApi;
		window.localStorage.clear();
		vi.restoreAllMocks();
	});

	it('loads main-process station links and merges per-client collapsed preferences', async () => {
		mainRecords = [
			{ remoteId: 'ssh-alpha', name: 'Alpha', peerId: 'alpha', linked: true },
			{ remoteId: 'paired:mac-mini', name: 'Mac Mini', peerId: 'mac-mini', linked: true },
		];
		window.localStorage.setItem('maestro.federation.station.collapsed:paired:mac-mini', 'true');

		const stop = followFederationStationLinks();
		await flushMicrotasks();

		expect(migrateStationsMock).not.toHaveBeenCalled();
		expect(stationsMock).toHaveBeenCalledTimes(1);
		expect(useFederationStationStore.getState().links).toEqual([
			{ remoteId: 'ssh-alpha', name: 'Alpha', peerId: 'alpha', linked: true, collapsed: false },
			{
				remoteId: 'paired:mac-mini',
				name: 'Mac Mini',
				peerId: 'mac-mini',
				linked: true,
				collapsed: true,
			},
		]);

		stop();
	});

	it('answers subgroup collapse and expansion using the same local preference as the station tree', async () => {
		const remoteId = 'ssh-alpha';
		mainRecords = [{ remoteId, name: 'Alpha', linked: true }];
		const groups = [
			{ id: 'parent', name: 'Work', collapsed: true },
			{ id: 'child', name: 'Research', parentGroupId: 'parent' },
		];
		usePeerMirrorStore.getState().hydrate([{ ...connectedPeer(remoteId, 'Alpha'), groups }]);
		await refreshFederationStationLinks();

		const request = { remoteId, group: 'child' };
		const collapsed = await answerFederationStationRequest({
			...request,
			action: 'collapse-station',
		});
		expect(collapsed).toMatchObject({
			success: true,
			stations: [
				{
					remoteId,
					collapsed: false,
					groups: [
						{ id: 'parent', name: 'Work', collapsed: false },
						{ id: 'child', name: 'Research', parentGroupId: 'parent', collapsed: true },
					],
				},
			],
		});
		expect(stationGroupCollapsed(stationGroupId(remoteId, 'child'))).toBe(true);
		const expanded = await answerFederationStationRequest({ ...request, action: 'expand-station' });
		expect(expanded.stations?.[0].groups?.[1].collapsed).toBe(false);
		expect(stationGroupCollapsed(stationGroupId(remoteId, 'child'))).toBe(false);
		expect(
			await answerFederationStationRequest({
				...request,
				action: 'collapse-station',
				group: 'missing',
			})
		).toMatchObject({ success: false });
	});

	it('settles a subgroup collapse request against storage before a sibling window event arrives', async () => {
		const remoteId = 'ssh-alpha';
		const group = { id: 'group', name: 'Work' };
		const groupId = stationGroupId(remoteId, group.id);
		const key = 'maestro.federation.station.group.collapsed:' + groupId;
		mainRecords = [{ remoteId, name: 'Alpha', linked: true }];
		usePeerMirrorStore
			.getState()
			.hydrate([{ ...connectedPeer(remoteId, 'Alpha'), groups: [group] }]);
		window.localStorage.setItem(key, 'true');
		const stop = followFederationStationLinks();
		try {
			await flushMicrotasks();
			const request = { remoteId, group: group.id };
			expect(stationGroupCollapsed(groupId)).toBe(true);

			// Simulate a sibling's expansion write while its storage event is still queued.
			window.localStorage.setItem(key, 'false');
			expect(stationGroupCollapsed(groupId)).toBe(true);
			const reply = await answerFederationStationRequest({
				...request,
				action: 'collapse-station',
			});
			expect(reply.success).toBe(true);
			expect(window.localStorage.getItem(key)).toBe('true');

			// An old storage event must read the latest value rather than replay the old one.
			window.dispatchEvent(
				Object.assign(new Event('storage'), { key, oldValue: 'true', newValue: 'false' })
			);
			expect(stationGroupCollapsed(groupId)).toBe(true);

			// If storage already matches the request, repair the stale cache without a redundant write.
			window.localStorage.setItem(key, 'false');
			const write = vi.spyOn(window.localStorage, 'setItem');
			const expanded = await answerFederationStationRequest({
				...request,
				action: 'expand-station',
			});
			expect(expanded.success).toBe(true);
			expect(stationGroupCollapsed(groupId)).toBe(false);
			expect(write).not.toHaveBeenCalled();
		} finally {
			stop();
		}
	});

	it('performs idempotent one-time migration of legacy localStorage entries and preserves collapsed state', async () => {
		window.localStorage.setItem(
			'maestro.federation.station:ssh-legacy',
			JSON.stringify({ name: 'Legacy Box', peerId: 'legacy', linked: true, collapsed: true })
		);

		const stopFirst = followFederationStationLinks();
		await flushMicrotasks();

		expect(migrateStationsMock).toHaveBeenCalledTimes(1);
		expect(migrateStationsMock).toHaveBeenCalledWith([
			{ remoteId: 'ssh-legacy', name: 'Legacy Box', peerId: 'legacy', linked: true },
		]);
		expect(useFederationStationStore.getState().links).toEqual([
			{
				remoteId: 'ssh-legacy',
				name: 'Legacy Box',
				peerId: 'legacy',
				linked: true,
				collapsed: true,
			},
		]);
		// Legacy link key is removed once migrated; collapsed preference stays in localStorage.
		expect(window.localStorage.getItem('maestro.federation.station:ssh-legacy')).toBeNull();
		expect(window.localStorage.getItem('maestro.federation.station.collapsed:ssh-legacy')).toBe(
			'true'
		);
		stopFirst();

		// A second follow (new window / restart) does not re-migrate and still restores collapsed state.
		useFederationStationStore.setState({ links: [] });
		const stopSecond = followFederationStationLinks();
		await flushMicrotasks();

		expect(migrateStationsMock).toHaveBeenCalledTimes(1);
		expect(useFederationStationStore.getState().links).toEqual([
			{
				remoteId: 'ssh-legacy',
				name: 'Legacy Box',
				peerId: 'legacy',
				linked: true,
				collapsed: true,
			},
		]);
		stopSecond();
	});

	it('syncs onStationsChanged pushes across windows while preserving local collapsed flags', async () => {
		mainRecords = [{ remoteId: 'paired:studio', name: 'Studio', peerId: 'studio', linked: true }];
		const stop = followFederationStationLinks();
		await flushMicrotasks();

		expect(setFederationStationCollapsed('paired:studio', true)).toBe(true);
		expect(useFederationStationStore.getState().links[0].collapsed).toBe(true);

		// Simulate another window or web-desktop linking a second station via main process.
		for (const listener of changeListeners) {
			listener([
				{ remoteId: 'paired:studio', name: 'Studio', peerId: 'studio', linked: true },
				{ remoteId: 'ssh-build', name: 'Build Box', peerId: 'build', linked: true },
			]);
		}

		expect(useFederationStationStore.getState().links).toEqual([
			{
				remoteId: 'paired:studio',
				name: 'Studio',
				peerId: 'studio',
				linked: true,
				collapsed: true,
			},
			{
				remoteId: 'ssh-build',
				name: 'Build Box',
				peerId: 'build',
				linked: true,
				collapsed: false,
			},
		]);

		stop();
	});

	it('optimistically links and unlinks paired stations and persists to main IPC', async () => {
		const paired = connectedPeer('paired:office-mac', 'Office Mac', 'office-mac');
		usePeerMirrorStore.getState().hydrate([paired]);

		const stop = followFederationStationLinks();
		await flushMicrotasks();

		expect(linkFederationStation('paired:office-mac')).toBe(true);
		// Immediate optimistic update before IPC resolves
		expect(useFederationStationStore.getState().links).toEqual([
			{
				remoteId: 'paired:office-mac',
				name: 'Office Mac',
				peerId: 'office-mac',
				linked: true,
				collapsed: false,
			},
		]);

		await flushMicrotasks();
		expect(linkStationMock).toHaveBeenCalledWith({
			remoteId: 'paired:office-mac',
			name: 'Office Mac',
			peerId: 'office-mac',
		});

		expect(unlinkFederationStation('paired:office-mac')).toBe(true);
		expect(useFederationStationStore.getState().links[0].linked).toBe(false);

		await flushMicrotasks();
		expect(unlinkStationMock).toHaveBeenCalledWith('paired:office-mac');
		expect(mainRecords).toEqual([
			{
				remoteId: 'paired:office-mac',
				name: 'Office Mac',
				peerId: 'office-mac',
				linked: false,
			},
		]);

		stop();
	});

	it('reloads station links via refreshFederationStationLinks for reconnect recovery', async () => {
		mainRecords = [{ remoteId: 'paired:home', name: 'Home', peerId: 'home', linked: true }];
		window.localStorage.setItem('maestro.federation.station.collapsed:paired:home', 'true');

		await refreshFederationStationLinks();

		expect(stationsMock).toHaveBeenCalledTimes(1);
		expect(useFederationStationStore.getState().links).toEqual([
			{
				remoteId: 'paired:home',
				name: 'Home',
				peerId: 'home',
				linked: true,
				collapsed: true,
			},
		]);
	});

	it('rolls back optimistic link/unlink on persistence failure and allows immediate retry', async () => {
		const paired = connectedPeer('paired:office-mac', 'Office Mac', 'office-mac');
		usePeerMirrorStore.getState().hydrate([paired]);

		const stop = followFederationStationLinks();
		await flushMicrotasks();

		// 1. Link fails on first attempt -> returns false, rolls back optimistic store state.
		linkStationMock.mockRejectedValueOnce(new Error('disk full'));
		const failedLink = await answerFederationStationRequest({
			action: 'link-station',
			remoteId: 'paired:office-mac',
		});
		expect(failedLink.success).toBe(false);
		expect(useFederationStationStore.getState().links).toEqual([]);

		// 2. Immediate retry succeeds and persists.
		expect(await linkFederationStationAsync('paired:office-mac')).toBe(true);
		expect(useFederationStationStore.getState().links).toEqual([
			expect.objectContaining({ remoteId: 'paired:office-mac', linked: true }),
		]);

		// 3. Unlink fails on first attempt -> returns false, restores linked state so retry works.
		unlinkStationMock.mockRejectedValueOnce(new Error('disk full'));
		const failedUnlink = await answerFederationStationRequest({
			action: 'unlink-station',
			remoteId: 'paired:office-mac',
		});
		expect(failedUnlink.success).toBe(false);
		expect(useFederationStationStore.getState().links).toEqual([
			expect.objectContaining({ remoteId: 'paired:office-mac', linked: true }),
		]);

		// 4. Immediate unlink retry issues a fresh write and succeeds.
		expect(await unlinkFederationStationAsync('paired:office-mac')).toBe(true);
		expect(useFederationStationStore.getState().links).toEqual([
			expect.objectContaining({ remoteId: 'paired:office-mac', linked: false }),
		]);

		stop();
	});

	it('rolls back overlapping station link failures independently so each station can retry', async () => {
		const stationA = connectedPeer('paired:alpha', 'Alpha', 'alpha');
		const stationB = connectedPeer('paired:beta', 'Beta', 'beta');
		usePeerMirrorStore.getState().hydrate([stationA, stationB]);

		const stop = followFederationStationLinks();
		await flushMicrotasks();

		let rejectA!: (err: Error) => void;
		let rejectB!: (err: Error) => void;
		linkStationMock
			.mockImplementationOnce(
				() =>
					new Promise<LinkedStationRecord[]>((_resolve, reject) => {
						rejectA = reject;
					})
			)
			.mockImplementationOnce(
				() =>
					new Promise<LinkedStationRecord[]>((_resolve, reject) => {
						rejectB = reject;
					})
			);

		const pendingA = linkFederationStationAsync('paired:alpha');
		const pendingB = linkFederationStationAsync('paired:beta');

		// Both appear optimistically while in flight.
		expect(useFederationStationStore.getState().links.map((item) => item.remoteId)).toEqual([
			'paired:alpha',
			'paired:beta',
		]);

		// Both saves fail -> each station rolls back independently, leaving no unsaved links behind.
		rejectA(new Error('alpha disk full'));
		rejectB(new Error('beta disk full'));
		expect(await pendingA).toBe(false);
		expect(await pendingB).toBe(false);
		expect(useFederationStationStore.getState().links).toEqual([]);

		// Retrying station A issues a fresh IPC write and persists cleanly.
		expect(await linkFederationStationAsync('paired:alpha')).toBe(true);
		expect(linkStationMock).toHaveBeenCalledTimes(3);
		expect(useFederationStationStore.getState().links).toEqual([
			expect.objectContaining({ remoteId: 'paired:alpha', linked: true }),
		]);

		// Collapsing A and then attempting a failing link on B must preserve A's collapsed state.
		expect(setFederationStationCollapsed('paired:alpha', true)).toBe(true);
		linkStationMock.mockRejectedValueOnce(new Error('beta disk full'));
		expect(await linkFederationStationAsync('paired:beta')).toBe(false);
		expect(useFederationStationStore.getState().links).toEqual([
			expect.objectContaining({ remoteId: 'paired:alpha', linked: true, collapsed: true }),
		]);

		stop();
	});
});
