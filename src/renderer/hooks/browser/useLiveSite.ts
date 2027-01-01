import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { BrowserTab } from '../../../shared/browserPage';
import { isEphemeralBrowserTab } from '../../../shared/browserTabPartition';
import type { LiveSiteOpenResult, LiveSiteRefusal } from '../../../shared/liveSite';
import { useSessionStore } from '../../stores/sessionStore';

const PROBE_TIMEOUT_MS = 5_000;
/** How often to ask whether a public address is ready. */
const STARTING_POLL_MS = 2_000;
/** A device can learn of a new public address a moment after the host does. */
const PUBLIC_PROBES = 3;

export type LiveSite = Extract<LiveSiteOpenResult, { ok: true }>;

/** Why a local dev site is streamed when it could have been live. */
export type LiveSiteFallback =
	| Exclude<LiveSiteRefusal, 'not-local'>
	/** This browser cannot load the live page's address. */
	| 'unreachable'
	/** It cannot load the public address, which the host could. */
	| 'public-unreachable'
	/** The page went to another site. */
	| 'left'
	/** The page that left is now on a site outside the host, where Live cannot work. */
	| 'away'
	/** The tab is on another local address than the one the user opened. */
	| 'moved'
	/** An incognito tab: the live page's storage is this browser's, shared and kept. */
	| 'incognito'
	/** The user chose the stream. */
	| 'chosen'
	/** This browser does not keep the cookie that a page with a public address needs. */
	| 'blocked'
	| 'failed';

export type LiveSiteState =
	| { kind: 'checking' }
	| { kind: 'live'; site: LiveSite }
	/** `fallback` is null for a tab that is not on this computer: streaming is its normal view. */
	| { kind: 'stream'; fallback: LiveSiteFallback | null };

interface ForcedStream {
	/** The site it applies to. The same tab on another site is live again. */
	origin: string;
	reason: 'chosen' | 'left' | 'blocked';
}

/** Tabs the user, or a page that left its site, put on the stream. Kept while the app is open. */
const streamedTabs = new Map<string, ForcedStream>();

/**
 * The first site each tab showed, which the user opened. Only that one goes live by
 * itself. A page can send its tab to any other port on the host, so there the user
 * has to choose Live.
 */
const openedSites = new Map<string, string>();

/**
 * The site of each tab for which the user chose Live. Only that one may get a public
 * address: a tab that goes live by itself never does.
 */
const chosenSites = new Map<string, string>();

/** Where each tab's live page is: for the stream, and for a view that opens again. */
const livePaths = new Map<string, { origin: string; path: string }>();

/** What each tab's stream still has to open. */
const pendingUrls = new Map<string, string>();

/** Names that no public site has: what a hosts file or a local DNS gives a dev site. */
const LOCAL_NAME =
	/^([^.]+|.+\.(localhost|local|test|internal|lan|home\.arpa)|127\.[\d.]+|0\.0\.0\.0|\[::1\])$/;

/** Whether an address can be on the host, to offer Live for it. The host decides. */
function mayBeLocal(url: string): boolean {
	try {
		const { hostname, port } = new URL(url);
		return !!port || LOCAL_NAME.test(hostname);
	} catch {
		return false;
	}
}

const originOf = (url: string): string => {
	try {
		return new URL(url).origin;
	} catch {
		return '';
	}
};

/** Whether this browser can load the site: a firewall, a tunnel or a refused certificate stops it. */
async function canReach(site: LiveSite): Promise<boolean> {
	for (let left = site.isPublic ? PUBLIC_PROBES : 1; left > 0; left--) {
		if (await probe(site)) return true;
		if (left > 1) await pause(STARTING_POLL_MS);
	}
	return false;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function probe(site: LiveSite): Promise<boolean> {
	try {
		const response = await fetch(site.probeUrl, {
			mode: 'cors',
			credentials: 'omit',
			cache: 'no-store',
			signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
		});
		return response.ok;
	} catch {
		// Every network failure is the same answer here: show the stream.
		return false;
	}
}

interface UseLiveSiteArgs {
	tab: BrowserTab;
	onUpdateTab: (tabId: string, updates: Partial<BrowserTab>) => void;
}

/**
 * Chooses how the browser client shows a tab: a dev site on the host as a live
 * page, and every other page, or a site this browser cannot reach, as a stream.
 */
export function useLiveSite({ tab, onUpdateTab }: UseLiveSiteArgs) {
	const origin = originOf(tab.url);
	const [forced, setForced] = useState(() => streamedTabs.get(tab.id));
	const [attempt, setAttempt] = useState(0);
	const [state, setState] = useState<LiveSiteState>({ kind: 'checking' });
	// What the stream has to open. Held here and not on the tab, which the host's next
	// update replaces, often before the stream has its first frame.
	const [pendingUrl, showPendingUrl] = useState(() => pendingUrls.get(tab.id));
	const setPendingUrl = useCallback(
		(url: string | undefined) => {
			if (url) pendingUrls.set(tab.id, url);
			else pendingUrls.delete(tab.id);
			showPendingUrl(url);
		},
		[tab.id]
	);
	// Design Mode picks from the host's copy of the page, which the stream shows.
	if (!openedSites.has(tab.id) && /^https?:/.test(origin)) openedSites.set(tab.id, origin);
	const isOpened = openedSites.get(tab.id) === origin;
	const isIncognito = isEphemeralBrowserTab(tab);
	const streamed: 'incognito' | ForcedStream['reason'] | 'moved' | undefined = isIncognito
		? 'incognito'
		: forced?.origin === origin
			? forced.reason
			: tab.designMode
				? 'chosen'
				: isOpened || !/^https?:/.test(origin)
					? undefined
					: 'moved';
	const latest = useRef({ tab, onUpdateTab });
	latest.current = { tab, onUpdateTab };

	useEffect(() => {
		// The host drops a client's views with its connection, so open a new one.
		let connected = true;
		const listener = (event: Event) => {
			const now = (event as CustomEvent<{ state: string }>).detail.state === 'connected';
			if (now && !connected) setAttempt((value) => value + 1);
			connected = now;
		};
		window.addEventListener('maestro:bridge-state', listener);
		return () => window.removeEventListener('maestro:bridge-state', listener);
	}, []);

	useEffect(() => {
		if (streamed) {
			const isOutside =
				(streamed === 'moved' || streamed === 'incognito') && !mayBeLocal(latest.current.tab.url);
			const hasLeft = streamedTabs.get(tab.id)?.reason === 'left';
			setState({
				kind: 'stream',
				fallback: !isOutside ? streamed : hasLeft ? 'away' : null,
			});
			const at = livePaths.get(tab.id);
			livePaths.delete(tab.id);
			// Show the page the user was on, not the one the host's copy is still on.
			if (at && streamed === 'chosen' && at.origin + at.path !== latest.current.tab.url)
				setPendingUrl(at.origin + at.path);
			return;
		}
		if (!/^https?:/.test(origin)) {
			setState({ kind: 'stream', fallback: null });
			return;
		}
		const api = window.maestro.browserSession;
		let stopped = false;
		let openId: string | null = null;
		// On the stream by choice, the site needs no address. Otherwise this view may come back.
		const close = (id: string) => api.liveClose(id, streamedTabs.has(tab.id));
		// A stream stays up while this looks, so a page that only moved on does not blink.
		setState((current) => (current.kind === 'stream' ? current : { kind: 'checking' }));
		void (async () => {
			const session = useSessionStore
				.getState()
				.sessions.find((candidate) => candidate.browserTabs?.some((t) => t.id === tab.id));
			if (!session) throw new Error('Browser tab host session is unavailable');
			const open = () => {
				const at = livePaths.get(tab.id);
				return api.liveOpen(
					{ sessionId: session.id, tabId: tab.id },
					{
						pageOrigin: window.location.origin,
						...(at?.origin === origin ? { path: at.path } : {}),
						...(chosenSites.get(tab.id) === origin ? { publicAddressFor: origin } : {}),
					}
				);
			};
			let result = await open();
			while (!stopped && !result.ok && result.reason === 'starting') {
				if (!openId) setState({ kind: 'stream', fallback: 'starting' });
				openId = result.id;
				await pause(STARTING_POLL_MS);
				// Leaving closed what `openId` names.
				if (stopped) return;
				result = await open();
			}
			if (stopped) {
				// This answer came after the user left, and may have started an address again.
				if ('id' in result) void close(result.id).catch(() => {});
				return;
			}
			openId = null;
			if (!result.ok) {
				setState({
					kind: 'stream',
					fallback:
						result.reason === 'not-local' ||
						// The view says which machine it is; only a dev site needs the reason.
						(result.reason === 'other-machine' && !mayBeLocal(latest.current.tab.url))
							? null
							: result.reason,
				});
				return;
			}
			openId = result.id;
			// The host's tab may have moved on before this client heard of it. The user
			// opened the site shown here, and no other.
			const isShown = result.siteOrigin === origin;
			const reachable = !stopped && isShown && (await canReach(result));
			if (stopped || !reachable) {
				// An address that does not answer here is replaced the next time.
				void api.liveClose(result.id, !stopped && isShown).catch(() => {});
				openId = null;
			}
			if (stopped) return;
			setState(
				reachable
					? { kind: 'live', site: result }
					: {
							kind: 'stream',
							fallback: !isShown ? 'moved' : result.isPublic ? 'public-unreachable' : 'unreachable',
						}
			);
		})().catch(() => {
			if (!stopped) setState({ kind: 'stream', fallback: 'failed' });
		});
		return () => {
			stopped = true;
			if (openId) void close(openId).catch(() => {});
		};
	}, [tab.id, origin, streamed, attempt, setPendingUrl]);

	const force = useCallback(
		(reason: ForcedStream['reason']) => {
			const next = { origin: originOf(latest.current.tab.url), reason };
			streamedTabs.set(tab.id, next);
			chosenSites.delete(tab.id);
			setForced(next);
		},
		[tab.id]
	);
	const showStream = useCallback(() => force('chosen'), [force]);
	const block = useCallback(() => force('blocked'), [force]);
	/** Open the same site again: its address may be gone. */
	const reopen = useCallback(() => setAttempt((value) => value + 1), []);
	const showLive = useCallback(() => {
		streamedTabs.delete(tab.id);
		const chosen = originOf(latest.current.tab.url);
		openedSites.set(tab.id, chosen);
		chosenSites.set(tab.id, chosen);
		setForced(undefined);
		setPendingUrl(undefined);
		if (latest.current.tab.designMode) latest.current.onUpdateTab(tab.id, { designMode: false });
		setAttempt((value) => value + 1);
	}, [tab.id, setPendingUrl]);
	/** The page is on its way to another site, which only the stream can show. */
	const leave = useCallback(
		(url: string) => {
			livePaths.delete(tab.id);
			// Until the user asks for the live view: a login that comes back would leave again.
			force('left');
			if (latest.current.tab.requestedUrl)
				latest.current.onUpdateTab(tab.id, { requestedUrl: undefined });
			setPendingUrl(url);
		},
		[force, tab.id, setPendingUrl]
	);
	const setPath = useCallback(
		(siteOrigin: string, value: string) => {
			livePaths.set(tab.id, { origin: siteOrigin, path: value });
		},
		[tab.id]
	);

	// An address that someone asks for now is newer than the one still waiting.
	useEffect(() => {
		if (tab.requestedUrl) setPendingUrl(undefined);
	}, [tab.requestedUrl, setPendingUrl]);
	const streamTab = useMemo(
		() => (pendingUrl ? { ...tab, requestedUrl: tab.requestedUrl ?? pendingUrl } : tab),
		[tab, pendingUrl]
	);
	const updateStreamTab = useCallback(
		(tabId: string, updates: Partial<BrowserTab>) => {
			if ('requestedUrl' in updates && !updates.requestedUrl) setPendingUrl(undefined);
			latest.current.onUpdateTab(tabId, updates);
		},
		[setPendingUrl]
	);

	return { state, streamTab, updateStreamTab, showStream, showLive, block, reopen, leave, setPath };
}
