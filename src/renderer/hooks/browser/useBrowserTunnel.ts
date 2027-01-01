/**
 * useBrowserTunnel - the route a browser tab loads through, for the view that shows it.
 *
 * An agent on another machine loads its tabs through that machine (`src/shared/browserTunnel.ts`).
 * The main process puts the route in place, and this hook holds the page back until it has: a page
 * mounted earlier would load from this computer. A local agent's tab mounts at once, untouched.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { BrowserTab } from '../../../shared/browserPage';
import {
	browserRouteKey,
	browserRouteOf,
	runsOnAnotherMachine,
	type BrowserTunnelStatus,
} from '../../../shared/browserTunnel';
import { ipcErrorMessage } from '../../../shared/serializeError';
import { useSessionStore } from '../../stores/sessionStore';
import { flushSessionPersistenceNow } from '../../services/sessionPersistenceFlush';

export type RemoteBrowserTunnelStatus = Extract<BrowserTunnelStatus, { route: 'remote' }>;

export interface BrowserTunnelView {
	/** False while the page must not exist yet. Once a route has carried it, it stays mounted. */
	canMount: boolean;
	/** The route's key: a page belongs to one route, so a new one is a new page. */
	routeKey: string;
	/** Null when the tab loads from this computer. */
	tunnel: RemoteBrowserTunnelStatus | null;
	retry: () => void;
}

/** Partitions main has routed since this window loaded, so a switch back to local is routed too. */
const routedPartitions = new Set<string>();

const CONNECTING = 'the remote machine';
/** A view with no page yet holds nothing main can see, so it says that it is still waiting. */
const WAITING_PING_MS = 60_000;

/** Ask main for the route the agent's settings call for, saving them first if main has older ones. */
async function prepareRoute(partition: string, routeKey: string): Promise<BrowserTunnelStatus> {
	const keyOf = (status: BrowserTunnelStatus) =>
		status.route === 'local' ? 'local' : status.routeKey;
	let status = await window.maestro.browserSession.tunnelPrepare(partition);
	if (keyOf(status) !== routeKey) {
		await flushSessionPersistenceNow();
		status = await window.maestro.browserSession.tunnelPrepare(partition);
	}
	if (keyOf(status) !== routeKey) {
		throw new Error("The agent's settings are not saved yet.");
	}
	return status;
}

export function useBrowserTunnel(tab: BrowserTab): BrowserTunnelView {
	const { id: tabId, partition } = tab;
	// One string, so a write to any agent does not redraw the tab.
	const target = useSessionStore((state) => {
		const owner = state.sessions.find((session) =>
			session.browserTabs?.some((browser) => browser.id === tabId)
		);
		if (!owner) return 'here local';
		return `${runsOnAnotherMachine(owner) ? 'away' : 'here'} ${browserRouteKey(browserRouteOf(owner))}`;
	});
	const routeKey = target.slice(5);
	const needsRoute =
		partition !== undefined && (target.startsWith('away') || routedPartitions.has(partition));

	const [answer, setAnswer] = useState<{ target: object; status: BrowserTunnelStatus }>();
	const [attempt, setAttempt] = useState(0);
	// A new object per target, so what was true of a route the agent left and came back to is not
	// taken for the answer about it now.
	const targetRef = useRef({ routeKey, partition, carried: false });
	if (targetRef.current.routeKey !== routeKey || targetRef.current.partition !== partition) {
		targetRef.current = { routeKey, partition, carried: false };
	}
	const current = targetRef.current;

	useEffect(() => {
		if (!needsRoute || !partition) return;
		let listening = true;
		routedPartitions.add(partition);
		const settle = (status: BrowserTunnelStatus) => {
			if (listening) setAnswer({ target: current, status });
		};
		// An event can say something newer than the answer to `prepare`, so it wins.
		let heard = false;
		const stopListening = window.maestro.browserSession.onTunnelStatus((event) => {
			if (event.partition !== partition) return;
			const eventKey = event.status.route === 'local' ? 'local' : event.status.routeKey;
			if (eventKey !== routeKey) return;
			heard = true;
			settle(event.status);
		});
		prepareRoute(partition, routeKey).then(
			(status) => {
				if (!heard) settle(status);
			},
			(error: unknown) => {
				settle({
					route: 'remote',
					routeKey,
					machine: CONNECTING,
					state: 'down',
					error: ipcErrorMessage(error),
				});
			}
		);
		return () => {
			listening = false;
			stopListening();
		};
	}, [needsRoute, partition, routeKey, current, attempt]);

	const status = answer?.target === current ? answer.status : undefined;
	const settled = status?.route === 'local' || status?.state === 'up';
	if (needsRoute && settled) current.carried = true;

	useEffect(() => {
		if (!needsRoute || !partition || settled) return;
		const ping = setInterval(() => {
			void window.maestro.browserSession.tunnelPrepare(partition).catch(() => undefined);
		}, WAITING_PING_MS);
		return () => clearInterval(ping);
	}, [needsRoute, partition, settled]);

	const retry = useCallback(() => {
		if (!partition) return;
		// Main dials again now. Asking for the route again covers a route that was never put in place.
		void window.maestro.browserSession
			.tunnelRetry(partition)
			.catch(() => undefined)
			.then(() => setAttempt((count) => count + 1));
	}, [partition]);

	if (!needsRoute) return { canMount: true, routeKey: 'local', tunnel: null, retry };
	const waiting: RemoteBrowserTunnelStatus = {
		route: 'remote',
		routeKey,
		machine: CONNECTING,
		state: 'connecting',
	};
	return {
		canMount: current.carried,
		routeKey,
		tunnel: status?.route === 'local' ? null : (status ?? waiting),
		retry,
	};
}
