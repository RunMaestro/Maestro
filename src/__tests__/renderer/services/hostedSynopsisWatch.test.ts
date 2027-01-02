/**
 * @file hostedSynopsisWatch.test.ts
 * @description The window that sent a hosted turn reads the host's History until the turn's
 * synopsis is saved there. While the link is down it must not ask, and must not give up either.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { watchHostedTurnSynopsis } from '../../../renderer/services/historyEntryToast';
import { usePeerMirrorStore } from '../../../renderer/stores/peerMirrorStore';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import type { PeerMirrorConnection } from '../../../shared/maestro-lib/client/peer-mirror';
import {
	createMirroredPeer,
	replacePeerAgents,
	setPeerConnection,
} from '../../../shared/maestro-lib/client/peer-mirror';
import { createModeSession, resetStores } from '../../helpers';
import { createMockAITab } from '../../helpers/mockTab';

const toastMock = vi.hoisted(() => vi.fn());
vi.mock('../../../renderer/stores/notificationStore', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../renderer/stores/notificationStore')>()),
	notifyToast: toastMock,
}));

const historyPage = vi.fn();
const IDLE_MS = 20_000;

function link(connection: PeerMirrorConnection) {
	const { peer } = replacePeerAgents(
		createMirroredPeer({ peerId: 'box', remoteId: 'r1', name: 'Box' }),
		[
			{
				id: 'h1',
				name: 'Docs',
				toolType: 'claude-code',
				activeTabId: 't1',
				aiTabs: [{ id: 't1', name: 'Main', agentSessionId: 's1', state: 'idle' }],
			},
		],
		[],
		1
	);
	usePeerMirrorStore.setState({
		enabled: true,
		order: ['box'],
		peers: { box: setPeerConnection(peer, connection).peer },
	});
}

describe('the synopsis watch of a hosted turn', () => {
	let stop: () => void = () => undefined;

	beforeEach(() => {
		vi.useFakeTimers();
		resetStores(usePeerMirrorStore, useSessionStore);
		toastMock.mockReset();
		historyPage.mockReset().mockResolvedValue({ entries: [] });
		(window.maestro as unknown as Record<string, unknown>).federation = { historyPage };
		const session = createModeSession('hosted', {
			id: 'row',
			name: 'Docs',
			activeTabId: 't1',
			aiTabs: [createMockAITab({ id: 't1', agentSessionId: 's1' })],
		});
		useSessionStore.setState({ sessions: [session], activeSessionId: 'row' });
	});

	afterEach(() => {
		stop();
		vi.useRealTimers();
	});

	it('asks nothing while the link is down', async () => {
		link('connected');
		stop = watchHostedTurnSynopsis('row', { peerId: 'box', agentId: 'h1' }, 't1', {
			idleMs: IDLE_MS,
		});
		await vi.advanceTimersByTimeAsync(6_000);
		const asked = historyPage.mock.calls.length;
		expect(asked).toBeGreaterThan(0);

		link('lost');
		await vi.advanceTimersByTimeAsync(IDLE_MS / 2);
		expect(historyPage).toHaveBeenCalledTimes(asked);
	});

	it('still raises the toast after an outage longer than its idle limit', async () => {
		link('connected');
		stop = watchHostedTurnSynopsis('row', { peerId: 'box', agentId: 'h1' }, 't1', {
			idleMs: IDLE_MS,
		});
		await vi.advanceTimersByTimeAsync(6_000);
		link('lost');
		await vi.advanceTimersByTimeAsync(IDLE_MS * 3);

		historyPage.mockResolvedValue({
			entries: [
				{
					id: 'e1',
					type: 'USER',
					timestamp: Date.now(),
					summary: 'Wrote the docs',
					agentSessionId: 's1',
				},
			],
		});
		link('connected');
		await vi.advanceTimersByTimeAsync(10_000);
		expect(toastMock).toHaveBeenCalledOnce();
		expect(JSON.stringify(toastMock.mock.calls[0])).toContain('Wrote the docs');
	});
});
