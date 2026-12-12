import { vi } from 'vitest';
import { WebSocket } from 'ws';
import type { WebClient } from '../../../../main/web-server/handlers/messageHandlers';

export function createMockClient(): WebClient {
	return {
		// sendBounded only writes to an OPEN socket.
		socket: { readyState: WebSocket.OPEN, send: vi.fn() } as unknown as WebClient['socket'],
		id: 'client-1',
		connectedAt: 0,
	};
}

export function lastResponse(client: WebClient): Record<string, unknown> {
	const calls = (client.socket.send as ReturnType<typeof vi.fn>).mock.calls;
	return JSON.parse(calls[calls.length - 1][0] as string);
}

/** Flush the promise chain the handler's `.then(...)` reply rides on. */
export const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
