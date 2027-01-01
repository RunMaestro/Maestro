/**
 * The live view of a local dev site in the browser client: the real page in an
 * iframe, served by the host's live-site proxy (`src/main/live-site/`) from an
 * origin of its own. Every other URL is streamed (see `browserRelay.ts`).
 */

/** Everything under this path is the proxy's own, never the dev site's. */
export const LIVE_SITE_PREFIX = '/__maestro_live__';

/** Marks each message between the page's script and the view. */
export const LIVE_SITE_MESSAGE = 'maestro-live-site';

export interface LiveSiteOpenRequest {
	/** The origin the client loaded Maestro from: the only page that may frame the site. */
	pageOrigin: string;
	/** Path, query and hash to open. Default: the tab's own. */
	path?: string;
	/**
	 * The origin of the site the user chose Live for. If it has no other way to this
	 * browser, it may get a temporary public address. Never set for a tab that goes
	 * live by itself. The tab can have moved on since, and no other site gets one.
	 */
	publicAddressFor?: string;
}

/**
 * Why a tab cannot be live:
 * - `not-local`: its URL is not on this computer. Streaming is the normal view.
 * - `not-running`: nothing listens on the port.
 * - `separate-address`: the client came through a tunnel or a proxy, which has no second port,
 *   and did not ask for a public address.
 * - `starting`: the public address is not ready. Ask again.
 * - `no-address`: the host could not open one.
 * - `address-timeout`: Cloudflare did not publish it in time.
 * - `maestro`: the port is Maestro's own.
 */
export type LiveSiteRefusal =
	| 'not-local'
	/** The tab loads from the machine its agent runs on (see `browserTunnel.ts`). */
	| 'other-machine'
	| 'not-running'
	| 'separate-address'
	| 'starting'
	| 'no-address'
	| 'address-timeout'
	| 'maestro';

export type LiveSiteOpenResult =
	| { ok: false; reason: Exclude<LiveSiteRefusal, 'starting'> }
	/** `id`: what to close if the user does not wait. */
	| { ok: false; reason: 'starting'; id: string }
	| {
			ok: true;
			id: string;
			/** Load this in the iframe. It works once, and sets the view's cookie. */
			frameUrl: string;
			/** Answers 204 when this browser can reach the site. */
			probeUrl: string;
			/** The origin the page runs on. */
			frameOrigin: string;
			/** The dev site's real origin, for display. */
			siteOrigin: string;
			/** Where the page starts on the site. */
			path: string;
			/** It has a public address of its own, on another site than Maestro's. */
			isPublic: boolean;
	  };

export type LiveSiteExtractFormat = 'text' | 'innerText' | 'html';

/** Why a live page may show nothing, as its script saw it. */
export interface LiveSiteProblem {
	/**
	 * `error`: an uncaught error, with its text. `file`: a script or a style sheet did not
	 * load. `refused`: a request was answered 401 or 403. `service-worker`: one could not
	 * register. Over a public address Chromium asks for it without the access cookie.
	 */
	kind: 'error' | 'file' | 'refused' | 'service-worker';
	detail: string;
}

/** Whether the user can see anything of a live page yet. */
export interface LiveSiteStatus {
	isBlank: boolean;
	isLoading: boolean;
	/** How many files have arrived. */
	files: number;
	/** A file or a request the page waits for. Empty for none. */
	waiting: string;
	problem: LiveSiteProblem | null;
}

/** What the page tells the view. Written by the dev page: never trust a field. */
export type LiveSitePageMessage =
	| {
			type: 'location';
			path: string;
			title: string;
			canGoBack: boolean;
			canGoForward: boolean;
	  }
	/** The page could not reach this origin from the client. */
	| { type: 'unreachable'; origin: string }
	/** The page is on its way to another site. */
	| { type: 'leave'; url: string }
	| { type: 'content'; requestId: number; value: string }
	/** `started`: a new page. What the last one said no longer counts. */
	| ({ type: 'status'; started: boolean } & LiveSiteStatus)
	/** The browser did not keep the access cookie. */
	| { type: 'blocked' };

export type LiveSiteViewMessage =
	/** `report` asks the page that is loaded now to say where it is. */
	| { type: 'back' | 'forward' | 'reload' | 'report' }
	| { type: 'extract'; requestId: number; format: LiveSiteExtractFormat };

const MAX_MESSAGE_TEXT = 4_096;
/** What a notice can show of a page's own words. */
const MAX_STATUS_TEXT = 300;
const PROBLEM_KINDS: readonly unknown[] = ['error', 'file', 'refused', 'service-worker'];

/**
 * Read a message from a live page. The page is the dev site's code, so this keeps
 * only well-formed values: a path on its own site, a real http(s) address, text.
 */
export function parseLiveSiteMessage(data: unknown): LiveSitePageMessage | null {
	if (!data || typeof data !== 'object') return null;
	const message = data as Record<string, unknown>;
	if (message.source !== LIVE_SITE_MESSAGE) return null;
	const text = (value: unknown): value is string =>
		typeof value === 'string' && value.length <= MAX_MESSAGE_TEXT;
	if (message.type === 'location') {
		const { path, title } = message;
		// `//host` is an address of another site, not a path.
		if (!text(path) || !/^\/(?![/\\])/.test(path)) return null;
		return {
			type: 'location',
			path,
			title: text(title) ? title : '',
			canGoBack: message.canGoBack === true,
			canGoForward: message.canGoForward === true,
		};
	}
	if (message.type === 'unreachable' || message.type === 'leave') {
		const value = message.type === 'leave' ? message.url : message.origin;
		if (!text(value)) return null;
		let url: URL;
		try {
			url = new URL(value);
		} catch {
			return null;
		}
		if (message.type === 'unreachable')
			return url.host ? { type: 'unreachable', origin: `${url.protocol}//${url.host}` } : null;
		return /^https?:$/.test(url.protocol) ? { type: 'leave', url: url.href } : null;
	}
	if (message.type === 'status') {
		const short = (value: unknown) =>
			typeof value === 'string' ? value.slice(0, MAX_STATUS_TEXT) : '';
		const problem = message.problem as LiveSiteProblem | null | undefined;
		return {
			type: 'status',
			started: message.started === true,
			isBlank: message.isBlank === true,
			isLoading: message.isLoading === true,
			files: Number.isSafeInteger(message.files) ? (message.files as number) : 0,
			waiting: short(message.waiting),
			problem: PROBLEM_KINDS.includes(problem?.kind)
				? { kind: problem!.kind, detail: short(problem!.detail) }
				: null,
		};
	}
	if (message.type === 'blocked') return { type: 'blocked' };
	if (message.type === 'content')
		return typeof message.requestId === 'number' && typeof message.value === 'string'
			? { type: 'content', requestId: message.requestId, value: message.value }
			: null;
	return null;
}
