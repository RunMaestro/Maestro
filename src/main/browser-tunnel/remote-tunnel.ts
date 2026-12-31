/**
 * The far half of a browser tunnel: what carries a connection from the local proxy to the machine
 * an agent runs on. Two ways there, one contract: `ssh -D` (here) and a paired host's own
 * connection (`paired-tunnel.ts`).
 */

import type { Socket } from 'node:net';
import type {
	SshForwardLease,
	SshSocksEndpoint,
} from '../../shared/maestro-lib/client/ssh-forward';
import type { BrowserTunnelState } from '../../shared/browserTunnel';
import { forwardToPort } from './local-proxy';

export interface RemoteTunnelStatus {
	state: BrowserTunnelState;
	error?: string;
}

export interface RemoteTunnel {
	status(): RemoteTunnelStatus;
	onChange(listener: () => void): void;
	/** Carry one SOCKS5 connection, or drop it while the tunnel is not up. */
	handle(client: Socket): void;
	/** Dial again now instead of waiting out a backoff. Nothing while it is up. */
	retry(): void;
	release(): Promise<void>;
}

/** An `ssh -D` tunnel to an SSH remote. The lease restarts it with a backoff when it drops. */
export function sshRemoteTunnel(lease: SshForwardLease<SshSocksEndpoint>): RemoteTunnel {
	return {
		status: () => {
			const state = lease.state();
			if (state.status === 'up') return { state: 'up' };
			if (state.status === 'down') return { state: 'down', error: state.error.message };
			return { state: 'connecting' };
		},
		onChange: (listener) => {
			lease.onChange(() => listener());
		},
		handle: (client) => {
			const state = lease.state();
			if (state.status === 'up') forwardToPort(client, state.endpoint.port);
			else client.destroy();
		},
		retry: () => {
			if (lease.state().status !== 'up') lease.restart();
		},
		release: () => lease.release(),
	};
}
