/**
 * The approving computer's end of an agent link (`src/shared/agentLinks.ts`).
 *
 * The frames arrive on the socket a paired computer opened. ONLY a socket admitted as a paired
 * Federation peer is read: a browser, Maestro Lite, and the CLI have no pairing to link. Who it is
 * comes from the credential it presented, never from the frame. Whether it may do anything is the
 * service's check, against this computer's own switch for that pairing.
 */

import {
	AGENT_LINK_REPLY,
	AGENT_LINK_REQUEST,
	AGENT_LINK_STATE,
} from '../../../../shared/agentLinks';
import { getAgentLinkService, type AgentLinkPort } from '../../../federation/agent-links';
import { PAIRED_DEVICE_USER_PREFIX, type WebClient } from '../../types';
import { sendBounded } from '../../services/socket-send';
import type { MessageHandlerFn } from './shared';

const ports = new WeakMap<WebClient, { id: string; port: AgentLinkPort }>();

const handleAgentLinkFrame: MessageHandlerFn = (ctx, client, message) => {
	const links = getAgentLinkService();
	const userId = client.user?.id;
	if (!links || client.federationPeer !== true || !userId?.startsWith(PAIRED_DEVICE_USER_PREFIX))
		return;
	let attached = ports.get(client);
	if (!attached) {
		const id = userId.slice(PAIRED_DEVICE_USER_PREFIX.length);
		const device = ctx.callbacks.getFederationDevice?.(id);
		if (!device) return;
		attached = {
			id,
			port: {
				computer: device.name,
				allowed: () => ctx.callbacks.getFederationDevice?.(id)?.agentLink === true,
				send: (frame) =>
					client.isAuthorized?.() !== false && sendBounded(client.socket, JSON.stringify(frame)),
			},
		};
		ports.set(client, attached);
		client.socket.once('close', links.attach(id, attached.port));
	}
	links.receive(attached.id, attached.port, message as unknown as Record<string, unknown>);
};

export const AGENT_LINK_HANDLERS: Record<string, MessageHandlerFn> = {
	[AGENT_LINK_STATE]: handleAgentLinkFrame,
	[AGENT_LINK_REQUEST]: handleAgentLinkFrame,
	[AGENT_LINK_REPLY]: handleAgentLinkFrame,
};
