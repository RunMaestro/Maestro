/**
 * Live-site proxy: shows a dev site on this computer, as a real page, in a
 * Maestro browser client on another device.
 *
 * Why it is a listener of its own and not a route of the web server: a page on
 * the web server's origin could read Maestro's stored state, call its API and
 * open its WebSocket. On another port the browser keeps the two apart, and the
 * origin policy (`web-server/originPolicy.ts`) refuses the page's requests.
 *
 * Rules:
 * - A site opens only for a connected, authorized browser client, for a URL the
 *   host reports for one of its own browser tabs, and only when that URL is on
 *   this computer. The port is fixed then. No request can name another one.
 * - Every request needs the HttpOnly cookie that client was given. It stops
 *   working when the client disconnects, signs out or is revoked.
 * - Nothing listens while no view is open. Only a public address outlives its last
 *   view, for a few minutes, and answers nobody then.
 *
 * A browser that came through a tunnel or a proxy has no way to a second port. If
 * the user chose Live there, the site gets a tunnel of its own (`public-address.ts`).
 * Its address is on another site than Maestro's, so a browser keeps the access
 * cookie only as a partitioned one. `/ready` checks that it did.
 */

import { randomBytes } from 'node:crypto';
import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { Duplex } from 'node:stream';
import { isIP } from 'node:net';
import { constants, createBrotliCompress, createGzip } from 'node:zlib';
import { LIVE_SITE_PREFIX, type LiveSiteOpenResult } from '../../shared/liveSite';
import {
	openHttpListener,
	type ForwardingListener,
	type TlsCredentials,
} from '../utils/forwarding-listener';
import { negotiateAssetEncoding } from '../web-server/asset-compression';
import { logger } from '../utils/logger';
import { captureException } from '../utils/sentry';
import { buildBlockedPage, buildLeavePage, buildPageScript } from './page-script';
import {
	PublicAddressError,
	type PublicAddress,
	type PublicAddressFailure,
} from './public-address';
import {
	CROSS_SITE_COOKIE,
	createBodyRewriter,
	createOriginRewriter,
	dropForwardingHeaders,
	framePolicy,
	isRewritableBody,
	siteHostNames,
	toFrameCookie,
	toFrameResponseHeaders,
	toSiteRequestHeaders,
	type OriginRewriter,
} from './rewrite';
import {
	connectOptions,
	isLiveSiteRunning,
	resolveLiveSiteTarget,
	type LiveSiteTarget,
} from './target';

const LOG_CONTEXT = 'LiveSite';
const MAX_VIEWS = 20;
/** The iframe loads at once. A ticket that waited longer was not used by it. */
const TICKET_TTL_MS = 30_000;
/**
 * How long a public address is kept without a view. A phone that sleeps and a tab
 * that is not shown close their views, and a new address can take minutes.
 */
export const PUBLIC_IDLE_MS = 5 * 60_000;

export interface LiveSitesHost {
	/** The interface the web server listens on: a live site is never more exposed than Maestro. */
	bindAddress: () => string;
	/** The web server's own HTTPS listener, or null when it has none. */
	https: () => { port: number; tls: TlsCredentials } | null;
	/** Ports that serve Maestro itself. */
	ownPorts: () => number[];
	/** False from the moment the web server starts to stop. */
	isRunning: () => boolean;
	/** Give a port on loopback a public address. */
	openPublicAddress: (port: number, onLost: () => void) => PublicAddress;
}

export interface LiveSiteOpenOptions {
	clientId: string;
	tabId: string;
	/** Asked on every request, so a revoked login ends the view too. */
	isAuthorized: () => boolean;
	url: string;
	pageOrigin: string;
	path?: string;
	/** The site the user chose Live for, which may get a public address if it needs one. */
	publicAddressFor?: string;
	/** The browser is connected to Maestro's own HTTPS listener, not through something in front of it. */
	overHttps?: boolean;
}

interface View {
	id: string;
	clientId: string;
	isAuthorized: () => boolean;
	pageOrigin: string;
	frameOrigin: string;
	rewriter: OriginRewriter;
	path: string;
	ticket: string | null;
	ticketExpires: number;
	/** Its access cookie, once the iframe has used the ticket. No other view shares it. */
	cookie: string | null;
	/** What it let in and is still open. */
	open: Set<{ destroy: () => unknown }>;
}

/** How browsers reach a site: a port beside Maestro's own, HTTP or HTTPS, or a public address. */
type Route = 'http' | 'https' | 'public';

interface Site {
	key: string;
	target: LiveSiteTarget;
	route: Route;
	listener: ForwardingListener;
	address: PublicAddress | null;
	/** What became of the public address: nothing yet, its origin, or why there is none. */
	publicOrigin: string | null;
	failure: PublicAddressFailure | null;
	idleTimer: NodeJS.Timeout | null;
	/** Tabs that wait for the public address, by what each of them closes to stop waiting. */
	waiting: Map<string, Pick<LiveSiteOpenOptions, 'clientId' | 'tabId'>>;
	views: Map<string, View>;
	stopped: boolean;
}

interface Admission {
	/** Every view whose cookie the request has. Tabs of one browser send each other's. */
	views: View[];
	/** The one that answers. */
	view: View;
}

/** A cookie in a frame on another site needs all of these. `Partitioned` also keeps it to Maestro's own page. */
const accessCookieAttributes = (route: Route) =>
	`; Path=/; HttpOnly; ${
		route === 'public' ? CROSS_SITE_COOKIE : `SameSite=Strict${route === 'https' ? '; Secure' : ''}`
	}`;

const cookiePrefix = (site: Site) => `maestro_live_${site.listener.port}_`;

/** The site's access cookies in a request, as `[name, value]`. */
function readAccessCookies(site: Site, request: IncomingMessage): [string, string][] {
	return (request.headers.cookie ?? '')
		.split(';')
		.map((pair) => pair.trim())
		.filter((pair) => pair.startsWith(cookiePrefix(site)) && pair.includes('='))
		.map((pair) => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]);
}

/** What a tab that asks again already waits with. */
function waitOf(site: Site, { clientId, tabId }: LiveSiteOpenOptions): string | undefined {
	return [...site.waiting].find(([, tab]) => tab.clientId === clientId && tab.tabId === tabId)?.[0];
}

/** A page load, as opposed to a request the page makes. Browsers send `Sec-Fetch-Dest` only to secure origins. */
function isPageLoad(request: IncomingMessage): boolean {
	const destination = request.headers['sec-fetch-dest'];
	if (destination) return destination === 'document' || destination === 'iframe';
	return request.headers.accept?.startsWith('text/html') === true;
}

/** Fast settings: this runs for every load. A server can send a page or JSON in parts, which then must not wait. */
function createCompressor(encoding: 'br' | 'gzip', inParts: boolean) {
	if (encoding === 'gzip')
		return createGzip({ level: 4, flush: inParts ? constants.Z_SYNC_FLUSH : undefined });
	return createBrotliCompress({
		flush: inParts ? constants.BROTLI_OPERATION_FLUSH : undefined,
		params: { [constants.BROTLI_PARAM_QUALITY]: 4 },
	});
}

/**
 * Whether the live page itself made the request. Another port on this host is the
 * same site to a browser, so a request from a page there carries the cookie too.
 * A page load without a referrer has to pass: Maestro's own first load and a
 * reload look like that. A page elsewhere on this host can therefore cause a
 * load, but not read it (see `Cross-Origin-Resource-Policy` in `rewrite.ts`).
 */
function isFromOwnPage(request: IncomingMessage, frameOrigin: string): boolean {
	const { origin, referer } = request.headers;
	if (origin !== undefined && origin !== frameOrigin) return false;
	if (referer && !referer.startsWith(`${frameOrigin}/`)) return false;
	// Maestro's own page loads the frame.
	if (isPageLoad(request)) return true;
	const site = request.headers['sec-fetch-site'];
	if (site === 'same-site' || site === 'cross-site') return false;
	return true;
}

function refuse(response: ServerResponse, status: number, message: string): void {
	response.writeHead(status, {
		'content-type': 'text/plain; charset=utf-8',
		'cache-control': 'no-store',
	});
	response.end(message);
}

function refuseUpgrade(socket: Duplex, status: string): void {
	socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

/** `path` on `origin`, or null when it names another site (`//host`, `https://host`). */
function pathOn(origin: string, path: string): string | null {
	try {
		const url = new URL(path, origin);
		return url.origin === origin ? url.pathname + url.search + url.hash : null;
	} catch {
		return null;
	}
}

export class LiveSites {
	private sites = new Map<string, Promise<Site>>();
	/** The port each site had last. Its storage and cookies belong to that origin. */
	private lastPorts = new Map<string, number>();

	/** Opens still under way. One that its client did not wait for must not add a view. */
	private opening = new Set<{ clientId: string; isCancelled: boolean }>();

	constructor(private host: LiveSitesHost) {}

	async open(options: LiveSiteOpenOptions): Promise<LiveSiteOpenResult> {
		const attempt = { clientId: options.clientId, isCancelled: false };
		this.opening.add(attempt);
		try {
			return await this.openView({
				...options,
				isAuthorized: () => !attempt.isCancelled && options.isAuthorized(),
			});
		} finally {
			this.opening.delete(attempt);
		}
	}

	private async openView(options: LiveSiteOpenOptions): Promise<LiveSiteOpenResult> {
		const page = new URL(options.pageOrigin);
		if (page.protocol !== 'http:' && page.protocol !== 'https:')
			throw new Error('Invalid page origin');
		const target = await resolveLiveSiteTarget(options.url);
		if (!target) return { ok: false, reason: 'not-local' };
		const https = this.host.https();
		// An HTTPS page cannot frame an HTTP one, and only Maestro's own HTTPS listener
		// has a certificate to share. Anything else in front of it forwards one port.
		// A tunnel has port 443 too, so the port alone does not tell.
		const isOwnHttps =
			options.overHttps === true && https !== null && (page.port || '443') === String(https.port);
		const route: Route = page.protocol === 'http:' ? 'http' : isOwnHttps ? 'https' : 'public';
		if (route === 'public' && options.publicAddressFor !== target.origin)
			return { ok: false, reason: 'separate-address' };
		if (await this.isOwnPort(target.port)) return { ok: false, reason: 'maestro' };
		if (!(await isLiveSiteRunning(target))) return { ok: false, reason: 'not-running' };

		if (!this.host.isRunning()) throw new Error('The web interface is stopping');
		// A public address outlives the request, so nobody who is gone may open one.
		if (route === 'public' && !options.isAuthorized())
			throw new Error('Browser client disconnected');

		let site: Site;
		// The last view may close the site while this one waits for it.
		do site = await this.site(target, route, route === 'https' ? https!.tls : undefined);
		while (site.stopped);
		if (route === 'public') {
			this.keepAddress(site);
			if (site.failure) {
				await this.stopSite(site);
				return { ok: false, reason: site.failure };
			}
			if (!site.publicOrigin) {
				const waitId = waitOf(site, options) ?? randomBytes(16).toString('hex');
				site.waiting.set(waitId, { clientId: options.clientId, tabId: options.tabId });
				return { ok: false, reason: 'starting', id: waitId };
			}
			site.waiting.delete(waitOf(site, options) ?? '');
		}
		try {
			if (site.views.size >= MAX_VIEWS) throw new Error('Too many live views of this site');
			if (!options.isAuthorized()) throw new Error('Browser client disconnected');
			const frameOrigin =
				site.publicOrigin ?? `${page.protocol}//${page.hostname}:${site.listener.port}`;
			const id = randomBytes(16).toString('hex');
			const ticket = randomBytes(32).toString('hex');
			const ownPath = pathOn(target.origin, new URL(options.url).href) ?? '/';
			const path = (options.path && pathOn(target.origin, options.path)) || ownPath;
			site.views.set(id, {
				id,
				clientId: options.clientId,
				isAuthorized: options.isAuthorized,
				pageOrigin: page.origin,
				frameOrigin,
				rewriter: createOriginRewriter(target, frameOrigin),
				path,
				ticket,
				ticketExpires: Date.now() + TICKET_TTL_MS,
				cookie: null,
				open: new Set(),
			});
			return {
				ok: true,
				id,
				frameUrl: `${frameOrigin}${LIVE_SITE_PREFIX}/start?ticket=${ticket}`,
				probeUrl: `${frameOrigin}${LIVE_SITE_PREFIX}/probe?ticket=${ticket}`,
				frameOrigin,
				siteOrigin: target.origin,
				path,
				isPublic: route === 'public',
			};
		} catch (error) {
			await this.stopIfUnused(site);
			throw error;
		}
	}

	/** `endAddress`: the user is done with the site, so its public address goes with the last view. */
	async close(clientId: string, id: string, { endAddress = false } = {}): Promise<void> {
		for (const site of await this.openSites()) {
			const view = site.views.get(id);
			if (view?.clientId === clientId) await this.release(site, [view]);
			else if (site.waiting.get(id)?.clientId === clientId) site.waiting.delete(id);
			else continue;
			if (endAddress && site.views.size === 0 && site.waiting.size === 0) await this.stopSite(site);
		}
	}

	async closeClient(clientId: string): Promise<void> {
		for (const attempt of this.opening)
			if (attempt.clientId === clientId) attempt.isCancelled = true;
		for (const site of await this.openSites()) {
			for (const [id, tab] of site.waiting) if (tab.clientId === clientId) site.waiting.delete(id);
			await this.release(
				site,
				[...site.views.values()].filter((view) => view.clientId === clientId)
			);
		}
	}

	/** Close every site, or only those served over HTTPS. */
	async stop({ secureOnly = false } = {}): Promise<void> {
		if (!secureOnly) for (const attempt of this.opening) attempt.isCancelled = true;
		for (const site of await this.openSites())
			if (site.route === 'https' || !secureOnly) await this.stopSite(site);
	}

	/** Use the web server's new certificate. */
	async setCredentials(tls: TlsCredentials): Promise<void> {
		for (const site of await this.openSites())
			if (site.route === 'https') site.listener.setCredentials(tls);
	}

	private async openSites(): Promise<Site[]> {
		const settled = await Promise.allSettled(this.sites.values());
		return settled.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
	}

	private async isOwnPort(port: number): Promise<boolean> {
		if (this.host.ownPorts().includes(port)) return true;
		return (await this.openSites()).some((site) => site.listener.port === port);
	}

	private async release(site: Site, views: View[]): Promise<void> {
		for (const view of views) site.views.delete(view.id);
		const kept = [...site.views.values()];
		for (const stream of views.flatMap((view) => [...view.open]))
			if (!kept.some((view) => view.open.has(stream))) stream.destroy();
		await this.stopIfUnused(site);
	}

	private async stopIfUnused(site: Site): Promise<void> {
		if (site.views.size > 0 || site.stopped) return;
		if (site.address) this.keepAddress(site);
		else await this.stopSite(site);
	}

	/** End a site with every view of it. */
	private async stopSite(site: Site): Promise<void> {
		if (site.stopped) return;
		site.stopped = true;
		this.sites.delete(site.key);
		if (site.idleTimer) clearTimeout(site.idleTimer);
		site.address?.stop();
		await this.release(site, [...site.views.values()]);
		await site.listener.stop();
	}

	/** Start the time that a public address has without a view. */
	private keepAddress(site: Site): void {
		if (site.idleTimer) clearTimeout(site.idleTimer);
		site.idleTimer = setTimeout(() => {
			if (site.views.size === 0) void this.stopSite(site);
		}, PUBLIC_IDLE_MS);
	}

	private site(
		target: LiveSiteTarget,
		route: Route,
		tls: TlsCredentials | undefined
	): Promise<Site> {
		const key = `${route} ${target.origin}`;
		const existing = this.sites.get(key);
		if (existing) return existing;
		const opening = this.listen(key, target, route, tls);
		this.sites.set(key, opening);
		opening.catch(() => this.sites.delete(key));
		return opening;
	}

	private async listen(
		key: string,
		target: LiveSiteTarget,
		route: Route,
		tls: TlsCredentials | undefined
	): Promise<Site> {
		const site: Omit<Site, 'listener'> & { listener?: ForwardingListener } = {
			key,
			target,
			route,
			address: null,
			publicOrigin: null,
			failure: null,
			idleTimer: null,
			waiting: new Map(),
			views: new Map(),
			stopped: false,
		};
		const bind = (port: number) =>
			openHttpListener(
				{
					request: (request, response) =>
						this.guard(response, () => this.handle(site as Site, request, response)),
					upgrade: (request, socket, head) =>
						this.guard(socket, () => this.handleUpgrade(site as Site, request, socket, head)),
				},
				{
					// Only cloudflared, on this computer, connects to a public site's port.
					address: route === 'public' ? '127.0.0.1' : this.host.bindAddress(),
					port,
					tls,
					label: 'Live site',
					logContext: LOG_CONTEXT,
					operation: 'live-site:error',
				}
			);
		const lastPort = this.lastPorts.get(key);
		// Something else may have taken the old port since.
		site.listener = lastPort ? await bind(lastPort).catch(() => bind(0)) : await bind(0);
		this.lastPorts.set(key, site.listener.port);
		if (route === 'public') this.openAddress(site as Site);
		return site as Site;
	}

	private openAddress(site: Site): void {
		site.address = this.host.openPublicAddress(site.listener.port, () => void this.stopSite(site));
		site.address.ready.then(
			(origin) => {
				site.publicOrigin = origin;
			},
			(error) => {
				if (site.stopped) return;
				logger.warn(`No public address for a live site: ${String(error)}`, LOG_CONTEXT);
				if (!(error instanceof PublicAddressError))
					void captureException(error, { operation: 'live-site:public-address' });
				// The next time the browser asks, it gets this answer.
				site.failure = error instanceof PublicAddressError ? error.reason : 'no-address';
			}
		);
	}

	/** The views a request belongs to, or null when its cookies give no access. */
	private admit(site: Site, request: IncomingMessage): Admission | null {
		const cookies = new Set(readAccessCookies(site, request).map(([, value]) => value));
		const views = [...site.views.values()].filter(
			(view) =>
				view.cookie !== null &&
				cookies.has(view.cookie) &&
				new URL(view.frameOrigin).host === request.headers.host &&
				view.isAuthorized()
		);
		return views.length > 0 ? { views, view: views[0] } : null;
	}

	/** End `stream` with the last view that let it in. */
	private track(views: View[], stream: Duplex | ServerResponse): void {
		for (const view of views) view.open.add(stream);
		stream.once('close', () => {
			for (const view of views) view.open.delete(stream);
		});
	}

	private handle(site: Site, request: IncomingMessage, response: ServerResponse): void {
		const url = request.url ?? '/';
		if (!url.startsWith('/')) return refuse(response, 400, 'Bad request');
		if (url.startsWith(`${LIVE_SITE_PREFIX}/`)) return this.handleOwn(site, request, response, url);
		const admission = this.admit(site, request);
		if (!admission) return refuse(response, 403, 'This live view has ended. Reload the tab.');
		if (!isFromOwnPage(request, admission.view.frameOrigin))
			return refuse(response, 403, 'Cross-origin request refused');
		this.forward(site, admission, request, response);
	}

	/** Run `step` for a request. The other side wrote what it reads, so a throw ends that request only. */
	private guard(stream: { destroy: () => unknown }, step: () => void): void {
		try {
			step();
		} catch (error) {
			logger.warn(`Live site request failed: ${String(error)}`, LOG_CONTEXT);
			void captureException(error, { operation: 'live-site:request' });
			stream.destroy();
		}
	}

	/** The proxy's own paths: the reachability check, the way in, and the page script. */
	private handleOwn(
		site: Site,
		request: IncomingMessage,
		response: ServerResponse,
		url: string
	): void {
		const { pathname, searchParams } = new URL(url, 'http://live-site');
		const name = pathname.slice(LIVE_SITE_PREFIX.length);
		if (name === '/page.js') {
			const admission = this.admit(site, request);
			if (!admission) return refuse(response, 403, 'This live view has ended.');
			response.writeHead(200, {
				'content-type': 'text/javascript; charset=utf-8',
				'cache-control': 'no-store',
			});
			response.end(
				buildPageScript({
					pageOrigin: admission.view.pageOrigin,
					siteHosts: siteHostNames(site.target),
					sitePort: String(site.target.port),
					isCrossSite: site.route === 'public',
				})
			);
			return;
		}
		if (name === '/ready' && site.route === 'public') {
			const id = searchParams.get('view');
			const view = this.admit(site, request)?.views.find((candidate) => candidate.id === id);
			if (view) {
				response.writeHead(302, {
					location: view.frameOrigin + view.path,
					'cache-control': 'no-store',
					'referrer-policy': 'no-referrer',
				});
				response.end();
				return;
			}
			response.writeHead(403, {
				'content-type': 'text/html; charset=utf-8',
				'cache-control': 'no-store',
				'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'",
			});
			response.end(buildBlockedPage());
			return;
		}
		const ticket = searchParams.get('ticket');
		const view = [...site.views.values()].find(
			(candidate) => candidate.ticket !== null && candidate.ticket === ticket
		);
		if (!view || view.ticketExpires < Date.now() || !view.isAuthorized())
			return refuse(response, 403, 'This link has expired.');
		if (name === '/probe') {
			response.writeHead(204, {
				'access-control-allow-origin': view.pageOrigin,
				'cache-control': 'no-store',
			});
			response.end();
			return;
		}
		if (name !== '/start') return refuse(response, 404, 'Not found');
		view.ticket = null;
		view.cookie = randomBytes(32).toString('hex');
		const attributes = accessCookieAttributes(site.route);
		const current = new Set([...site.views.values()].map((other) => other.cookie));
		const ended = readAccessCookies(site, request).filter(([, value]) => !current.has(value));
		response.setHeader('set-cookie', [
			`${cookiePrefix(site)}${view.id.slice(0, 8)}=${view.cookie}${attributes}`,
			...ended.map(([name]) => `${name}=; Max-Age=0${attributes}`),
		]);
		const headers = {
			// Absolute: a path that starts with two slashes would name another host.
			location:
				view.frameOrigin +
				(site.route === 'public' ? `${LIVE_SITE_PREFIX}/ready?view=${view.id}` : view.path),
			'cache-control': 'no-store',
			'referrer-policy': 'no-referrer',
		};
		response.writeHead(302, headers);
		response.end();
	}

	private send(site: Site, view: View, request: IncomingMessage, upgrade?: string) {
		const { target } = site;
		const headers = toSiteRequestHeaders(request.headers, target, view.frameOrigin);
		if (site.route === 'public') dropForwardingHeaders(headers);
		if (upgrade) Object.assign(headers, { connection: 'Upgrade', upgrade });
		const options = {
			...connectOptions(target),
			method: request.method,
			path: request.url,
			headers,
			agent: false as const,
		};
		if (!target.secure) return httpRequest(options);
		return httpsRequest({
			...options,
			...(isIP(target.hostname) ? {} : { servername: target.hostname }),
			// Dev certificates are self-signed, and this connection never leaves the computer.
			rejectUnauthorized: false,
		});
	}

	private forward(
		site: Site,
		{ views, view }: Admission,
		request: IncomingMessage,
		response: ServerResponse
	): void {
		const upstream = this.send(site, view, request);
		this.track(views, response);
		response.once('close', () => upstream.destroy());
		upstream.once('error', () => {
			if (response.headersSent) response.destroy();
			else if (!response.destroyed)
				refuse(response, 502, `Nothing answers at ${site.target.origin}.`);
		});
		upstream.once('response', (answer) =>
			this.guard(response, () => this.answer(site, view, request, answer, response))
		);
		request.pipe(upstream);
	}

	private answer(
		site: Site,
		view: View,
		request: IncomingMessage,
		answer: IncomingMessage,
		response: ServerResponse
	): void {
		const status = answer.statusCode ?? 0;
		if (status < 200 || status > 999) {
			answer.resume();
			return refuse(response, 502, 'The dev server sent an invalid answer.');
		}
		const nonce = randomBytes(16).toString('hex');
		const headers = toFrameResponseHeaders(answer.headers, view.rewriter, {
			secure: site.route !== 'http',
			pageOrigin: view.pageOrigin,
			isCrossSite: site.route === 'public',
			pageScript: { url: `${view.frameOrigin}${LIVE_SITE_PREFIX}/page.js`, nonce },
		});
		const pageLoad = isPageLoad(request);
		const away = pageLoad && this.redirectAway(view, status, headers.location);
		if (away) {
			answer.resume();
			response.writeHead(200, {
				'content-type': 'text/html; charset=utf-8',
				'cache-control': 'no-store',
				'content-security-policy': framePolicy(view.pageOrigin).join('; '),
				...(headers['set-cookie'] ? { 'set-cookie': headers['set-cookie'] } : {}),
			});
			response.end(buildLeavePage(away, view.pageOrigin));
			return;
		}
		answer.once('error', () => response.destroy());
		if (!isRewritableBody(request.method, status, answer.headers)) {
			response.writeHead(status, headers);
			answer.pipe(response);
			return;
		}
		delete headers['content-length'];
		// The dev server sends plain text, and the way to Cloudflare is the computer's upload.
		const encoding =
			site.route === 'public' ? negotiateAssetEncoding(request.headers['accept-encoding']) : null;
		if (encoding) {
			headers['content-encoding'] = encoding;
			headers.vary = headers.vary ? `${headers.vary}, Accept-Encoding` : 'Accept-Encoding';
		}
		response.writeHead(status, headers);
		const isHtml = /html/i.test(answer.headers['content-type'] ?? '');
		const tag =
			pageLoad && isHtml
				? `<script src="${LIVE_SITE_PREFIX}/page.js" nonce="${nonce}"></script>`
				: undefined;
		const inParts = !/javascript|css/i.test(answer.headers['content-type'] ?? '');
		const body = answer.pipe(createBodyRewriter(view.rewriter, tag));
		(encoding ? body.pipe(createCompressor(encoding, inParts)) : body).pipe(response);
	}

	/** Where a redirect goes when it leaves the dev site. */
	private redirectAway(view: View, status: number, location: unknown): string | null {
		if (status < 300 || status > 399 || typeof location !== 'string') return null;
		try {
			const url = new URL(location, view.frameOrigin);
			return url.origin === view.frameOrigin ? null : url.href;
		} catch {
			return null;
		}
	}

	/** WebSockets: hot reload, and the site's own. */
	private handleUpgrade(site: Site, request: IncomingMessage, socket: Duplex, head: Buffer): void {
		socket.on('error', () => socket.destroy());
		const admission = this.admit(site, request);
		// Browsers always name the page that opens a WebSocket, and CORS does not guard one.
		if (!admission || request.headers.origin !== admission.view.frameOrigin)
			return refuseUpgrade(socket, '403 Forbidden');
		const { views, view } = admission;
		const upstream = this.send(site, view, request, request.headers.upgrade ?? 'websocket');
		this.track(views, socket);
		socket.once('close', () => upstream.destroy());
		upstream.once('error', () => refuseUpgrade(socket, '502 Bad Gateway'));
		upstream.once('response', (answer) => {
			answer.resume();
			refuseUpgrade(socket, `${answer.statusCode} ${answer.statusMessage}`);
		});
		upstream.once('upgrade', (answer, siteSocket, siteHead) => {
			const lines = [`HTTP/1.1 101 ${answer.statusMessage ?? 'Switching Protocols'}`];
			for (let i = 0; i < answer.rawHeaders.length; i += 2) {
				const name = answer.rawHeaders[i];
				const value =
					name.toLowerCase() === 'set-cookie'
						? toFrameCookie(answer.rawHeaders[i + 1], {
								secure: site.route !== 'http',
								isCrossSite: site.route === 'public',
							})
						: answer.rawHeaders[i + 1];
				if (value !== null) lines.push(`${name}: ${value}`);
			}
			socket.write(`${lines.join('\r\n')}\r\n\r\n`);
			if (siteHead.length > 0) socket.write(siteHead);
			if (head.length > 0) siteSocket.write(head);
			siteSocket.on('error', () => socket.destroy());
			siteSocket.once('close', () => socket.destroy());
			socket.once('close', () => siteSocket.destroy());
			siteSocket.pipe(socket).pipe(siteSocket);
		});
		upstream.end();
	}
}
