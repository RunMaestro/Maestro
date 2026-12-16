// Covers the draft_command WebSocket message that backs `maestro-cli drafts`.
// The drafts live in the renderer, so this hop owes the caller three things:
// refuse a send/delete that does not say what it acts on (it must never become
// "send everything"), refuse an agent that does not exist, and always answer
// with the request id attached so the blocked CLI process gets its reply.

import { describe, it, expect, vi, beforeEach } from 'vitest';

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
		socket: { readyState: 1, send: vi.fn() } as unknown as WebClient['socket'],
		id: 'client-1',
		connectedAt: 0,
	};
}

function lastResponse(client: WebClient): Record<string, unknown> {
	const calls = (client.socket.send as ReturnType<typeof vi.fn>).mock.calls;
	return JSON.parse(calls[calls.length - 1][0] as string);
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('draft_command handler', () => {
	let handler: WebSocketMessageHandler;
	let client: WebClient;
	let draftCommand: ReturnType<typeof vi.fn>;
	let getSessionDetail: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		handler = new WebSocketMessageHandler();
		client = createMockClient();
		draftCommand = vi.fn().mockResolvedValue({ success: true, drafts: [] });
		getSessionDetail = vi.fn((id: string) => (id === 'session-1' ? { id } : null));
		handler.setCallbacks({ draftCommand, getSessionDetail } as never);
	});

	it('forwards a valid request and echoes the request id', async () => {
		handler.handleMessage(client, {
			type: 'draft_command',
			action: 'send',
			sessionId: 'session-1',
			tabIds: ['tab-1'],
			requestId: 'req-1',
		});
		await flush();

		expect(draftCommand).toHaveBeenCalledWith({
			action: 'send',
			sessionId: 'session-1',
			tabIds: ['tab-1'],
		});
		expect(lastResponse(client)).toMatchObject({
			type: 'draft_command_result',
			success: true,
			requestId: 'req-1',
		});
	});

	it('refuses a send with neither tab ids nor all, without reaching the renderer', async () => {
		handler.handleMessage(client, { type: 'draft_command', action: 'send', requestId: 'req-2' });
		await flush();

		expect(draftCommand).not.toHaveBeenCalled();
		expect(lastResponse(client)).toMatchObject({ success: false, requestId: 'req-2' });
	});

	it('refuses an agent that does not exist', async () => {
		handler.handleMessage(client, {
			type: 'draft_command',
			action: 'list',
			sessionId: 'ghost',
			requestId: 'req-3',
		});
		await flush();

		expect(draftCommand).not.toHaveBeenCalled();
		expect(lastResponse(client)).toMatchObject({
			success: false,
			error: 'Session not found: ghost',
		});
	});

	it('answers a rejected callback instead of dropping the reply', async () => {
		draftCommand.mockRejectedValueOnce(new Error('boom'));
		handler.handleMessage(client, { type: 'draft_command', action: 'list', requestId: 'req-4' });
		await flush();

		expect(lastResponse(client)).toMatchObject({
			success: false,
			error: 'Draft list failed: boom',
			requestId: 'req-4',
		});
	});
});
