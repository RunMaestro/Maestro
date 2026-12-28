// Covers the get_leaderboard_standing WebSocket command behind `maestro-cli
// leaderboard-standing`: it hands the stored registration to the same read About
// Maestro's strip uses, and echoes the request id so the CLI can match the reply.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { WebSocket } from 'ws';

const mocks = vi.hoisted(() => ({
	readLeaderboardStanding: vi.fn(),
	registration: { email: 'me@example.com', authToken: 'token', emailConfirmed: true },
}));

vi.mock('electron', () => ({
	app: { getVersion: () => '9.9.9', getAppPath: () => '/repo', getPath: () => '/tmp' },
}));

vi.mock('../../../../main/plugins/plugin-manager-singleton', () => ({
	getPluginManager: () => null,
}));

vi.mock('../../../../main/stores', () => ({
	getSettingsStore: () => ({
		get: (key: string) => (key === 'leaderboardRegistration' ? mocks.registration : undefined),
	}),
}));

vi.mock('../../../../main/leaderboard/standing', () => ({
	readLeaderboardStanding: mocks.readLeaderboardStanding,
}));

import { WebSocketMessageHandler } from '../../../../main/web-server/handlers/messageHandlers';
import type { WebClient } from '../../../../main/web-server/handlers/messageHandlers';

function createMockClient(): WebClient {
	return {
		socket: { readyState: WebSocket.OPEN, send: vi.fn() } as unknown as WebClient['socket'],
		id: 'client-1',
		connectedAt: 0,
	};
}

function lastResponse(client: WebClient) {
	const calls = (client.socket.send as ReturnType<typeof vi.fn>).mock.calls;
	return JSON.parse(calls[calls.length - 1][0]);
}

describe('get_leaderboard_standing handler', () => {
	beforeEach(() => {
		mocks.readLeaderboardStanding.mockReset();
	});

	it('reads the standing for the stored registration and echoes the request id', async () => {
		const reply = { success: false, reason: 'not-found', error: 'No leaderboard entry yet' };
		mocks.readLeaderboardStanding.mockResolvedValue(reply);

		const client = createMockClient();
		new WebSocketMessageHandler().handleMessage(client, {
			type: 'get_leaderboard_standing',
			requestId: 'r1',
		});

		await vi.waitFor(() => expect(client.socket.send).toHaveBeenCalled(), { interval: 5 });
		expect(mocks.readLeaderboardStanding).toHaveBeenCalledWith({
			registration: mocks.registration,
			userAgent: 'Maestro/9.9.9',
		});
		const response = lastResponse(client);
		expect(response.type).toBe('leaderboard_standing');
		expect(response.requestId).toBe('r1');
		expect(response.data).toEqual(reply);
	});
});
