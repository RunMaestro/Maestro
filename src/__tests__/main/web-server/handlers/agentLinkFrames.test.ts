/** Who may speak on an agent link: only a socket admitted as a paired Federation computer. */

import { EventEmitter } from 'events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';

vi.mock('../../../../main/plugins/plugin-manager-singleton', () => ({
	getPluginManager: () => null,
	getActivePluginManager: () => null,
	isPluginsFeatureEnabled: () => false,
}));

import { AgentLinkService, setAgentLinkService } from '../../../../main/federation/agent-links';
import { WebSocketMessageHandler } from '../../../../main/web-server/handlers/messageHandlers';
import type { WebClient } from '../../../../main/web-server/handlers/messageHandlers';
import type { PairedDevice } from '../../../../main/lite/pairing/paired-devices';

const DEVICE: PairedDevice = {
	id: 'laptop',
	name: 'Laptop',
	instanceId: 'me',
	origin: 'http://100.64.0.1:1',
	createdAt: 1,
	purpose: 'federation',
	agentLink: true,
};
const STATE = { type: 'agent_link_state', on: true, agents: [] };
const REQUEST = {
	type: 'agent_link_request',
	linkRequestId: 'r1',
	op: 'ask',
	agentId: 'here',
	text: 'hi',
	consultChain: { chainId: 'chain-under-test', depth: 1 },
};

describe('agent link frames on the paired socket', () => {
	const consult = vi.fn(async () => ({ success: true, answer: 'yes' }));
	let device: PairedDevice | undefined;
	let handler: WebSocketMessageHandler;
	let service: AgentLinkService;

	beforeEach(() => {
		consult.mockClear();
		device = { ...DEVICE };
		service = new AgentLinkService({
			agents: () => [{ id: 'here', name: 'Here', toolType: 'codex' }],
			stored: async () => [],
			setAllowed: async () => undefined,
			consult,
			dispatch: vi.fn(),
		});
		setAgentLinkService(service);
		handler = new WebSocketMessageHandler();
		handler.setCallbacks({ getFederationDevice: (id) => (id === device?.id ? device : undefined) });
	});
	afterEach(() => setAgentLinkService(null));

	function client(extra: Partial<WebClient>) {
		const socket = Object.assign(new EventEmitter(), {
			readyState: WebSocket.OPEN,
			bufferedAmount: 0,
			send: vi.fn(),
			close: vi.fn(),
		});
		const webClient = { socket: socket as never, id: 'c', connectedAt: 0, ...extra } as WebClient;
		return {
			socket,
			say: (frame: object) => handler.handleMessage(webClient, frame as never),
			frames: () => socket.send.mock.calls.map(([text]) => JSON.parse(text as string)),
		};
	}
	const user = (id: string) => ({ user: { id } as WebClient['user'] });

	it('serves the paired computer, and forgets it when its socket closes', async () => {
		const peer = client({ federationPeer: true, ...user('paired-device:laptop') });
		peer.say(STATE);
		peer.say(REQUEST);
		await vi.waitFor(
			() => expect(peer.frames().at(-1)).toMatchObject({ type: 'agent_link_reply', answer: 'yes' }),
			{ interval: 5 }
		);
		peer.socket.emit('close');
		consult.mockClear();
		peer.say(REQUEST);
		await new Promise((resolve) => setImmediate(resolve));
		expect(consult).not.toHaveBeenCalled();
	});

	it.each([
		['a browser', user('paired-device:laptop')],
		['the CLI', { cli: true, ...user('paired-device:laptop') }],
		['a peer with no paired device', { federationPeer: true }],
		['a device that is not paired', { federationPeer: true, ...user('paired-device:other') }],
	])('ignores %s', async (_who, extra) => {
		const other = client(extra);
		other.say(STATE);
		other.say(REQUEST);
		await new Promise((resolve) => setImmediate(resolve));
		expect(consult).not.toHaveBeenCalled();
		expect(other.frames()).toEqual([]);
	});

	it('stops at once when the pairing is removed', async () => {
		const peer = client({ federationPeer: true, ...user('paired-device:laptop') });
		peer.say(STATE);
		device = undefined;
		peer.say(REQUEST);
		await new Promise((resolve) => setImmediate(resolve));
		expect(consult).not.toHaveBeenCalled();
	});
});
