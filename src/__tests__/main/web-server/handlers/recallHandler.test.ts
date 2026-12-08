// Covers the recall_command WebSocket message behind `maestro-cli recall
// search` and `recall open`. The corpus lives in the renderer, so this hop owes
// the caller three things: refuse a request the renderer would have to guess
// about, refuse an open aimed at an unknown agent by name (a search names no
// agent and is never refused for that), and ALWAYS answer with the request id,
// because the CLI blocks on it.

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
import WebSocket from 'ws';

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

/** Flush the promise chain the handler's `.then(...)` reply rides on. */
const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('recall_command handler', () => {
	let handler: WebSocketMessageHandler;
	let client: WebClient;
	let recallCommand: ReturnType<typeof vi.fn>;
	let getSessionDetail: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		handler = new WebSocketMessageHandler();
		client = createMockClient();
		recallCommand = vi.fn().mockResolvedValue({
			success: true,
			hits: [],
			totalMatches: 0,
			truncated: false,
		});
		getSessionDetail = vi.fn((id: string) => (id === 'agent-1' ? { id } : null));
		handler.setCallbacks({ recallCommand, getSessionDetail } as never);
	});

	it('forwards a search without checking for an agent and replies with the request id', async () => {
		handler.handleMessage(client, {
			type: 'recall_command',
			requestId: 'req-1',
			action: 'search',
			query: 'deploy',
			regex: true,
			agentIds: ['agent-1', ''],
			limit: 10,
		});
		await flush();

		expect(getSessionDetail).not.toHaveBeenCalled();
		expect(recallCommand).toHaveBeenCalledWith({
			action: 'search',
			query: 'deploy',
			regex: true,
			agentIds: ['agent-1'],
			limit: 10,
		});
		expect(lastResponse(client)).toMatchObject({
			type: 'recall_command_result',
			requestId: 'req-1',
			success: true,
			totalMatches: 0,
		});
	});

	it('forwards an open for a known agent', async () => {
		recallCommand.mockResolvedValue({
			success: true,
			opened: { agentId: 'agent-1', tabId: 'tab-1', logId: 'log-1', reopened: true },
		});
		handler.handleMessage(client, {
			type: 'recall_command',
			requestId: 'req-2',
			action: 'open',
			agentId: 'agent-1',
			tabId: 'tab-1',
			logId: 'log-1',
			query: 'deploy',
		});
		await flush();

		expect(recallCommand).toHaveBeenCalledWith({
			action: 'open',
			agentId: 'agent-1',
			tabId: 'tab-1',
			logId: 'log-1',
			query: 'deploy',
		});
		expect(lastResponse(client)).toMatchObject({
			requestId: 'req-2',
			success: true,
			opened: { reopened: true },
		});
	});

	it('refuses an open aimed at an unknown agent by name', () => {
		handler.handleMessage(client, {
			type: 'recall_command',
			requestId: 'req-3',
			action: 'open',
			agentId: 'ghost',
			tabId: 'tab-1',
			logId: 'log-1',
		});

		expect(recallCommand).not.toHaveBeenCalled();
		expect(lastResponse(client)).toMatchObject({
			type: 'recall_command_result',
			requestId: 'req-3',
			success: false,
			error: 'Session not found: ghost',
		});
	});

	it('refuses an invalid request without reaching the renderer', () => {
		handler.handleMessage(client, {
			type: 'recall_command',
			requestId: 'req-4',
			action: 'search',
			query: '   ',
		});

		expect(recallCommand).not.toHaveBeenCalled();
		expect(lastResponse(client)).toMatchObject({
			requestId: 'req-4',
			success: false,
			error: 'A search query is required',
		});
	});

	it('answers rather than hanging when the renderer round trip rejects', async () => {
		recallCommand.mockRejectedValue(new Error('window closed'));
		handler.handleMessage(client, {
			type: 'recall_command',
			requestId: 'req-5',
			action: 'search',
			query: 'x',
		});
		await flush();

		expect(lastResponse(client)).toMatchObject({
			requestId: 'req-5',
			success: false,
			error: 'Recall search failed: window closed',
		});
	});

	it('answers when Recall is not wired up', () => {
		handler.setCallbacks({ recallCommand: undefined, getSessionDetail } as never);
		handler.handleMessage(client, {
			type: 'recall_command',
			requestId: 'req-6',
			action: 'search',
			query: 'x',
		});

		expect(lastResponse(client)).toMatchObject({
			requestId: 'req-6',
			success: false,
			error: 'Recall is not configured',
		});
	});
});
