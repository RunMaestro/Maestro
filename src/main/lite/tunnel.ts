import { spawn, execFile } from 'child_process';
import type { ChildProcess } from 'child_process';
import { promisify } from 'util';
import { availableLocalPort, waitForLocalPort } from '../../shared/maestro-lib/client/local-port';
import { buildSshConnectionArgs, describeSshConnectionError } from '../../shared/sshConnection';
import type { SshRemoteConfig } from '../../shared/types';
import { HostConnectionError } from './handshake';

export function tunnelArgs(config: SshRemoteConfig, endpoint: URL, localPort: number): string[] {
	if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535)
		throw new Error('Invalid local tunnel port.');
	const remotePort = Number(endpoint.port || (endpoint.protocol === 'https:' ? 443 : 80));
	const target = endpoint.hostname === '[::1]' ? '[::1]' : '127.0.0.1';
	return [
		'-N',
		'-o',
		'StrictHostKeyChecking=yes',
		'-o',
		'ExitOnForwardFailure=yes',
		'-o',
		'NoHostAuthenticationForLocalhost=no',
		'-o',
		'ForwardAgent=no',
		'-o',
		'ClearAllForwardings=no',
		'-o',
		'BatchMode=yes',
		'-o',
		'PermitLocalCommand=no',
		'-o',
		'ControlMaster=no',
		'-o',
		'ControlPath=none',
		'-o',
		'ControlPersist=no',
		'-o',
		'ForkAfterAuthentication=no',
		'-o',
		'ServerAliveInterval=10',
		'-o',
		'ServerAliveCountMax=2',
		'-o',
		'ConnectTimeout=10',
		'-o',
		'TCPKeepAlive=yes',
		'-L',
		`127.0.0.1:${localPort}:${target}:${remotePort}`,
		...buildSshConnectionArgs(config),
	];
}

export class OwnedTunnel {
	private stopped = false;
	private readonly closed: Promise<void>;
	private forceKillTimer?: NodeJS.Timeout;
	private resolveTimer?: NodeJS.Timeout;
	constructor(private readonly child: ChildProcess) {
		const closed = Promise.withResolvers<void>();
		this.closed = closed.promise;
		const finish = () => {
			clearTimeout(this.forceKillTimer);
			clearTimeout(this.resolveTimer);
			closed.resolve();
		};
		child.once('close', finish);
		child.once('exit', () => {
			// Guard against inherited stdio handles keeping 'close' from firing after the process exits.
			this.resolveTimer ??= setTimeout(finish, 1000);
			this.resolveTimer.unref?.();
		});
	}
	stop(): Promise<void> {
		if (!this.stopped) {
			this.stopped = true;
			try {
				this.child.kill();
			} catch {
				/* Child may already have exited. */
			}
			// Escalate to SIGKILL if ssh stalls on SIGTERM so teardown/reconnect can never deadlock.
			this.forceKillTimer = setTimeout(() => {
				try {
					this.child.kill('SIGKILL');
				} catch {
					/* Already exited. */
				}
			}, 2000);
			this.forceKillTimer.unref?.();
			// Bounded fallback in case an orphaned child handle never emits 'close'.
			this.resolveTimer ??= setTimeout(() => {
				this.child.emit('close');
			}, 4000);
			this.resolveTimer.unref?.();
		}
		return this.closed;
	}
}

export async function openTunnel(
	config: SshRemoteConfig,
	endpoint: URL,
	signal: AbortSignal,
	onExit: (error: HostConnectionError) => void,
	preferredPort?: number,
	allowPortFallback = true
): Promise<{ tunnel: OwnedTunnel; url: URL }> {
	const port = await availableLocalPort(preferredPort).catch((error: NodeJS.ErrnoException) => {
		if (allowPortFallback && preferredPort && error.code === 'EADDRINUSE')
			return availableLocalPort();
		throw error;
	});
	const args = tunnelArgs(config, endpoint, port);
	// Respect aliases/agent/key/jump resolution, but refuse inherited extra listeners.
	const { stdout } = await promisify(execFile)('ssh', ['-G', ...args], {
		windowsHide: true,
		timeout: 10000,
		signal,
	});
	const forwards = stdout
		.split('\n')
		.filter((line) => /^(localforward|remoteforward|dynamicforward)\s+/.test(line));
	const remotePort = endpoint.port || (endpoint.protocol === 'https:' ? '443' : '80');
	const target = endpoint.hostname === '[::1]' ? '::1' : '127.0.0.1';
	if (
		forwards.length !== 1 ||
		forwards[0].trim() !== `localforward [127.0.0.1]:${port} [${target}]:${remotePort}`
	)
		throw new HostConnectionError(
			'SSH config contains additional forwarding. Use a connection-only SSH alias without LocalForward, RemoteForward, or DynamicForward.'
		);
	if (signal.aborted) throw new Error('Connection canceled.');
	const child = spawn('ssh', args, {
		stdio: ['ignore', 'ignore', 'pipe'],
		windowsHide: true,
		shell: false,
	});
	const tunnel = new OwnedTunnel(child);
	let established = false;
	let stderr = '';
	let failure: HostConnectionError | undefined;
	child.stderr?.on('data', (data: Buffer) => {
		stderr = (stderr + data.toString()).slice(-8192);
	});
	child.once('error', (error) => {
		failure = new HostConnectionError(error.message, true);
	});
	// Prefer 'close' so stderr flushes before classifying auth/host-key failures,
	// with a 250ms fallback after 'exit' in case a ProxyCommand/ProxyJump grandchild inherits stderr.
	let exitHandled = false;
	let exitCloseTimer: NodeJS.Timeout | undefined;
	const stop = () => tunnel.stop();
	const finalizeExit = (code: number | null) => {
		if (exitHandled) return;
		exitHandled = true;
		clearTimeout(exitCloseTimer);
		signal.removeEventListener('abort', stop);
		const message =
			describeSshConnectionError(stderr) ??
			`SSH forwarding ended (${code ?? 'signal'}): ${stderr.trim()}`;
		failure = new HostConnectionError(
			message,
			established || !/host key|authenticity|verification|permission denied/i.test(message)
		);
		if (established && !signal.aborted) onExit(failure);
	};
	child.once('close', (code) => finalizeExit(code));
	child.once('exit', (code) => {
		if (exitHandled) return;
		exitCloseTimer = setTimeout(() => {
			try {
				child.stderr?.destroy();
			} catch {
				/* Stream may already be destroyed. */
			}
			finalizeExit(code);
		}, 250);
		exitCloseTimer.unref?.();
	});
	signal.addEventListener('abort', stop, { once: true });
	try {
		const listening = await waitForLocalPort(port, {
			timeoutMs: 15000,
			shouldStop: () => signal.aborted || failure !== undefined,
		});
		if (listening) {
			const url = new URL(endpoint);
			url.hostname = '127.0.0.1';
			url.port = String(port);
			established = true;
			return { tunnel, url };
		}
		if (signal.aborted) throw new Error('Connection canceled.');
		if (failure) throw failure;
		throw new Error(
			'SSH forwarding did not become ready. Check the SSH host, key/agent, and host Remote Control endpoint.'
		);
	} catch (error) {
		await tunnel.stop();
		throw error;
	}
}
