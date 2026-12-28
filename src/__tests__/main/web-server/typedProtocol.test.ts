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
import {
	broadcastBridgeEvent,
	installWebContentsBridgeHook,
	uninstallWebContentsBridgeHook,
} from '../../../main/web-server/handlers/bridgeHandlers';
import { broadcastDesktopQueueChanges } from '../../../main/web-server/queue-change-broadcast';
import { resetQueueChangeFrames } from '../../../main/web-server/queue-change-frames';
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

const SESSION = 's1';

/** Every push frame of the app, through its own sender, for one client. */
async function delivered(fields: Partial<WebClient>): Promise<string[]> {
	const { client: target, sent } = client(fields);
	const service = new BroadcastService();
	service.setGetWebClientsCallback(() => new Map([[target.id, target]]));

	service.broadcastActiveSessionChange(SESSION);
	service.broadcastAutoRunDocsChanged(SESSION, []);
	service.broadcastAutoRunState(SESSION, null);
	service.broadcastBionifyReadingModeChange(true);
	service.broadcastContextOperationComplete(SESSION, 'merge', true);
	service.broadcastContextOperationProgress(SESSION, 'merge', 50);
	service.broadcastCueActivity({} as never);
	service.broadcastCueSubscriptionsChanged([]);
	service.broadcastCustomCommands([]);
	service.broadcastGroupChatMessage('g1', {} as never);
	service.broadcastGroupChatStateChange('g1', {});
	service.broadcastGroupsChanged([]);
	service.broadcastSessionAdded({} as never);
	service.broadcastSessionLive(SESSION);
	service.broadcastSessionOffline(SESSION);
	service.broadcastSessionRemoved(SESSION);
	service.broadcastSessionStateChange(SESSION, 'idle'); // and its notification_event
	service.broadcastSessionsList([]);
	service.broadcastSettingsChanged({} as never);
	service.broadcastTabsChange(SESSION, [], 't1');
	service.broadcastThemeChange({} as never);
	service.broadcastThinkingChunk(SESSION, 't1', 'hm', false);
	service.broadcastToolEvent(SESSION, 't1', {
		id: 'l1',
		timestamp: 0,
		source: 'tool',
		text: 'Read',
	});
	service.broadcastUserInput(SESSION, 'hi', 'ai');

	// The route `data-listener.ts` and `exit-listener.ts` take.
	for (const type of ['session_output', 'session_exit', 'terminal_data'] as const) {
		service.broadcastToSession(SESSION, { type, sessionId: SESSION });
	}
	// The route `src/main/index.ts` takes.
	for (const type of ['agentRun:eventAppended', 'agentRun:updated'] as const) {
		service.broadcastToAll({ type });
	}

	installWebContentsBridgeHook(service);
	try {
		broadcastBridgeEvent('process:data', [SESSION, 'hello']);
	} finally {
		uninstallWebContentsBridgeHook();
	}

	resetQueueChangeFrames();
	const broadcastToCliClients = vi.fn(service.broadcastToCliClients.bind(service));
	broadcastDesktopQueueChanges(
		{
			broadcastToCliClients,
			broadcastToTypedSubscribers: service.broadcastToTypedSubscribers.bind(service),
			getCliClientCounts: () => ({ 'queue-changes': 1, 'whole-queue': 1 }),
		},
		[{ id: SESSION, executionQueue: [] }],
		[
			{
				id: SESSION,
				executionQueue: [
					{ id: 'q1', timestamp: 1, tabId: 't1', type: 'message', text: 'q1', handOver: false },
				],
			},
		]
	);
	// One frame for each CLI audience.
	await vi.waitFor(() => expect(broadcastToCliClients).toHaveBeenCalledTimes(2), { interval: 5 });

	return [...new Set(['connected', ...sent.map((frame) => String(frame.type))])].sort();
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
		expect(typed).toContain('queue_changed');
		expect(declared({ cliAuthenticated: true }).frames).toEqual([...PUSH_FRAME_TYPES]);
		expect(declared({ bridgeClient: true }).frames).toEqual([
			'autorun_state',
			'bridge.event',
			'connected',
			'tabs_changed',
		]);
	});

	it('lists the same frames before and after the client subscribes', () => {
		expect(declared({ subscribedSessionId: SESSION }).frames).toEqual(declared().frames);
	});

	// Sent by the code that sends them in the app, so a sender that moves to another route
	// without its declaration fails here.
	it.each([
		['a dashboard client', {}],
		['a CLI client', { cliAuthenticated: true }],
		['a CLI client that reads queue changes', { cliAuthenticated: true, readsQueueChanges: true }],
		['a bridge client', { bridgeClient: true }],
	])('declares to %s what the real senders deliver once it subscribes', async (_name, fields) => {
		const frames = declared(fields).frames;
		const subscribed = await delivered({ ...fields, subscribedSessionId: SESSION });
		expect(subscribed).toEqual([...frames].sort());
		// Without a subscription these are the only declared frames that do not arrive. The CLI
		// secret admits a client to every agent's queue; a phone hears of one it subscribed to.
		const needSubscription = ['thinking_chunk', 'tool_event'];
		if (!('cliAuthenticated' in fields)) needSubscription.push('queue_changed');
		expect(await delivered(fields)).toEqual(
			frames.filter((type) => !needSubscription.includes(type)).sort()
		);
	});
});
