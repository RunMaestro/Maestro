/**
 * Which machine an agent's browser tabs load through.
 *
 * An agent that runs on another machine (over SSH, or on a paired host) starts its dev servers
 * there, so `http://localhost:3000` in its browser tab has to mean that machine. Its tabs load
 * through a SOCKS tunnel to it, on by default and switched off per agent (`remoteBrowserTunnel`).
 *
 * One rule, read by both sides: the main process routes the Electron session by it
 * (`src/main/browser-tunnel/`), and the renderer holds a tab back until main says that route is in
 * place. A tab whose tunnel is down shows an error. It never loads from this machine instead.
 */

import { getSessionExecutionTarget, type ExecutionTargetSessionLike } from './executionTarget';
import { readLiftedTo } from './maestro-lib/agents/lift-pointer';

export interface BrowserTunnelSessionLike extends ExecutionTargetSessionLike {
	/** Only `false` switches the tunnel off: an agent saved before the setting existed has it on. */
	remoteBrowserTunnel?: boolean;
}

export type BrowserRoute =
	| { kind: 'local' }
	/** `remoteId` is an SSH remote's id or a paired host's (`paired:...`). Missing when the record names none. */
	| { kind: 'remote'; remoteId?: string };

/** Whether the agent runs on another machine at all, whatever its setting says. */
export function runsOnAnotherMachine(session: ExecutionTargetSessionLike): boolean {
	return (
		getSessionExecutionTarget(session) !== 'local' || readLiftedTo(session.liftedTo) !== undefined
	);
}

export function isRemoteBrowserTunnelOn(session: BrowserTunnelSessionLike): boolean {
	return session.remoteBrowserTunnel !== false;
}

/** Where this agent's browser tabs load from. */
export function browserRouteOf(session: BrowserTunnelSessionLike): BrowserRoute {
	if (!runsOnAnotherMachine(session) || !isRemoteBrowserTunnelOn(session)) return { kind: 'local' };
	const pointer = readLiftedTo(session.liftedTo);
	const remoteId =
		pointer?.stationRemoteId ||
		pointer?.hostRemoteId ||
		session.sessionSshRemoteConfig?.remoteId ||
		session.sshRemoteId;
	return remoteId ? { kind: 'remote', remoteId } : { kind: 'remote' };
}

/** One string per route, to compare two of them and to key a mounted page by. */
export function browserRouteKey(route: BrowserRoute): string {
	return route.kind === 'local' ? 'local' : `remote:${route.remoteId ?? ''}`;
}

export type BrowserTunnelState = 'connecting' | 'up' | 'down';

/** What main says about one browser partition's route. */
export type BrowserTunnelStatus =
	| { route: 'local' }
	| {
			route: 'remote';
			/** {@link browserRouteKey} of the route that is in place. */
			routeKey: string;
			/** The machine's name as the user gave it. */
			machine: string;
			state: BrowserTunnelState;
			/** Why it is down, in words for the user. */
			error?: string;
			/** It answered, and its owner does not allow this computer its network. */
			refused?: boolean;
	  };

/** The failure in one sentence, the machine named. */
export function browserTunnelDownMessage(status: { machine: string; error?: string }): string {
	return `The browser tunnel to ${status.machine} is down${status.error ? `: ${status.error}` : '.'}`;
}

/** Main pushes this whenever the status of a partition's tunnel changes. */
export interface BrowserTunnelEvent {
	partition: string;
	status: BrowserTunnelStatus;
}

/** Chromium's net errors for "the proxy, or the machine behind it, did not open that connection". */
const TUNNEL_LOAD_ERRORS: ReadonlySet<number> = new Set([
	-111, // ERR_TUNNEL_CONNECTION_FAILED
	-115, // ERR_PROXY_AUTH_UNSUPPORTED
	-120, // ERR_SOCKS_CONNECTION_FAILED
	-121, // ERR_SOCKS_CONNECTION_HOST_UNREACHABLE
	-130, // ERR_PROXY_CONNECTION_FAILED
]);

export function isTunnelLoadError(errorCode: number | undefined): boolean {
	return errorCode !== undefined && TUNNEL_LOAD_ERRORS.has(errorCode);
}

/** Whether a URL names a link-local address, which no tunnel opens (main decides, this explains). */
export function isLinkLocalUrl(url: string): boolean {
	return /^https?:\/\/(169\.254\.|\[fe[89ab])/i.test(url.trim());
}

/** Whether a page of this URL is fetched over the network, and so through the tunnel. */
export function loadsOverNetwork(url: string): boolean {
	return /^https?:/i.test(url.trim());
}
