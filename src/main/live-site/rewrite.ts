/**
 * What changes between a dev site and its live view: the origin it runs on. The
 * dev server must see its own origin and no cookie of Maestro's, and the page
 * must see the proxy's origin where the server wrote its own.
 */

import type { IncomingHttpHeaders, OutgoingHttpHeaders } from 'node:http';
import { Transform } from 'node:stream';
import type { LiveSiteTarget } from './target';

/** Sent on every proxied request. Maestro's own servers refuse it (see WebServer). */
export const LIVE_SITE_HEADER = 'x-maestro-live-site';

/** Cookies ignore the port, so the browser sends Maestro's own to the proxy as well. */
const MAESTRO_COOKIE = /^maestro_/i;

const HOP_BY_HOP = [
	'connection',
	'keep-alive',
	'proxy-authenticate',
	'proxy-authorization',
	'proxy-connection',
	'te',
	'trailer',
	'transfer-encoding',
	'upgrade',
];

/** Response headers about the host, not the page. `Clear-Site-Data` would end Maestro's login. */
const DROPPED_RESPONSE_HEADERS = [
	'x-frame-options',
	'strict-transport-security',
	'clear-site-data',
	'alt-svc',
];

/** What a tunnel adds. The dev server must see the request as its own computer's. */
const FORWARDING_HEADER = /^(cf-|cdn-loop$|x-forwarded-|x-real-ip$|true-client-ip$|forwarded$)/;

export function dropForwardingHeaders(headers: OutgoingHttpHeaders): void {
	for (const name of Object.keys(headers)) if (FORWARDING_HEADER.test(name)) delete headers[name];
}

const REWRITTEN_TYPES =
	/^(text\/(html|css|javascript)|application\/(javascript|x-javascript|json|xhtml\+xml))\b/i;

/** Names that all mean "this computer", so the same port on them is the same server. */
const LOOPBACK_NAMES = ['localhost', '127.0.0.1', '[::1]', '0.0.0.0'];

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function siteHostNames(target: LiveSiteTarget): string[] {
	return [...new Set([...LOOPBACK_NAMES, new URL(target.origin).hostname])];
}

/** Hop-by-hop headers are for one connection: the usual ones, and those that `Connection` names. */
function withoutHopByHop(headers: IncomingHttpHeaders): IncomingHttpHeaders {
	const kept = { ...headers };
	for (const name of HOP_BY_HOP) delete kept[name];
	for (const name of (headers.connection ?? '').split(',')) delete kept[name.trim().toLowerCase()];
	return kept;
}

/** Replaces the dev site's origin with the one the page runs on. */
export interface OriginRewriter {
	replace(text: string): string;
	/** Where the unfinished end of `text` starts, which the next chunk may complete. */
	holdFrom(text: string): number;
}

export function createOriginRewriter(target: LiveSiteTarget, frameOrigin: string): OriginRewriter {
	const frame = new URL(frameOrigin);
	const secure = frame.protocol === 'https:';
	const isDefaultPort = target.port === (target.secure ? 443 : 80);
	const names = siteHostNames(target).map(escapeRegExp).join('|');
	// The slashes may be escaped, as in JSON. A default port may be left out.
	const port = isDefaultPort ? `(:${target.port})?(?![\\w.:-])` : `(:${target.port})(?!\\d)`;
	const pattern = new RegExp(`((?:https?|wss?):)?(\\\\?/\\\\?/)(?:${names})${port}`, 'gi');
	const longest =
		'https:\\/\\/'.length + Math.max(...siteHostNames(target).map((n) => n.length)) + 6;
	return {
		replace: (text) =>
			text.replace(pattern, (match, scheme: string | undefined, slashes: string, port?: string) => {
				if (!scheme) return `${slashes}${frame.host}`;
				// Without a port, the other scheme means another server.
				if (!port && /s:$/i.test(scheme) !== target.secure) return match;
				const base = scheme.toLowerCase().startsWith('ws') ? 'ws' : 'http';
				return `${base}${secure ? 's' : ''}:${slashes}${frame.host}`;
			}),
		holdFrom: (text) => {
			const from = Math.max(0, text.length - longest);
			const partial = /[hw/\\][\w:/\\.[\]-]*$/i.exec(text.slice(from));
			if (!partial) return text.length;
			const at = from + partial.index;
			// That start may be inside an address that began before the window.
			pattern.lastIndex = Math.max(0, at - 2 * longest);
			for (let match = pattern.exec(text); match && match.index < at; match = pattern.exec(text))
				if (match.index + match[0].length > at) return match.index;
			return at;
		},
	};
}

/** Cookies for the dev server: all but Maestro's. */
function siteCookies(header: string | undefined): string | undefined {
	if (!header) return undefined;
	const kept = header
		.split(';')
		.map((pair) => pair.trim())
		.filter((pair) => pair && !MAESTRO_COOKIE.test(pair));
	return kept.length > 0 ? kept.join('; ') : undefined;
}

export function toSiteRequestHeaders(
	headers: IncomingHttpHeaders,
	target: LiveSiteTarget,
	frameOrigin: string
): OutgoingHttpHeaders {
	const given = withoutHopByHop(headers);
	const out: OutgoingHttpHeaders = { ...given };
	out.host = target.host;
	// The body is read on the way back.
	out['accept-encoding'] = 'identity';
	out[LIVE_SITE_HEADER] = '1';
	const cookie = siteCookies(given.cookie);
	if (cookie) out.cookie = cookie;
	else delete out.cookie;
	if (headers.origin === frameOrigin) out.origin = target.origin;
	if (headers.referer?.startsWith(`${frameOrigin}/`))
		out.referer = target.origin + headers.referer.slice(frameOrigin.length);
	return out;
}

const CROSS_SITE_ATTRIBUTES = ['samesite', 'secure', 'partitioned'];
/** What a cookie needs in a frame on another site than the page around it. */
export const CROSS_SITE_COOKIE = 'SameSite=None; Secure; Partitioned';

/** One `Set-Cookie` for the proxy's origin, or null for a name that belongs to Maestro. */
export function toFrameCookie(
	cookie: string,
	{ secure, isCrossSite }: { secure: boolean; isCrossSite: boolean }
): string | null {
	const [pair, ...attributes] = cookie.split(';').map((part) => part.trim());
	if (MAESTRO_COOKIE.test(pair)) return null;
	const kept = attributes.filter((attribute) => {
		const name = attribute.split('=', 1)[0].trim().toLowerCase();
		// The page is on another host now, and a browser drops a Secure cookie over HTTP.
		if (name === 'domain') return false;
		if (isCrossSite) return !CROSS_SITE_ATTRIBUTES.includes(name);
		return secure || (name !== 'secure' && name !== 'partitioned');
	});
	return [
		pair,
		...kept.map((attribute) =>
			!secure && /^samesite\s*=\s*none$/i.test(attribute) ? 'SameSite=Lax' : attribute
		),
		// A browser drops any other cookie of a frame on another site.
		...(isCrossSite ? [CROSS_SITE_COOKIE] : []),
	].join('; ');
}

/** The script the proxy adds, as a page's own policy can name it. */
export interface PageScriptSource {
	url: string;
	nonce: string;
}

/** Let the proxy's script run under the page's policy, and change nothing for the page's own scripts. */
function allowPageScript(directives: string[], { url, nonce }: PageScriptSource): string[] {
	const find = (name: string) =>
		directives.findIndex((directive) => directive.split(/\s/, 1)[0].toLowerCase() === name);
	// The first of these that a policy has decides about a script element.
	const index = ['script-src-elem', 'script-src', 'default-src'].map(find).find((at) => at >= 0);
	if (index === undefined) return directives;
	const [name, ...sources] = directives[index].split(/\s+/);
	const has = (source: string) => sources.some((value) => value.toLowerCase() === source);
	// With strict-dynamic a browser ignores addresses. Elsewhere a nonce would turn off 'unsafe-inline'.
	const isStrict = has("'strict-dynamic'");
	if (!isStrict && has("'self'")) return directives;
	// A policy cannot name an IPv6 address.
	const source = isStrict ? `'nonce-${nonce}'` : url.includes('[') ? "'self'" : url;
	const allowed = [...sources.filter((value) => !/^'none'$/i.test(value)), source].join(' ');
	return name.toLowerCase() === 'default-src'
		? [...directives, `script-src ${allowed}`]
		: directives.map((directive, at) => (at === index ? `${name} ${allowed}` : directive));
}

function toFrameCsp(
	policy: string,
	rewriter: OriginRewriter,
	{ secure, pageScript }: { secure: boolean; pageScript: PageScriptSource }
): string {
	const directives = rewriter
		.replace(policy)
		.split(';')
		.map((directive) => directive.trim())
		.filter((directive) => {
			const name = directive.split(/\s/, 1)[0].toLowerCase();
			if (!name || name === 'frame-ancestors') return false;
			return secure || (name !== 'upgrade-insecure-requests' && name !== 'block-all-mixed-content');
		});
	return allowPageScript(directives, pageScript).join('; ');
}

/** Only the Maestro page may frame the site. CSP cannot name an IPv6 address, so there the cookie alone decides. */
export function framePolicy(pageOrigin: string): string[] {
	return pageOrigin.includes('[') ? [] : [`frame-ancestors ${pageOrigin}`];
}

export function toFrameResponseHeaders(
	headers: IncomingHttpHeaders,
	rewriter: OriginRewriter,
	options: {
		secure: boolean;
		pageOrigin: string;
		isCrossSite: boolean;
		pageScript: PageScriptSource;
	}
): OutgoingHttpHeaders {
	const given = withoutHopByHop(headers);
	const out: OutgoingHttpHeaders = { ...given };
	for (const name of DROPPED_RESPONSE_HEADERS) delete out[name];
	for (const name of ['location', 'content-location', 'refresh', 'link'] as const) {
		const value = given[name];
		if (typeof value === 'string') out[name] = rewriter.replace(value);
	}
	const allowed = given['access-control-allow-origin'];
	if (allowed) out['access-control-allow-origin'] = rewriter.replace(allowed);
	const cookies = (given['set-cookie'] ?? [])
		.map((cookie) => toFrameCookie(cookie, options))
		.filter((cookie) => cookie !== null);
	if (cookies.length > 0) out['set-cookie'] = cookies;
	else delete out['set-cookie'];
	// Node joins repeated policies with a comma; each one stays a policy of its own.
	const policies = [given['content-security-policy'] ?? []]
		.flat()
		.flatMap((value) => value.split(','))
		.map((policy) => toFrameCsp(policy, rewriter, options))
		.filter(Boolean);
	const policy = [...policies, ...framePolicy(options.pageOrigin)].join(', ');
	if (policy) out['content-security-policy'] = policy;
	else delete out['content-security-policy'];
	// A page on another port of this host must not read a script or an image from here.
	out['cross-origin-resource-policy'] = 'same-origin';
	// A copy in the browser's cache is used only after the proxy has checked access again.
	if (!/no-store/i.test(headers['cache-control'] ?? '')) out['cache-control'] = 'no-cache';
	if (options.isCrossSite) {
		// Cloudflare keeps copies of scripts and images, and would hand them to anyone.
		if (!/private/i.test(String(out['cache-control'])))
			out['cache-control'] = `private, ${out['cache-control']}`;
		delete out['cloudflare-cdn-cache-control'];
		out['cdn-cache-control'] = 'no-store';
	}
	return out;
}

/** Whether a response's text may hold the site's origin and can be read here. */
export function isRewritableBody(
	method: string | undefined,
	status: number,
	headers: IncomingHttpHeaders
): boolean {
	if (method === 'HEAD' || status === 204 || status === 206 || status === 304) return false;
	const encoding = headers['content-encoding'];
	if (encoding && encoding !== 'identity') return false;
	return REWRITTEN_TYPES.test(headers['content-type'] ?? '');
}

/** HTML is held until its head opens, but never more of it than this. */
const MAX_HEAD_SEARCH = 64 * 1024;

/** A comment, or an element whose text is not markup. An unfinished one runs to the end. */
const NOT_MARKUP =
	/<!--[\s\S]*?(?:-->|$)|<(script|style|title|textarea)\b[\s\S]*?(?:<\/\1\s*>|$)/gi;
/** An opening tag. A quoted value can hold a `>`. */
const openingTag = (name: string) =>
	new RegExp(`<${name}(?:\\s(?:[^>"']|"[^"]*"|'[^']*')*)?>`, 'i');
const HEAD_TAG = openingTag('head');
const HTML_TAG = openingTag('html');

/** Put `tag` first in the head, so it runs before the page's own scripts. */
function injectTag(html: string, tag: string, final: boolean): string | null {
	// Blanks keep every position.
	const markup = html.replace(NOT_MARKUP, (text) => ' '.repeat(text.length));
	const head = HEAD_TAG.exec(markup);
	if (!head && !final && html.length < MAX_HEAD_SEARCH) return null;
	// Never before the doctype: that would put the page in quirks mode.
	const anchor = head ?? HTML_TAG.exec(markup) ?? /^\s*<!doctype[^>]*>/i.exec(markup) ?? null;
	const at = anchor ? anchor.index + anchor[0].length : 0;
	return html.slice(0, at) + tag + html.slice(at);
}

/**
 * Rewrites a text body as it streams. The text is read as Latin-1, which keeps
 * every byte of any ASCII-based encoding: the patterns are ASCII.
 */
export function createBodyRewriter(rewriter: OriginRewriter, headTag?: string): Transform {
	let held = '';
	let pendingTag = headTag;
	const take = (chunk: string, final: boolean): string => {
		held += chunk;
		if (pendingTag) {
			const injected = injectTag(held, pendingTag, final);
			if (injected === null) return '';
			held = injected;
			pendingTag = undefined;
		}
		const end = final ? held.length : rewriter.holdFrom(held);
		const ready = held.slice(0, end);
		held = held.slice(end);
		return rewriter.replace(ready);
	};
	return new Transform({
		transform(chunk: Buffer, _encoding, callback) {
			callback(null, Buffer.from(take(chunk.toString('latin1'), false), 'latin1'));
		},
		flush(callback) {
			callback(null, Buffer.from(take('', true), 'latin1'));
		},
	});
}
