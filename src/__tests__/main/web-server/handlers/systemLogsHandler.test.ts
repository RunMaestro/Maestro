// Covers the system_logs and system_logs_clear WebSocket messages that back
// `maestro-cli logs`. They refuse non-CLI clients, validate the query, reach
// `readSystemLogs()` / `clearSystemLogs()`, and ALWAYS answer with the request
// id, since the CLI process blocks on that reply.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { WebSocket } from 'ws';

vi.mock('../../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), getLogs: vi.fn() },
}));

vi.mock('../../../../main/plugins/plugin-manager-singleton', () => ({
	getPluginManager: () => null,
	getActivePluginManager: () => null,
	isPluginsFeatureEnabled: () => false,
}));

vi.mock('../../../../main/system-logs', () => ({
	readSystemLogs: vi.fn(),
	clearSystemLogs: vi.fn(),
}));

import { WebSocketMessageHandler } from '../../../../main/web-server/handlers/messageHandlers';
import type { WebClient } from '../../../../main/web-server/handlers/messageHandlers';
import { clearSystemLogs, readSystemLogs } from '../../../../main/system-logs';
import { logger } from '../../../../main/utils/logger';

function createMockClient(cli = true): WebClient {
	return {
		socket: { readyState: WebSocket.OPEN, send: vi.fn() } as unknown as WebClient['socket'],
		id: cli ? 'cli-1' : 'browser-1',
		connectedAt: 0,
		cli,
	};
}

function lastResponse(client: WebClient): Record<string, unknown> {
	const calls = (client.socket.send as ReturnType<typeof vi.fn>).mock.calls;
	return JSON.parse(calls[calls.length - 1][0] as string);
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('system_logs handlers', () => {
	let handler: WebSocketMessageHandler;
	let client: WebClient;

	beforeEach(() => {
		vi.clearAllMocks();
		handler = new WebSocketMessageHandler();
		client = createMockClient(true);
		handler.setCallbacks({} as never);
	});

	it('refuses non-CLI clients for both read and clear', async () => {
		const browser = createMockClient(false);

		handler.handleMessage(browser, { type: 'system_logs', requestId: 'req-b1' });
		await flush();
		expect(lastResponse(browser)).toMatchObject({
			type: 'system_logs_result',
			success: false,
			error: 'The system log is available to maestro-cli only',
			requestId: 'req-b1',
		});

		handler.handleMessage(browser, { type: 'system_logs_clear', requestId: 'req-b2' });
		await flush();
		expect(lastResponse(browser)).toMatchObject({
			type: 'system_logs_clear_result',
			success: false,
			error: 'The system log is available to maestro-cli only',
			requestId: 'req-b2',
		});

		expect(readSystemLogs).not.toHaveBeenCalled();
		expect(clearSystemLogs).not.toHaveBeenCalled();
	});

	it('reads with the validated query and answers with the result', async () => {
		const result = { entries: [], matched: 0, sources: [{ id: 'maestro' }] };
		vi.mocked(readSystemLogs).mockResolvedValue(result);

		handler.handleMessage(client, {
			type: 'system_logs',
			requestId: 'req-1',
			query: { sources: ['maestro'], levels: ['error'], context: 'WebServer', since: 1000 },
		} as never);
		await flush();

		expect(readSystemLogs).toHaveBeenCalledWith({
			sources: ['maestro'],
			levels: ['error'],
			context: 'WebServer',
			since: 1000,
		});
		expect(lastResponse(client)).toMatchObject({
			type: 'system_logs_result',
			success: true,
			result,
			requestId: 'req-1',
		});
	});

	it('refuses an unknown source without reading anything', async () => {
		handler.handleMessage(client, {
			type: 'system_logs',
			requestId: 'req-2',
			query: { sources: ['/etc/passwd'] },
		} as never);
		await flush();

		expect(readSystemLogs).not.toHaveBeenCalled();
		expect(lastResponse(client)).toMatchObject({
			type: 'system_logs_result',
			success: false,
			error: expect.stringContaining('Unknown log source: /etc/passwd'),
			requestId: 'req-2',
		});
	});

	it('answers a failed read with the reason', async () => {
		vi.mocked(readSystemLogs).mockRejectedValue(new Error('boom'));
		handler.handleMessage(client, { type: 'system_logs', requestId: 'req-3' });
		await flush();
		expect(lastResponse(client)).toMatchObject({
			success: false,
			error: 'Failed to read the system logs: boom',
			requestId: 'req-3',
		});
	});

	it('still answers the version 1 read, and only for the CLI', async () => {
		const entry = (timestamp: number) => ({ timestamp, level: 'warn' as const, message: 'm' });
		vi.mocked(logger.getLogs).mockReturnValue([entry(1), entry(2), entry(3)]);
		handler.handleMessage(client, {
			type: 'system_logs_read',
			level: 'warn',
			since: 2,
			limit: 1,
			requestId: 'r-old',
		});
		await flush();
		expect(logger.getLogs).toHaveBeenCalledWith({ level: 'warn', context: undefined });
		expect(lastResponse(client)).toMatchObject({
			type: 'system_logs_read_result',
			success: true,
			entries: [entry(3)],
			requestId: 'r-old',
		});

		handler.handleMessage(client, { type: 'system_logs_read', level: 'loud', requestId: 'r-bad' });
		await flush();
		expect(lastResponse(client)).toMatchObject({ success: false, requestId: 'r-bad' });

		const browser = createMockClient(false);
		handler.handleMessage(browser, { type: 'system_logs_read', requestId: 'r-web' });
		await flush();
		expect(lastResponse(browser)).toMatchObject({ success: false, requestId: 'r-web' });
	});

	it('clears and answers', async () => {
		handler.handleMessage(client, { type: 'system_logs_clear', requestId: 'req-4' });
		await flush();
		expect(clearSystemLogs).toHaveBeenCalledTimes(1);
		expect(lastResponse(client)).toMatchObject({
			type: 'system_logs_clear_result',
			success: true,
			requestId: 'req-4',
		});
	});
});
