// Covers the account_command WebSocket message that backs `maestro-cli account`.
// The hop validates the request, refuses an agent that does not exist, and ALWAYS
// answers with the request id attached, since the CLI blocks on that reply.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { WebSocket } from 'ws';

vi.mock('../../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../../../../main/plugins/plugin-manager-singleton', () => ({
	getPluginManager: () => null,
	getActivePluginManager: () => null,
	isPluginsFeatureEnabled: () => false,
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

function lastResponse(client: WebClient): Record<string, unknown> {
	const calls = (client.socket.send as ReturnType<typeof vi.fn>).mock.calls;
	return JSON.parse(calls[calls.length - 1][0] as string);
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('account_command handler', () => {
	let handler: WebSocketMessageHandler;
	let client: WebClient;
	let accountCommand: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		handler = new WebSocketMessageHandler();
		client = createMockClient();
		accountCommand = vi.fn().mockResolvedValue({ success: true, accounts: [] });
		handler.setCallbacks({
			accountCommand,
			getSessionDetail: vi.fn(() => ({ id: 'session-1' })),
		} as never);
	});

	it('forwards a valid switch and echoes the request id', async () => {
		handler.handleMessage(client, {
			type: 'account_command',
			requestId: 'req-1',
			action: 'switch',
			sessionId: 'session-1',
			targetAccountKey: '/h/.claude-work',
		});
		await flush();

		expect(accountCommand).toHaveBeenCalledWith({
			action: 'switch',
			sessionId: 'session-1',
			targetAccountKey: '/h/.claude-work',
		});
		expect(lastResponse(client)).toMatchObject({
			type: 'account_command_result',
			success: true,
			requestId: 'req-1',
		});
	});

	it('rejects a switch with no target without calling the renderer', async () => {
		handler.handleMessage(client, {
			type: 'account_command',
			requestId: 'req-2',
			action: 'switch',
			sessionId: 'session-1',
		});
		await flush();

		expect(accountCommand).not.toHaveBeenCalled();
		expect(lastResponse(client)).toMatchObject({ success: false, requestId: 'req-2' });
	});

	it('refuses an unknown agent', async () => {
		handler.setCallbacks({
			accountCommand,
			getSessionDetail: vi.fn(() => undefined),
		} as never);
		handler.handleMessage(client, {
			type: 'account_command',
			requestId: 'req-3',
			action: 'list',
			sessionId: 'ghost',
		});
		await flush();

		expect(accountCommand).not.toHaveBeenCalled();
		expect(lastResponse(client)).toMatchObject({
			success: false,
			error: 'Session not found: ghost',
		});
	});
});
