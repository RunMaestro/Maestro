/**
 * Web Login policy - is a login required, and who is this request?
 *
 * Every enforcement point (the served index, the REST routes, the media and
 * image routes, the WebSocket upgrade) asks these two questions and nothing
 * else, so they cannot drift on what "logged in" means.
 */

import type { FastifyRequest } from 'fastify';
import { resolveEncoreFeatures } from '../../../shared/encoreFeatureDefaults';
import {
	CLI_SECRET_HEADER,
	WEB_LOGIN_COOKIE,
	WEB_LOGIN_TLS_COOKIE,
	type WebActingUser,
} from '../../../shared/webLogin';
import { getSettingsStore } from '../../stores/getters';
import { isCliSecret } from './cli-secret';
import { getWebUserStore } from './web-user-store';

const AUTH_POLICY_VERSION_KEY = Symbol.for('maestro.authPolicyVersion');

function getVersionStore(): Record<symbol, number | undefined> {
	return globalThis as unknown as Record<symbol, number | undefined>;
}

/** Monotonic counter bumped whenever user accounts, sessions, paired hosts, or LAN interfaces change. */
export function getAuthPolicyVersion(): number {
	return getVersionStore()[AUTH_POLICY_VERSION_KEY] ?? 1;
}

/** Invalidate cached per-connection WebSocket auth decisions on policy or credential changes. */
export function bumpAuthPolicyVersion(): void {
	const store = getVersionStore();
	store[AUTH_POLICY_VERSION_KEY] = (store[AUTH_POLICY_VERSION_KEY] ?? 1) + 1;
}

/** The `webLogin` Encore flag, read live so a toggle takes effect on the next request. */
export function isWebLoginEnabled(): boolean {
	try {
		return resolveEncoreFeatures(getSettingsStore().get('encoreFeatures')).webLogin === true;
	} catch {
		// Stores not initialized (tests, very early boot): no gate.
		return false;
	}
}

/**
 * Minimal cookie header parse - the request carries at most a handful of cookies.
 * The first of two with one name wins: browsers send the more specific path first,
 * and a page on another port of this host can plant a cookie for `/` but does not
 * know the token in the path of ours.
 */
export function parseCookies(header: string | undefined): Record<string, string> {
	const out: Record<string, string> = {};
	if (!header) return out;
	for (const part of header.split(';')) {
		const eq = part.indexOf('=');
		if (eq <= 0) continue;
		const name = part.slice(0, eq).trim();
		const value = part.slice(eq + 1).trim();
		if (!name || name in out) continue;
		try {
			out[name] = decodeURIComponent(value);
		} catch {
			out[name] = value;
		}
	}
	return out;
}

/** Every session the request carries, the HTTPS one first (see `WEB_LOGIN_TLS_COOKIE`). */
export function readSessionCookies(request: Pick<FastifyRequest, 'headers'>): string[] {
	const header = request.headers.cookie;
	const cookies = parseCookies(Array.isArray(header) ? header.join('; ') : header);
	return [cookies[WEB_LOGIN_TLS_COOKIE], cookies[WEB_LOGIN_COOKIE]].filter(
		(value): value is string => !!value
	);
}

/** The session to use: the first one that is valid, so a planted cookie cannot sign the user out. */
export function readSessionCookie(request: Pick<FastifyRequest, 'headers'>): string | undefined {
	const sessions = readSessionCookies(request);
	if (sessions.length < 2) return sessions[0];
	return sessions.find((session) => getWebUserStore().resolveSession(session)) ?? sessions[0];
}

/**
 * `maestro-cli` is admitted by the per-boot secret it reads from
 * `cli-server.json` and presents as a header, never by its peer address: the
 * Cloudflare tunnel and any local reverse proxy hand every remote request to
 * this server over a loopback connection, so "is it 127.0.0.1?" would admit
 * exactly the callers the gate exists to stop. See `cli-secret.ts`.
 */
export function isCliRequest(request: Pick<FastifyRequest, 'headers'>): boolean {
	return isCliSecret(request.headers[CLI_SECRET_HEADER]);
}

const deviceAuthorizers = new WeakMap<object, () => WebActingUser | undefined>();
/** Only the dedicated device route installs this resolver after verifying a pairing credential.
 * No request header or cookie can install it; legacy browser/login policy is unchanged. */
export function bindPairedDeviceAuth(
	request: object,
	authorize: () => WebActingUser | undefined
): void {
	deviceAuthorizers.set(request, authorize);
}

/** True when `request` was bound to a paired-device authorizer on the dedicated device route. */
export function hasBoundPairedDeviceAuth(request: object): boolean {
	return deviceAuthorizers.has(request);
}

export interface WebRequestAuth {
	/** The `webLogin` Encore flag at the time of the request. */
	required: boolean;
	/** The account behind a valid session cookie, whether or not one is required. */
	user: WebActingUser | undefined;
	/** The session cookie value `user` was resolved from; what revocation is keyed on. */
	sessionId: string | undefined;
	/** `maestro-cli` presenting this boot's secret. Never gated, never signed in. */
	cli: boolean;
	method?: 'device-pairing';
}

/** Shared only by one synchronous broadcast delivery, never across requests or yields. */
export interface WebLoginPolicyContext {
	webLoginRequired?: boolean;
}

/**
 * One answer per request. `user` is set whenever a valid session cookie is
 * present, even when login is not required, so attribution keeps working for
 * a browser that signed in before the gate was switched off. A request is
 * AUTHORIZED when `!required || cli || user`.
 */
export function resolveWebRequestAuth(
	request: Pick<FastifyRequest, 'headers'>,
	context?: WebLoginPolicyContext
): WebRequestAuth {
	const device = deviceAuthorizers.get(request);
	if (device)
		return {
			required: true,
			user: device(),
			sessionId: undefined,
			cli: false,
			method: 'device-pairing',
		};
	const sessionId = readSessionCookie(request);
	const user = getWebUserStore().resolveSession(sessionId);
	return {
		required: context ? (context.webLoginRequired ??= isWebLoginEnabled()) : isWebLoginEnabled(),
		user,
		sessionId: user ? sessionId : undefined,
		cli: isCliRequest(request),
	};
}

/**
 * Re-evaluate auth for an already-upgraded WebSocket whose `cookie` and CLI-secret
 * headers were parsed once at upgrade time (upgrade headers are immutable for the
 * lifetime of the socket).
 */
export function resolveUpgradedWebSocketAuth(
	request: Pick<FastifyRequest, 'headers'>,
	parsedSessionId: string | undefined,
	parsedCli: boolean,
	context?: WebLoginPolicyContext
): WebRequestAuth {
	const device = deviceAuthorizers.get(request);
	if (device)
		return {
			required: true,
			user: device(),
			sessionId: undefined,
			cli: false,
			method: 'device-pairing',
		};
	const user = getWebUserStore().resolveSession(parsedSessionId);
	return {
		required: context ? (context.webLoginRequired ??= isWebLoginEnabled()) : isWebLoginEnabled(),
		user,
		sessionId: user ? parsedSessionId : undefined,
		cli: parsedCli,
	};
}

export function isWebRequestAuthorized(auth: WebRequestAuth): boolean {
	return !auth.required || auth.cli || auth.user !== undefined;
}
