/**
 * Shared types, loopback URL detection, and reverse-proxy rewriting helpers
 * for Maestro's automatic dev server setup and tunnel proxy.
 *
 * Pure module (no Node or Electron imports) so main, renderer, web-desktop,
 * and maestro-cli share one contract.
 */

import { stripAnsiCodes } from './stringUtils';

export type DevServerKind = 'managed' | 'detected';

export type DevServerStatus = 'starting' | 'running' | 'stopped' | 'error';

export type DevServerFramework =
	| 'vite'
	| 'next'
	| 'nuxt'
	| 'astro'
	| 'sveltekit'
	| 'remix'
	| 'cra'
	| 'angular'
	| 'node'
	| 'python-uvicorn'
	| 'python-flask'
	| 'python-django'
	| 'python-http'
	| 'go'
	| 'rust'
	| 'ruby'
	| 'static'
	| 'custom';

export interface DetectedDevCommand {
	/** Shell command to launch the dev server, or null for the built-in static server. */
	command: string | null;
	framework: DevServerFramework;
	label: string;
	defaultPort: number | null;
	/** What file or config produced this detection (e.g. "package.json#scripts.dev"). */
	source: string;
	/** Subdirectory to serve when framework is "static". */
	staticRoot?: string;
}

export interface DevServerEntry {
	id: string;
	sessionId: string | null;
	sessionName: string | null;
	cwd: string | null;
	kind: DevServerKind;
	status: DevServerStatus;
	label: string;
	framework: DevServerFramework | null;
	command: string | null;
	port: number | null;
	host: string;
	pid: number | null;
	startedAt: number;
	error: string | null;
	/** Direct loopback URL on the host machine (e.g. "http://127.0.0.1:5173"). */
	localUrl: string | null;
	/** Relative proxy path served by Maestro's WebServer (e.g. "/<previewToken>/p/<id>/"). */
	proxyPath: string | null;
	/** LAN URL through Maestro's WebServer when Live Mode is active. */
	lanUrl: string | null;
	/** Public HTTPS URL through the Cloudflare tunnel when Remote Control is active. */
	tunnelUrl: string | null;
	/** Recent stdout/stderr lines for managed servers (newest last). */
	logsTail: string[];
}

export interface StartDevServerRequest {
	sessionId?: string;
	sessionName?: string;
	cwd: string;
	command?: string;
	port?: number;
	label?: string;
	/** Restart if a managed dev server is already running for this cwd. */
	restart?: boolean;
	/** Start Live Mode and the Cloudflare tunnel if not already running (CLI/desktop only). */
	ensureTunnel?: boolean;
	/** Max ms to wait for a listening port before returning with status "starting". */
	readyTimeoutMs?: number;
}

export interface StartDevServerResult {
	success: boolean;
	server?: DevServerEntry;
	detected?: DetectedDevCommand | null;
	error?: string;
}

export interface ExposeDevServerRequest {
	port: number;
	sessionId?: string;
	sessionName?: string;
	label?: string;
	cwd?: string;
	ensureTunnel?: boolean;
}

export interface ExposeDevServerResult {
	success: boolean;
	server?: DevServerEntry;
	error?: string;
}

export interface ResolveDevServerUrlResult {
	success: boolean;
	serverId?: string;
	port?: number;
	proxyPath?: string | null;
	lanUrl?: string | null;
	tunnelUrl?: string | null;
	error?: string;
}

export interface LoopbackTarget {
	port: number;
	path: string;
	protocol: 'http:' | 'https:';
}

export interface ExtractedLoopbackUrl extends LoopbackTarget {
	url: string;
}

/** Valid port bounds for dev servers (excludes 0 and out-of-range values). */
export function isValidDevServerPort(port: unknown): port is number {
	return typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '[::1]', '::1', '[::]', '::']);

/**
 * Parse a URL (or bare `localhost:3000/foo`) if and only if it targets a local
 * loopback host with an explicit port. Returns null for remote hosts, non-HTTP
 * schemes, or URLs without an explicit port.
 */
export function parseLoopbackTarget(rawUrl: string): LoopbackTarget | null {
	const trimmed = rawUrl.trim();
	if (!trimmed) return null;

	const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;

	let parsed: URL;
	try {
		parsed = new URL(withScheme);
	} catch {
		return null;
	}

	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
	const hostname = parsed.hostname.toLowerCase();
	if (!LOOPBACK_HOSTS.has(hostname)) return null;
	if (!parsed.port) return null;

	const port = Number(parsed.port);
	if (!isValidDevServerPort(port)) return null;

	const path = `${parsed.pathname || '/'}${parsed.search}${parsed.hash}`;
	return { port, path, protocol: parsed.protocol };
}

// Matches explicit http(s):// loopback URLs in terminal/dev-server banners.
const EXPLICIT_LOOPBACK_URL_RE =
	/\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d{2,5})(?:\/[^\s"'<>()[\]]*)?/gi;

// Matches common server-ready lines that omit the scheme (e.g. Python http.server,
// Next.js "started server on 0.0.0.0:3000", Ruby/Go "listening on :8080").
const BANNER_PORT_RE =
	/(?:serving\s+http\s+on\s+\S+\s+port\s+|(?:started\s+server|listening|running|available)\s+(?:on|at)\s+(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]|::)?[:\s]+)(\d{2,5})\b/gi;

/**
 * Quick pre-filter before running regexes on hot process-output chunks.
 */
export function mayContainLoopbackUrl(chunk: string): boolean {
	if (!chunk) return false;
	const lower = chunk.toLowerCase();
	return (
		lower.includes('localhost:') ||
		lower.includes('127.0.0.1:') ||
		lower.includes('0.0.0.0:') ||
		lower.includes('[::1]:') ||
		lower.includes('[::]:') ||
		lower.includes('serving http on') ||
		lower.includes('listening on') ||
		lower.includes('started server on')
	);
}

/**
 * Extract unique loopback URLs/ports mentioned in process or terminal output.
 * Strips ANSI escape sequences first and skips any port in `excludePorts`.
 */
export function extractLoopbackUrls(
	rawText: string,
	excludePorts?: ReadonlySet<number>
): ExtractedLoopbackUrl[] {
	if (!mayContainLoopbackUrl(rawText)) return [];
	const clean = stripAnsiCodes(rawText);
	const results: ExtractedLoopbackUrl[] = [];
	const seenPorts = new Set<number>();

	EXPLICIT_LOOPBACK_URL_RE.lastIndex = 0;
	let match: RegExpExecArray | null;
	while ((match = EXPLICIT_LOOPBACK_URL_RE.exec(clean)) !== null) {
		const raw = match[0].replace(/[.,;:!?)]+$/, '');
		const target = parseLoopbackTarget(raw);
		if (!target) continue;
		if (excludePorts?.has(target.port) || seenPorts.has(target.port)) continue;
		seenPorts.add(target.port);
		results.push({ ...target, url: `http://127.0.0.1:${target.port}${target.path}` });
	}

	BANNER_PORT_RE.lastIndex = 0;
	while ((match = BANNER_PORT_RE.exec(clean)) !== null) {
		const port = Number(match[1]);
		if (!isValidDevServerPort(port)) continue;
		if (excludePorts?.has(port) || seenPorts.has(port)) continue;
		seenPorts.add(port);
		results.push({
			port,
			path: '/',
			protocol: 'http:',
			url: `http://127.0.0.1:${port}/`,
		});
	}

	return results;
}

/**
 * Build the relative proxy path under the dedicated preview token.
 * Always starts with `/` and preserves query/hash in `subPath`.
 */
export function buildDevServerProxyPath(
	previewToken: string,
	serverId: string,
	subPath: string = '/'
): string {
	const prefix = `/${previewToken}/p/${encodeURIComponent(serverId)}`;
	if (!subPath || subPath === '/') {
		return `${prefix}/`;
	}
	return subPath.startsWith('/') ? `${prefix}${subPath}` : `${prefix}/${subPath}`;
}

/**
 * Compose an absolute preview URL from either a bare origin (`https://foo.trycloudflare.com`)
 * or a tokenized WebServer/tunnel URL (`https://foo.trycloudflare.com/<securityToken>`).
 * Returns null if `baseUrl` cannot be parsed as http(s).
 */
export function buildDevServerExternalUrl(
	baseUrl: string,
	previewToken: string,
	serverId: string,
	subPath: string = '/'
): string | null {
	try {
		const parsed = new URL(baseUrl);
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
		return `${parsed.origin}${buildDevServerProxyPath(previewToken, serverId, subPath)}`;
	} catch {
		return null;
	}
}

/**
 * Normalize a proxy prefix so it starts with `/` and has no trailing slash.
 */
function normalizeProxyPrefix(proxyPrefix: string): string {
	const withLeading = proxyPrefix.startsWith('/') ? proxyPrefix : `/${proxyPrefix}`;
	return withLeading.replace(/\/+$/, '');
}

/**
 * Rewrite an upstream Location header so redirects stay inside the proxy prefix.
 */
export function rewriteProxyLocationHeader(
	location: string,
	proxyPrefix: string,
	upstreamPort: number
): string {
	const prefix = normalizeProxyPrefix(proxyPrefix);
	const trimmed = location.trim();
	if (!trimmed) return location;

	// Root-relative path (`/login`) but not protocol-relative (`//example.com`)
	if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
		if (trimmed === prefix || trimmed.startsWith(`${prefix}/`)) return trimmed;
		return `${prefix}${trimmed}`;
	}

	// Absolute redirect pointing back at the local dev server itself
	const target = parseLoopbackTarget(trimmed);
	if (target && target.port === upstreamPort) {
		return `${prefix}${target.path}`;
	}

	return location;
}

/**
 * Scope a Set-Cookie header's Path attribute to the preview prefix so cookies
 * from a proxied dev server never collide with Maestro's own cookies.
 */
export function rewriteProxySetCookieHeader(cookie: string, proxyPrefix: string): string {
	const prefix = `${normalizeProxyPrefix(proxyPrefix)}/`;
	// Strip any Domain attribute so proxied dev server cookies stay host-only.
	const withoutDomain = cookie.replace(/;\s*domain\s*=[^;]*/gi, '');
	if (/;\s*path\s*=/i.test(withoutDomain)) {
		return withoutDomain.replace(
			/(;\s*path\s*=\s*)([^;]*)/i,
			(_m, attr: string, rawPath: string) => {
				const cleanPath = rawPath.trim();
				if (!cleanPath || cleanPath === '/') return `${attr}${prefix}`;
				if (cleanPath.startsWith(prefix)) return `${attr}${cleanPath}`;
				const normalized = cleanPath.startsWith('/') ? cleanPath.slice(1) : cleanPath;
				return `${attr}${prefix}${normalized}`;
			}
		);
	}
	return `${withoutDomain}; Path=${prefix}`;
}

/**
 * Prefix root-relative URLs in HTML (`href="/..."`, `src="/..."`, `action="/..."`)
 * and inline CSS `url(/...)` so SPAs and dev servers (Vite, Next, CRA, Astro, etc.)
 * load assets through the tunnel proxy prefix instead of hitting Maestro's root.
 */
export function rewriteHtmlForProxyPrefix(html: string, proxyPrefix: string): string {
	const prefix = normalizeProxyPrefix(proxyPrefix);

	// Rewrite double- or single-quoted root-relative HTML attributes.
	// Skips protocol-relative (`//...`) and paths already carrying the prefix.
	let out = html.replace(
		/(\b(?:href|src|action|poster|data)\s*=\s*)(["'])\/(?!\/)/gi,
		(match, attr: string, quote: string, offset: number, source: string) => {
			const afterSlash = source.slice(offset + match.length);
			if (afterSlash.startsWith(`${prefix.slice(1)}/`)) {
				return match;
			}
			return `${attr}${quote}${prefix}/`;
		}
	);

	// Rewrite root-relative inline module imports (`from "/@vite/client"`, `import "/src/main.tsx"`).
	out = out.replace(
		/(\b(?:from|import)\s*(?:\(\s*)?)(["'])\/(?!\/)/g,
		(match, kw: string, quote: string, offset: number, source: string) => {
			const afterSlash = source.slice(offset + match.length);
			if (afterSlash.startsWith(`${prefix.slice(1)}/`)) {
				return match;
			}
			return `${kw}${quote}${prefix}/`;
		}
	);

	return out;
}

/**
 * Prefix root-relative `url(/...)` references inside CSS stylesheets.
 */
export function rewriteCssForProxyPrefix(css: string, proxyPrefix: string): string {
	const prefix = normalizeProxyPrefix(proxyPrefix);
	return css.replace(
		/(\burl\(\s*)(["']?)\/(?!\/)/gi,
		(match, fn: string, quote: string, offset: number, source: string) => {
			const afterSlash = source.slice(offset + match.length);
			if (afterSlash.startsWith(`${prefix.slice(1)}/`)) {
				return match;
			}
			return `${fn}${quote}${prefix}/`;
		}
	);
}

/**
 * Prefix root-relative ESM imports in JavaScript served by Vite/Snowpack/etc.
 * (e.g. `import "/@vite/client"`, `from "/node_modules/.vite/deps/react.js"`).
 */
export function rewriteJsForProxyPrefix(js: string, proxyPrefix: string): string {
	const prefix = normalizeProxyPrefix(proxyPrefix);
	return js.replace(
		/(\b(?:from|import)\s*(?:\(\s*)?)(["'])\/(?!\/)/g,
		(match, kw: string, quote: string, offset: number, source: string) => {
			const afterSlash = source.slice(offset + match.length);
			if (afterSlash.startsWith(`${prefix.slice(1)}/`)) {
				return match;
			}
			return `${kw}${quote}${prefix}/`;
		}
	);
}
