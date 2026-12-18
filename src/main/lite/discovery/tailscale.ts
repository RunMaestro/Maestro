import { execFile } from 'node:child_process';
import {
	isTailscaleRecord,
	parseEligibleTailscalePeer,
	parseTailscaleJson,
	TAILNET_PORT,
	TAILSCALE_MAX_BYTES,
} from '../tailnet-origin';
import { candidate, displayName } from './types';
import type { Candidate, SourceState } from '../../../shared/lite-discovery';
import { tailscaleExecutable } from './tailscale-command';

export type StatusReader = (signal: AbortSignal) => Promise<string>;
const MAX_HOSTS = 32;
const MAX_PORTS = 4;

class TailscaleDiscoveryError extends Error {
	constructor(
		public readonly status: SourceState['status'],
		message: string,
		public readonly code?: string
	) {
		super(message);
		this.name = 'TailscaleDiscoveryError';
	}
}

function isTimeoutAbort(signal: AbortSignal): boolean {
	if (!signal.aborted) return false;
	const reason = signal.reason;
	return (
		typeof reason === 'object' &&
		reason !== null &&
		'name' in reason &&
		(reason as { name?: unknown }).name === 'TimeoutError'
	);
}

function isExecTimeout(error: unknown): boolean {
	return (
		!!error &&
		typeof error === 'object' &&
		'killed' in error &&
		(error as { killed?: unknown }).killed === true
	);
}

function commandError(error: unknown, stderr: string, stdout: string, signal: AbortSignal): Error {
	if (isTimeoutAbort(signal)) {
		return new TailscaleDiscoveryError(
			'unavailable',
			'Tailscale did not respond in time.',
			'ETIMEDOUT'
		);
	}
	if (signal.aborted) return new TailscaleDiscoveryError('stopped', 'Tailscale discovery stopped');
	const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
	const message = error instanceof Error ? error.message : '';
	if (code === 'ETIMEDOUT' || isExecTimeout(error)) {
		return new TailscaleDiscoveryError(
			'unavailable',
			'Tailscale did not respond in time.',
			'ETIMEDOUT'
		);
	}
	// Inspect only to classify; never expose daemon output, paths or credentials.
	const diagnostic = stderr + '\n' + stdout + '\n' + message;
	if (
		code === 'EACCES' ||
		code === 'EPERM' ||
		/permission denied|access denied|access is denied|forbidden|unauthorized|operation not permitted/i.test(
			diagnostic
		)
	)
		return new TailscaleDiscoveryError(
			'permission-denied',
			'Existing Tailscale client access is denied'
		);
	if (code === 'ENOENT')
		return new TailscaleDiscoveryError('unavailable', 'Tailscale is not installed.', 'ENOENT');
	if (
		/unknown (?:command|subcommand)|unrecognized (?:command|subcommand)|flag provided but not defined/i.test(
			diagnostic
		)
	)
		return new TailscaleDiscoveryError(
			'unavailable',
			'Tailscale service discovery is unavailable; use an invitation or manual connection'
		);
	if (
		/not logged in|logged out|needslogin|login required|not running|tailscale is stopped|failed to connect to local|cannot connect|connection refused|no netmap/i.test(
			diagnostic
		)
	)
		return new TailscaleDiscoveryError(
			'offline',
			'Existing Tailscale client is offline or requires login'
		);
	return new TailscaleDiscoveryError(
		'unavailable',
		'Tailscale service discovery could not complete; use an invitation or manual connection'
	);
}

function buildTailscaleEnv(executable: string): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {
		...process.env,
		TERM: process.env.TERM?.trim() || 'dumb',
		...(process.platform === 'darwin' ? { TAILSCALE_BE_CLI: '1' } : {}),
	};
	if (process.platform === 'darwin' && executable === 'tailscale') {
		const parts = (env.PATH || '').split(':').filter(Boolean);
		for (const extra of ['/opt/homebrew/bin', '/usr/local/bin']) {
			if (!parts.includes(extra)) parts.push(extra);
		}
		env.PATH = parts.join(':');
	}
	return env;
}

/** Existing CLI owns platform-specific daemon IPC/auth; no configuration or credential reads. */
function readCommand(args: string[], signal: AbortSignal): Promise<string> {
	const { promise, resolve, reject } = Promise.withResolvers<string>();
	const executable = tailscaleExecutable();
	try {
		execFile(
			executable,
			args,
			{
				signal,
				timeout: 5000,
				maxBuffer: TAILSCALE_MAX_BYTES,
				windowsHide: true,
				env: buildTailscaleEnv(executable),
			},
			(error, stdout, stderr) => {
				if (error) reject(commandError(error, stderr, stdout, signal));
				else if (signal.aborted) reject(commandError(undefined, '', '', signal));
				else resolve(stdout);
			}
		);
	} catch (error) {
		reject(commandError(error, '', '', signal));
	}
	return promise;
}

export const readTailscaleStatus: StatusReader = (signal) =>
	readCommand(['status', '--json'], signal);
/** Named Services must already be advertised and administratively approved. */
export const readTailscaleServices: StatusReader = (signal) =>
	readCommand(['service', 'list', '--json'], signal);

function parseDiscoveryJson(json: string): unknown {
	return parseTailscaleJson(
		json,
		() => new TailscaleDiscoveryError('unavailable', 'Tailscale discovery metadata is too large'),
		() => new TailscaleDiscoveryError('unavailable', 'Tailscale discovery metadata is incompatible')
	);
}

function hostname(value: unknown): string | undefined {
	if (typeof value !== 'string' || value.length > 254) return undefined;
	const name = value.replace(/\.$/, '').toLowerCase();
	const labels = name.split('.');
	if (
		labels.length < 2 ||
		labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
	)
		return undefined;
	if (labels.every((label) => /^\d+$/.test(label))) return undefined;
	return name;
}

function runningStatus(json: string): Record<string, unknown> {
	const status = parseDiscoveryJson(json);
	if (!isTailscaleRecord(status))
		throw new TailscaleDiscoveryError('unavailable', 'Tailscale status metadata is incompatible');
	if (status.BackendState !== 'Running')
		throw new TailscaleDiscoveryError(
			'offline',
			'Existing Tailscale client is offline or requires login'
		);
	return status;
}
function tailnetSuffix(status: Record<string, unknown>): string | undefined {
	const value = isTailscaleRecord(status.CurrentTailnet)
		? status.CurrentTailnet.MagicDNSSuffix
		: undefined;
	const suffix = value === undefined || value === '' ? undefined : hostname(value);
	if (value !== undefined && value !== '' && !suffix)
		throw new TailscaleDiscoveryError('unavailable', 'Tailscale DNS metadata is incompatible');
	return suffix;
}

export function tailscaleCandidates(
	statusJson: string,
	servicesJson: string,
	now = Date.now()
): Candidate[] {
	const status = runningStatus(statusJson);
	const parsedServices = parseDiscoveryJson(servicesJson);
	const services = parsedServices === null ? [] : parsedServices;
	if (!Array.isArray(services))
		throw new TailscaleDiscoveryError(
			'unavailable',
			'Tailscale named service metadata is incompatible'
		);
	const suffix = tailnetSuffix(status);
	const rows: Candidate[] = [];
	const hosts = new Map<string, Set<number>>();
	for (const service of services) {
		if (
			!isTailscaleRecord(service) ||
			typeof service.Name !== 'string' ||
			!/^svc:maestro(?:-[a-z0-9](?:[a-z0-9-]{0,54}[a-z0-9])?)?$/.test(service.Name)
		)
			continue;
		const host = hostname(service.Hostname);
		if (!host || (suffix && host !== service.Name.slice(4) + '.' + suffix)) continue;
		if (!Array.isArray(service.Ports)) continue;
		let ports = hosts.get(host);
		if (!ports) {
			if (hosts.size >= MAX_HOSTS) continue;
			ports = new Set<number>();
			hosts.set(host, ports);
		}
		let name = service.Name.slice(4);
		try {
			name = displayName(service.DisplayName);
		} catch {
			/* Bounded service name is the fallback. */
		}
		for (const advertised of service.Ports) {
			if (ports.size >= MAX_PORTS) break;
			if (typeof advertised !== 'string' || !/^tcp:[1-9][0-9]{0,4}$/.test(advertised)) continue;
			const port = Number(advertised.slice(4));
			if (port > 65535 || ports.has(port)) continue;
			ports.add(port);
			const row = candidate(
				service.Name.slice(4),
				name,
				'https://' + host + ':' + port,
				'tailscale',
				now + 60000
			);
			row.identityHint = undefined;
			rows.push(row);
		}
	}
	return rows;
}

/** Peers are location hints, never Maestro advertisements or authenticated identities. */
export function tailscalePeerDiscovery(
	statusJson: string,
	now = Date.now(),
	ports: readonly number[] = [TAILNET_PORT]
): { tailnet?: string; candidates: Candidate[] } {
	const status = runningStatus(statusJson);
	const suffix = tailnetSuffix(status);
	if (!suffix || !suffix.endsWith('.ts.net') || !isTailscaleRecord(status.Peer))
		return { tailnet: suffix, candidates: [] };
	const self = isTailscaleRecord(status.Self) ? status.Self : undefined;
	const peers: Array<{ id: string; name: string; address: string }> = [];
	const hosts = new Set<string>();
	for (const rawPeer of Object.values(status.Peer)) {
		if (peers.length >= MAX_HOSTS) break;
		const peer = parseEligibleTailscalePeer(rawPeer, suffix);
		if (!peer || !/^[a-zA-Z0-9_-]{1,80}$/.test(peer.id) || peer.id === self?.ID) continue;
		const host = hostname(peer.dnsName);
		if (
			!host ||
			host === hostname(self?.DNSName) ||
			host.slice(0, -suffix.length - 1).includes('.') ||
			hosts.has(host)
		)
			continue;
		const address = peer.tailscaleIPs[0];
		if (!address) continue;
		hosts.add(host);
		peers.push({ id: peer.id, name: host.split('.')[0], address });
	}
	const rows: Candidate[] = [];
	// Queue primary port (56036) across all peers first, then additional instance ports (56037-56039).
	for (const port of ports) {
		for (const peer of peers) {
			const row = candidate(
				'peer-' + peer.id + (port === TAILNET_PORT ? '' : '-' + port),
				peer.name,
				'http://' + peer.address + ':' + port,
				'tailscale',
				now + 60000
			);
			row.identityHint = undefined;
			row.peerId = peer.id;
			row.requiresManifest = true;
			rows.push(row);
		}
	}
	return { tailnet: suffix, candidates: rows };
}
