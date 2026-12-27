/**
 * The typed WebSocket protocol a host declares in its `host_capabilities` reply (#2463).
 */
import { describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';

vi.mock('electron', () => ({
	app: { getPath: () => '/tmp', getVersion: () => '0.0.0', on: vi.fn() },
	ipcMain: { handle: vi.fn(), on: vi.fn(), removeHandler: vi.fn() },
	BrowserWindow: { getAllWindows: () => [] },
}));

import { WebSocketMessageHandler } from '../../../main/web-server/handlers/messageHandlers';
import { BroadcastService } from '../../../main/web-server/services/broadcastService';
import type { WebClient } from '../../../main/web-server/types';
import { PUSH_FRAME_TYPES, TYPED_PROTOCOL_VERSION } from '../../../shared/typedProtocol';
import baseline from '../../fixtures/typed-protocol-baseline.json';

function client(fields: Partial<WebClient> = {}) {
	const sent: Array<Record<string, unknown>> = [];
	const socket = {
		readyState: WebSocket.OPEN,
		bufferedAmount: 0,
		send: (data: string) => sent.push(JSON.parse(data)),
	};
	return {
		sent,
		client: { id: 'c1', connectedAt: 0, socket, ...fields } as unknown as WebClient,
	};
}

function declared(fields: Partial<WebClient> = {}) {
	const { client: asking, sent } = client(fields);
	new WebSocketMessageHandler().handleMessage(asking, { type: 'host_capabilities' });
	return sent[0] as { typedProtocolVersion: number; messages: string[]; frames: string[] };
}

describe('typed WebSocket protocol', () => {
	it('answers one request with the version, the messages and the frames', () => {
		const reply = declared();
		expect(reply.typedProtocolVersion).toBe(TYPED_PROTOCOL_VERSION);
		expect(reply.messages).toEqual(expect.arrayContaining(['send_command', 'get_sessions']));
		expect(reply.frames).toEqual(expect.arrayContaining(['connected', 'session_output']));
	});

	// Something added: add it to the baseline. Something removed or renamed: bump
	// TYPED_PROTOCOL_VERSION, then update the baseline and its version together.
	it('stands for the messages and frames its version was published with', () => {
		expect({
			version: TYPED_PROTOCOL_VERSION,
			messages: declared().messages,
			frames: [...PUSH_FRAME_TYPES],
		}).toEqual(baseline);
	});

	it('leaves out the frames the asking client is never sent', () => {
		const typed = declared().frames;
		expect(typed).not.toContain('bridge.event');
		expect(typed).not.toContain('queue_changed');
		expect(declared({ cliAuthenticated: true }).frames).toEqual([...PUSH_FRAME_TYPES]);
		expect(declared({ bridgeClient: true }).frames).toEqual([
			'autorun_state',
			'bridge.event',
			'connected',
			'tabs_changed',
		]);
	});

	it('declares to each kind of client what a live broadcast delivers to it', () => {
		for (const fields of [{}, { cliAuthenticated: true }, { bridgeClient: true }]) {
			const { client: target, sent } = client(fields);
			const service = new BroadcastService();
			service.setGetWebClientsCallback(() => new Map([[target.id, target]]));
			for (const type of PUSH_FRAME_TYPES) {
				if (type === 'connected') continue; // sent on the open socket, never broadcast
				if (type === 'queue_changed') service.broadcastToCliClients({ type });
				else service.broadcastToAll({ type });
			}
			expect(['connected', ...sent.map((frame) => frame.type)].sort()).toEqual(
				[...declared(fields).frames].sort()
			);
		}
	});
});
