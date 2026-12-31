import { randomBytes, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { DiscoverySource, ConnectionDescriptor } from '../../../shared/lite-discovery';
import { DISCOVERY_PATH } from '../discovery/types';
export const PROTOCOL = 'maestro-device-pairing/1';
export type PairedDevicePurpose = 'lite' | 'federation';
/** Explicit host approval grants full operator access to a revocable paired device. */
export const SCOPE = 'host.control';
export const LEGACY_PIN_TTL = 120000;
export const PIN_TTL = 10 * 60 * 1000;
export const CONFIRM_TTL = 10 * 60 * 1000;
export const GRANT_TTL = 8 * 60 * 60 * 1000;
export const CONNECT_PATH: ConnectionDescriptor['path'] = '/.well-known/maestro/connect';
export const ADMISSION_HEADER = 'x-maestro-device-credential';
export const CONNECTION_CAPABILITIES = ['sessions', 'terminal', 'files', 'browserRelay'] as const;
export const CONNECTION: ConnectionDescriptor = {
	path: CONNECT_PATH,
	authentication: 'device-pairing',
	admission: 'device',
	capabilities: CONNECTION_CAPABILITIES,
};
/** The WebSockets a paired device may open under {@link CONNECT_PATH}: the bridge, and one TCP connection. */
export const CONNECT_WS_PATH = `${CONNECT_PATH}/ws`;
export const CONNECT_TCP_PATH = `${CONNECT_PATH}/tcp`;
export const PAIR_PATH = '/.well-known/maestro/pairing';
/** Every path the host serves to Lite outside the security token. */
export const REMOTE_DESKTOP_PATHS: readonly string[] = [DISCOVERY_PATH, PAIR_PATH, CONNECT_PATH];
export const DEVICE_CREDENTIAL_RE = /^[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/;
export const isValidDeviceCredential = (value: unknown): value is string =>
	typeof value === 'string' && DEVICE_CREDENTIAL_RE.test(value);
export const token = () => randomBytes(32).toString('base64url');
export const hash = (s: string) => createHash('sha256').update(s).digest('hex');
export function fail(code: string): never {
	throw new Error(code);
}
export function requireToken(value: unknown): asserts value is string {
	if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value)) fail('invalid-capability');
}
export interface Route {
	endpoint: string;
	source: DiscoverySource;
	peerId?: string;
}
export interface Descriptor {
	protocol: typeof PROTOCOL;
	hostKey: string;
	epoch: string;
	instanceId: string;
	scope: typeof SCOPE;
}
export interface Challenge extends Descriptor, Route {
	requestId: string;
	clientNonce: string;
	hostNonce: string;
	clientName: string;
	purpose?: PairedDevicePurpose;
	issuedAt?: number;
	expiresAt: number;
}
export interface Grant {
	id: string;
	requestId: string;
	hostKey: string;
	scope: typeof SCOPE;
	issuedAt?: number;
	expiresAt: number;
	binding: string;
}
export type Phase =
	| 'awaiting-host'
	| 'pin-issued'
	| 'awaiting-confirmation'
	| 'approved'
	| 'paired'
	| 'cancelled'
	| 'expired'
	| 'locked';
export interface RemoteStatus {
	state: Phase;
	expiresAt: number;
}
export interface LocalRequest extends RemoteStatus {
	requestId: string;
	clientName: string;
	endpoint: string;
	purpose?: PairedDevicePurpose;
	pin?: string;
}
export function identifiers(c: Challenge) {
	return {
		client: JSON.stringify([
			PROTOCOL,
			c.requestId,
			c.clientNonce,
			c.clientName,
			...(c.purpose === 'federation' ? [c.purpose] : []),
		]),
		server: JSON.stringify([
			PROTOCOL,
			c.hostNonce,
			c.hostKey,
			c.instanceId,
			c.epoch,
			c.endpoint,
			c.source,
			...(c.issuedAt !== undefined ? [c.issuedAt] : []),
			c.expiresAt,
			c.scope,
		]),
	};
}
export const binding = (c: Challenge) => JSON.stringify(identifiers(c));
export const grantBody = (g: Grant) => [
	g.id,
	g.requestId,
	g.hostKey,
	g.scope,
	...(g.issuedAt !== undefined ? [g.issuedAt] : []),
	g.expiresAt,
	g.binding,
];
export function mac(key: string, body: unknown[]): string {
	return createHmac('sha256', Buffer.from(key, 'base64'))
		.update(JSON.stringify(body))
		.digest('base64url');
}
export function verifies(key: string, proof: unknown, body: unknown[]): boolean {
	if (typeof proof !== 'string' || proof.length !== 43) return false;
	const expected = mac(key, body);
	return timingSafeEqual(Buffer.from(expected), Buffer.from(proof));
}
export interface PairingTransport {
	call<T>(operation: string, payload: unknown, signal?: AbortSignal): Promise<T>;
}

export type OpaqueModule = typeof import('@serenity-kit/opaque');
let opaqueLoadPromise: Promise<OpaqueModule> | undefined;
let opaqueCached: OpaqueModule | undefined;

/** Lazy-load the OPAQUE WASM library only when interactive PIN pairing is needed. */
export async function loadOpaque(): Promise<OpaqueModule> {
	if (opaqueCached) return opaqueCached;
	if (!opaqueLoadPromise) {
		const loading = import('@serenity-kit/opaque')
			.then(async (mod) => {
				await mod.ready;
				opaqueCached = mod;
				return mod;
			})
			.catch((error) => {
				if (opaqueLoadPromise === loading) opaqueLoadPromise = undefined;
				throw error;
			});
		opaqueLoadPromise = loading;
	}
	return opaqueLoadPromise;
}
