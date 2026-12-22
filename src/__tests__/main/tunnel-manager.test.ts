/**
 * @file tunnel-manager.test.ts
 * @description Tests for the TunnelManager class
 *
 * TunnelManager manages cloudflared tunnels for exposing local servers:
 * - start(port, named?) - starts a quick tunnel, or the user's named tunnel, on the port
 * - stop() - stops the running tunnel
 * - getStatus() - returns the current tunnel status
 *
 * Note: Tests for async operations involving URLs and events are in separate
 * test files with proper timeout handling. This file focuses on synchronous
 * and fast-resolving tests.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';

// Create mock functions using vi.hoisted
const mocks = vi.hoisted(() => ({
	mockSpawn: vi.fn(),
	mockIsCloudflaredInstalled: vi.fn(),
	mockGetCloudflaredPath: vi.fn(),
	mockGetExpandedEnv: vi.fn(),
	mockLoggerInfo: vi.fn(),
	mockLoggerError: vi.fn(),
	mockProbeTunnelHealth: vi.fn(),
}));

// Mock child_process using dynamic import for the original
vi.mock('child_process', async (importOriginal) => {
	const actual = await importOriginal<typeof import('child_process')>();
	return {
		...actual,
		default: {
			...actual,
			spawn: mocks.mockSpawn,
		},
		spawn: mocks.mockSpawn,
	};
});

// Mock logger
vi.mock('../../main/utils/logger', () => ({
	logger: {
		info: mocks.mockLoggerInfo,
		error: mocks.mockLoggerError,
	},
}));

// Mock cliDetection
vi.mock('../../main/utils/cliDetection', () => ({
	isCloudflaredInstalled: mocks.mockIsCloudflaredInstalled,
	getCloudflaredPath: mocks.mockGetCloudflaredPath,
	getExpandedEnv: mocks.mockGetExpandedEnv,
}));

// Probe the tunnel without touching the network; the probes have their own tests.
vi.mock('../../main/tunnel-health', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../main/tunnel-health')>();
	return { ...actual, probeTunnelHealth: mocks.mockProbeTunnelHealth };
});

// Helper to create a mock ChildProcess
const createMockProcess = () => {
	const process = new EventEmitter() as EventEmitter & {
		stderr: EventEmitter;
		stdout: EventEmitter;
		killed: boolean;
		kill: ReturnType<typeof vi.fn>;
	};
	process.stderr = new EventEmitter();
	process.stdout = new EventEmitter();
	process.kill = vi.fn();
	process.killed = false;
	return process;
};

describe('TunnelManager', () => {
	let tunnelManager: typeof import('../../main/tunnel-manager').tunnelManager;
	let mockProcess: ReturnType<typeof createMockProcess>;

	beforeEach(async () => {
		vi.clearAllMocks();

		// Reset module to get fresh TunnelManager instance
		vi.resetModules();

		// Fake ONLY setTimeout/clearTimeout so we can control the supervisor's
		// backoff restart timers deterministically. Leave setImmediate real so the
		// existing `await new Promise(r => setImmediate(r))` waits still resolve.
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

		// Default mock setup
		mockProcess = createMockProcess();
		mocks.mockSpawn.mockReturnValue(mockProcess);
		mocks.mockIsCloudflaredInstalled.mockResolvedValue(true);
		mocks.mockGetCloudflaredPath.mockReturnValue('/usr/local/bin/cloudflared');
		mocks.mockGetExpandedEnv.mockReturnValue({ PATH: '/usr/bin' });
		mocks.mockProbeTunnelHealth.mockResolvedValue({
			verdict: 'up',
			connections: 4,
			detail: 'public URL answered',
		});

		// Import fresh module
		const module = await import('../../main/tunnel-manager');
		tunnelManager = module.tunnelManager;
	});

	afterEach(() => {
		// Cancel any pending supervised restart timers so they can't spawn into a
		// later test, then restore real timers.
		vi.clearAllTimers();
		vi.useRealTimers();
		vi.clearAllMocks();
	});

	// =============================================================================
	// GETSTATUS TESTS
	// =============================================================================

	describe('getStatus', () => {
		it('returns initial status when no tunnel is running', () => {
			const status = tunnelManager.getStatus();

			expect(status).toEqual({
				isRunning: false,
				url: null,
				error: null,
				health: null,
			});
		});

		it('TunnelStatus has correct properties', () => {
			const status = tunnelManager.getStatus();

			expect(status).toHaveProperty('isRunning');
			expect(status).toHaveProperty('url');
			expect(status).toHaveProperty('error');
			expect(typeof status.isRunning).toBe('boolean');
		});
	});

	// =============================================================================
	// START PORT VALIDATION TESTS
	// =============================================================================

	describe('start - port validation', () => {
		it('rejects negative port', async () => {
			const result = await tunnelManager.start(-1);

			expect(result.success).toBe(false);
			expect(result.error).toContain('Invalid port number');
			expect(result.error).toContain('-1');
		});

		it('rejects port 0', async () => {
			const result = await tunnelManager.start(0);

			expect(result.success).toBe(false);
			expect(result.error).toContain('Invalid port number');
		});

		it('rejects port > 65535', async () => {
			const result = await tunnelManager.start(65536);

			expect(result.success).toBe(false);
			expect(result.error).toContain('Invalid port number');
		});

		it('rejects port 100000', async () => {
			const result = await tunnelManager.start(100000);

			expect(result.success).toBe(false);
			expect(result.error).toContain('Invalid port number');
		});

		it('rejects non-integer port 3000.5', async () => {
			const result = await tunnelManager.start(3000.5);

			expect(result.success).toBe(false);
			expect(result.error).toContain('Invalid port number');
		});

		it('rejects non-integer port 1.1', async () => {
			const result = await tunnelManager.start(1.1);

			expect(result.success).toBe(false);
			expect(result.error).toContain('Invalid port number');
		});

		it('TunnelResult error shape on invalid port', async () => {
			const result = await tunnelManager.start(-1);

			expect(result).toHaveProperty('success', false);
			expect(result).toHaveProperty('error');
			expect(typeof result.error).toBe('string');
			expect(result.url).toBeUndefined();
		});
	});

	// =============================================================================
	// START CLOUDFLARED DETECTION TESTS
	// =============================================================================

	describe('start - cloudflared detection', () => {
		it('returns error when cloudflared is not installed', async () => {
			mocks.mockIsCloudflaredInstalled.mockResolvedValue(false);

			const result = await tunnelManager.start(3000);

			expect(result.success).toBe(false);
			expect(result.error).toBe('cloudflared is not installed');
		});

		it('checks cloudflared installation before spawning', async () => {
			mocks.mockIsCloudflaredInstalled.mockResolvedValue(false);

			await tunnelManager.start(3000);

			expect(mocks.mockIsCloudflaredInstalled).toHaveBeenCalled();
			// Should NOT spawn when cloudflared is not installed
			expect(mocks.mockSpawn).not.toHaveBeenCalled();
		});
	});

	// =============================================================================
	// SPAWN CONFIGURATION TESTS
	// Note: These tests verify spawn is called correctly by waiting for the
	// async cloudflared installation check to complete first.
	// =============================================================================

	describe('start - spawn configuration', () => {
		it('spawns cloudflared with correct binary path', async () => {
			mocks.mockGetCloudflaredPath.mockReturnValue('/custom/path/cloudflared');

			// Start and let the async cloudflared check complete
			void tunnelManager.start(3000);

			// Give time for the async isCloudflaredInstalled to resolve
			await new Promise((resolve) => setImmediate(resolve));

			expect(mocks.mockSpawn).toHaveBeenCalledWith(
				'/custom/path/cloudflared',
				expect.any(Array),
				expect.objectContaining({ env: expect.anything() })
			);

			// Clean up by emitting exit (don't wait for it)
			mockProcess.emit('exit', 0);
		});

		it('uses default cloudflared when path is null', async () => {
			mocks.mockGetCloudflaredPath.mockReturnValue(null);

			tunnelManager.start(3000);
			await new Promise((resolve) => setImmediate(resolve));

			expect(mocks.mockSpawn).toHaveBeenCalledWith(
				'cloudflared',
				expect.any(Array),
				expect.objectContaining({ env: expect.anything() })
			);

			mockProcess.emit('exit', 0);
		});

		it('spawns with tunnel command', async () => {
			tunnelManager.start(3000);
			await new Promise((resolve) => setImmediate(resolve));

			expect(mocks.mockSpawn).toHaveBeenCalledWith(
				expect.any(String),
				expect.arrayContaining(['tunnel']),
				expect.objectContaining({ env: expect.anything() })
			);

			mockProcess.emit('exit', 0);
		});

		it('spawns with --url argument', async () => {
			tunnelManager.start(3000);
			await new Promise((resolve) => setImmediate(resolve));

			expect(mocks.mockSpawn).toHaveBeenCalledWith(
				expect.any(String),
				expect.arrayContaining(['--url']),
				expect.objectContaining({ env: expect.anything() })
			);

			mockProcess.emit('exit', 0);
		});

		it('passes localhost URL with correct port', async () => {
			tunnelManager.start(8080);
			await new Promise((resolve) => setImmediate(resolve));

			expect(mocks.mockSpawn).toHaveBeenCalledWith(
				expect.any(String),
				expect.arrayContaining(['http://127.0.0.1:8080']),
				expect.objectContaining({ env: expect.anything() })
			);

			mockProcess.emit('exit', 0);
		});

		it('spawns with --protocol http2 to avoid QUIC URL output bug', async () => {
			tunnelManager.start(3000);
			await new Promise((resolve) => setImmediate(resolve));

			expect(mocks.mockSpawn).toHaveBeenCalledWith(
				expect.any(String),
				expect.arrayContaining(['--protocol', 'http2']),
				expect.objectContaining({ env: expect.anything() })
			);

			mockProcess.emit('exit', 0);
		});

		it('extracts URL from stdout as fallback', async () => {
			const startPromise = tunnelManager.start(3000);
			await new Promise((resolve) => setImmediate(resolve));

			// Emit URL on stdout instead of stderr
			mockProcess.stdout.emit('data', Buffer.from('https://test-fallback.trycloudflare.com'));
			const result = await startPromise;

			expect(result.success).toBe(true);
			expect(result.url).toBe('https://test-fallback.trycloudflare.com');
		});

		it('passes different ports correctly', async () => {
			tunnelManager.start(9000);
			await new Promise((resolve) => setImmediate(resolve));

			expect(mocks.mockSpawn).toHaveBeenCalledWith(
				expect.any(String),
				expect.arrayContaining(['http://127.0.0.1:9000']),
				expect.objectContaining({ env: expect.anything() })
			);

			mockProcess.emit('exit', 0);
		});

		it('logs start message', async () => {
			tunnelManager.start(3000);
			await new Promise((resolve) => setImmediate(resolve));

			expect(mocks.mockLoggerInfo).toHaveBeenCalledWith(
				expect.stringContaining('Starting cloudflared tunnel for port 3000'),
				'TunnelManager'
			);

			mockProcess.emit('exit', 0);
		});

		it('logs binary path in start message', async () => {
			mocks.mockGetCloudflaredPath.mockReturnValue('/custom/cloudflared');

			tunnelManager.start(3000);
			await new Promise((resolve) => setImmediate(resolve));

			expect(mocks.mockLoggerInfo).toHaveBeenCalledWith(
				expect.stringContaining('/custom/cloudflared'),
				'TunnelManager'
			);

			mockProcess.emit('exit', 0);
		});
	});

	// =============================================================================
	// INTERFACE EXPORTS
	// =============================================================================

	describe('exports', () => {
		it('exports tunnelManager singleton', async () => {
			const module = await import('../../main/tunnel-manager');
			expect(module.tunnelManager).toBeDefined();
			expect(typeof module.tunnelManager.start).toBe('function');
			expect(typeof module.tunnelManager.stop).toBe('function');
			expect(typeof module.tunnelManager.getStatus).toBe('function');
		});

		it('TunnelStatus interface shape from getStatus', () => {
			const status = tunnelManager.getStatus();

			// Verify all expected properties exist
			expect('isRunning' in status).toBe(true);
			expect('url' in status).toBe(true);
			expect('error' in status).toBe(true);
		});

		it('clears the stale URL and records an error after unexpected exit post-connect', async () => {
			const startPromise = tunnelManager.start(3000);
			await new Promise((resolve) => setImmediate(resolve));

			mockProcess.stderr.emit('data', Buffer.from('https://abc.trycloudflare.com'));
			await startPromise;

			mockProcess.emit('exit', 1);

			const status = tunnelManager.getStatus();
			expect(status.isRunning).toBe(false);
			// The ephemeral hostname's DNS record is gone the moment cloudflared
			// dies, so the supervisor drops the stale URL rather than showing a
			// dead link.
			expect(status.url).toBeNull();
			expect(status.error).toContain('cloudflared exited unexpectedly');
		});
	});

	// =============================================================================
	// SUPERVISION / AUTO-RESTART TESTS
	// =============================================================================

	describe('supervision', () => {
		it('auto-restarts after an unexpected exit while supervising', async () => {
			const startPromise = tunnelManager.start(3000);
			await new Promise((resolve) => setImmediate(resolve));
			mockProcess.stderr.emit('data', Buffer.from('https://abc.trycloudflare.com'));
			await startPromise;

			expect(mocks.mockSpawn).toHaveBeenCalledTimes(1);

			// Tunnel drops unexpectedly (network flap / sleep-wake).
			mockProcess.emit('exit', 1);
			expect(tunnelManager.getStatus().url).toBeNull();

			// The first backoff is INITIAL_BACKOFF_MS (1000ms); advancing past it
			// respawns cloudflared automatically.
			await vi.advanceTimersByTimeAsync(1000);
			expect(mocks.mockSpawn).toHaveBeenCalledTimes(2);
		});

		it('does not auto-restart after a user-initiated stop()', async () => {
			const startPromise = tunnelManager.start(3000);
			await new Promise((resolve) => setImmediate(resolve));
			mockProcess.stderr.emit('data', Buffer.from('https://abc.trycloudflare.com'));
			await startPromise;
			expect(mocks.mockSpawn).toHaveBeenCalledTimes(1);

			// stop() cancels supervision; the ensuing exit must be treated as
			// intentional (no restart scheduled).
			const stopPromise = tunnelManager.stop();
			mockProcess.emit('exit', 0);
			await stopPromise;

			// Even after any backoff window elapses, no new spawn occurs.
			await vi.advanceTimersByTimeAsync(5000);
			expect(mocks.mockSpawn).toHaveBeenCalledTimes(1);

			const status = tunnelManager.getStatus();
			expect(status.isRunning).toBe(false);
			expect(status.url).toBeNull();
			expect(status.error).toBeNull();
		});
	});

	describe('stop during start', () => {
		it('a stop during the cloudflared check cancels the pending start before it spawns', async () => {
			let resolveInstalled!: (installed: boolean) => void;
			mocks.mockIsCloudflaredInstalled.mockReturnValueOnce(
				new Promise<boolean>((resolve) => {
					resolveInstalled = resolve;
				})
			);

			const startPromise = tunnelManager.start(3000);
			await new Promise((resolve) => setImmediate(resolve));
			await tunnelManager.stop();
			resolveInstalled(true);

			await expect(startPromise).resolves.toEqual({
				success: false,
				error: 'Tunnel start was cancelled',
			});
			expect(mocks.mockSpawn).not.toHaveBeenCalled();
			expect(tunnelManager.getStatus().isRunning).toBe(false);
		});

		it('a URL printed while stop waits for cloudflared to exit is not a connection', async () => {
			const listener = vi.fn();
			tunnelManager.onEstablished(listener);

			const startPromise = tunnelManager.start(3000);
			await new Promise((resolve) => setImmediate(resolve));
			expect(mocks.mockSpawn).toHaveBeenCalledOnce();

			// stop() sends SIGTERM and waits; cloudflared prints its URL before it dies.
			const stopPromise = tunnelManager.stop();
			expect(mockProcess.kill).toHaveBeenCalledWith('SIGTERM');
			mockProcess.stderr.emit('data', Buffer.from('https://late.trycloudflare.com'));
			mockProcess.emit('exit', 0);
			await stopPromise;

			await expect(startPromise).resolves.toMatchObject({ success: false });
			expect(listener).not.toHaveBeenCalled();
			expect(tunnelManager.getStatus().url).toBeNull();
		});
	});

	describe('health supervision', () => {
		// The field failure: cloudflared stayed alive with 0 edge connections and
		// its hostname went NXDOMAIN, so the process supervisor never fired.
		it('restarts a live but unreachable tunnel and reconnects on a new URL', async () => {
			vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
			const established = vi.fn();
			const changed = vi.fn();
			tunnelManager.onEstablished(established);
			tunnelManager.onStateChanged(changed);
			mocks.mockProbeTunnelHealth.mockResolvedValue({
				verdict: 'down',
				connections: 0,
				detail: 'abc.trycloudflare.com does not resolve (NXDOMAIN)',
			});

			const startPromise = tunnelManager.start(3000);
			await new Promise((resolve) => setImmediate(resolve));
			expect(mocks.mockSpawn.mock.calls[0][1]).toEqual(
				expect.arrayContaining(['--metrics', '127.0.0.1:0'])
			);
			mockProcess.stderr.emit('data', Buffer.from('https://abc.trycloudflare.com\n'));
			await expect(startPromise).resolves.toMatchObject({ success: true });
			// cloudflared prints its metrics address after the URL.
			mockProcess.stderr.emit(
				'data',
				Buffer.from('INF Starting metrics server on 127.0.0.1:20241/metrics\n')
			);

			await vi.advanceTimersByTimeAsync(20000);
			expect(mocks.mockProbeTunnelHealth).toHaveBeenCalledWith({
				url: 'https://abc.trycloudflare.com',
				metricsAddress: '127.0.0.1:20241',
				named: false,
			});
			expect(tunnelManager.getStatus().health).toMatchObject({ state: 'down', connections: 0 });
			expect(mockProcess.kill).not.toHaveBeenCalled();

			// Down for the full grace period: the dead process is killed.
			await vi.advanceTimersByTimeAsync(60000);
			expect(mockProcess.kill).toHaveBeenCalledWith('SIGTERM');

			const retry = createMockProcess();
			mocks.mockSpawn.mockReturnValue(retry);
			mockProcess.emit('exit', null);
			expect(tunnelManager.getStatus()).toMatchObject({ isRunning: false, url: null });
			expect(tunnelManager.getStatus().error).toContain('NXDOMAIN');
			expect(changed).toHaveBeenCalled();

			// The supervisor respawns; the new URL reaches the stable-link listener.
			mocks.mockProbeTunnelHealth.mockResolvedValue({
				verdict: 'up',
				connections: 4,
				detail: 'public URL answered',
			});
			await vi.advanceTimersByTimeAsync(1000);
			expect(mocks.mockSpawn).toHaveBeenCalledTimes(2);
			retry.stderr.emit('data', Buffer.from('https://fresh.trycloudflare.com\n'));
			expect(established).toHaveBeenLastCalledWith('https://fresh.trycloudflare.com');
			expect(tunnelManager.getStatus()).toMatchObject({
				isRunning: true,
				url: 'https://fresh.trycloudflare.com',
				error: null,
				health: expect.objectContaining({
					restarts: 1,
					lastRestartReason: expect.stringContaining('NXDOMAIN'),
				}),
			});
		});

		it('stops probing once the user stops the tunnel', async () => {
			const startPromise = tunnelManager.start(3000);
			await new Promise((resolve) => setImmediate(resolve));
			mockProcess.stderr.emit('data', Buffer.from('https://abc.trycloudflare.com'));
			await startPromise;

			const stopPromise = tunnelManager.stop();
			mockProcess.emit('exit', 0);
			await stopPromise;
			await vi.advanceTimersByTimeAsync(60000);
			expect(mocks.mockProbeTunnelHealth).not.toHaveBeenCalled();
			expect(tunnelManager.getStatus().health).toBeNull();
		});

		it('SIGKILLs a cloudflared that ignores the health restart SIGTERM', async () => {
			vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
			mocks.mockProbeTunnelHealth.mockResolvedValue({
				verdict: 'down',
				connections: 0,
				detail: 'abc.trycloudflare.com does not resolve (NXDOMAIN)',
			});
			const startPromise = tunnelManager.start(3000);
			await new Promise((resolve) => setImmediate(resolve));
			mockProcess.stderr.emit('data', Buffer.from('https://abc.trycloudflare.com\n'));
			await startPromise;

			// The restart fires at 80s; the process ignores SIGTERM and never exits.
			await vi.advanceTimersByTimeAsync(80000);
			expect(mockProcess.kill).toHaveBeenCalledWith('SIGTERM');
			expect(mockProcess.kill).not.toHaveBeenCalledWith('SIGKILL');

			await vi.advanceTimersByTimeAsync(3000);
			expect(mockProcess.kill).toHaveBeenCalledWith('SIGKILL');
		});

		it('does not SIGKILL a cloudflared that exits on the SIGTERM', async () => {
			const startPromise = tunnelManager.start(3000);
			await new Promise((resolve) => setImmediate(resolve));
			// No URL within 30s: the startup timeout kills the attempt.
			await vi.advanceTimersByTimeAsync(30000);
			await startPromise;
			expect(mockProcess.kill).toHaveBeenCalledWith('SIGTERM');
			mockProcess.emit('exit', null);

			await vi.advanceTimersByTimeAsync(3000);
			expect(mockProcess.kill).not.toHaveBeenCalledWith('SIGKILL');
		});

		it('finds the metrics address in a chunk longer than the retained tail', async () => {
			const startPromise = tunnelManager.start(3000);
			await new Promise((resolve) => setImmediate(resolve));
			mockProcess.stderr.emit(
				'data',
				Buffer.from(`INF Starting metrics server on 127.0.0.1:53552/metrics\n${'x'.repeat(5000)}\n`)
			);
			mockProcess.stderr.emit('data', Buffer.from('https://long-chunk.trycloudflare.com\n'));
			await startPromise;

			await vi.advanceTimersByTimeAsync(20000);
			expect(mocks.mockProbeTunnelHealth).toHaveBeenCalledWith(
				expect.objectContaining({ metricsAddress: '127.0.0.1:53552' })
			);
		});

		describe('a predecessor that outlives stop()', () => {
			/** Start, stop with a cloudflared that ignores SIGTERM, then start a replacement. */
			async function replaceStuckPredecessor() {
				const first = tunnelManager.start(3000);
				await new Promise((resolve) => setImmediate(resolve));
				// stop() gives up after its SIGKILL and returns; the process has not exited.
				const stopPromise = tunnelManager.stop();
				await vi.advanceTimersByTimeAsync(3000);
				await stopPromise;

				const replacement = createMockProcess();
				mocks.mockSpawn.mockReturnValueOnce(replacement);
				const second = tunnelManager.start(3000);
				await new Promise((resolve) => setImmediate(resolve));
				replacement.stderr.emit('data', Buffer.from('https://replacement.trycloudflare.com\n'));
				await expect(second).resolves.toMatchObject({ success: true });
				return { first, replacement };
			}

			it('its late exit leaves the replacement running', async () => {
				const { first, replacement } = await replaceStuckPredecessor();

				mockProcess.emit('exit', null);
				await expect(first).resolves.toMatchObject({ success: false });
				expect(tunnelManager.getStatus()).toMatchObject({
					isRunning: true,
					url: 'https://replacement.trycloudflare.com',
					error: null,
				});

				// Nothing may restart or kill the replacement.
				await vi.advanceTimersByTimeAsync(35000);
				expect(mocks.mockSpawn).toHaveBeenCalledTimes(2);
				expect(replacement.kill).not.toHaveBeenCalled();
				expect(tunnelManager.getStatus().isRunning).toBe(true);
			});

			it('its startup timeout does not kill the replacement', async () => {
				const { first, replacement } = await replaceStuckPredecessor();

				// The predecessor never exits; its own 30s startup timeout fires.
				await vi.advanceTimersByTimeAsync(30000);
				await expect(first).resolves.toMatchObject({ success: false });
				expect(replacement.kill).not.toHaveBeenCalled();
				expect(tunnelManager.getStatus().isRunning).toBe(true);
			});
		});
	});

	describe('onEstablished', () => {
		it('notifies listeners when a supervised reconnect connects after a failed first attempt', async () => {
			const listener = vi.fn();
			tunnelManager.onEstablished(listener);

			const startPromise = tunnelManager.start(3000);
			await new Promise((resolve) => setImmediate(resolve));
			// First attempt dies before it prints a URL.
			mockProcess.emit('exit', 1);
			await expect(startPromise).resolves.toMatchObject({ success: false });
			expect(listener).not.toHaveBeenCalled();

			// The supervisor respawns and this attempt connects. startTunnel never sees it.
			const retry = createMockProcess();
			mocks.mockSpawn.mockReturnValueOnce(retry);
			await vi.advanceTimersByTimeAsync(1000);
			retry.stderr.emit('data', Buffer.from('https://abc.trycloudflare.com'));

			expect(listener).toHaveBeenCalledWith('https://abc.trycloudflare.com');
		});
	});

	describe('named tunnel', () => {
		const TOKEN = Buffer.from(
			JSON.stringify({
				a: '0123456789abcdef0123456789abcdef',
				t: '11111111-2222-3333-4444-555555555555',
				s: 'c2VjcmV0LXNlY3JldC1zZWNyZXQ=',
			})
		).toString('base64');

		it('runs a token tunnel with the token in TUNNEL_TOKEN, never on the command line', async () => {
			void tunnelManager.start(3000, { hostname: 'maestro.example.com', tunnel: TOKEN });
			await new Promise((resolve) => setImmediate(resolve));

			const [, args, options] = mocks.mockSpawn.mock.calls[0];
			expect(args).toEqual([
				'tunnel',
				'--protocol',
				'http2',
				'--metrics',
				'127.0.0.1:0',
				'run',
				'--url',
				'http://127.0.0.1:3000',
			]);
			expect(args.join(' ')).not.toContain(TOKEN);
			expect(options.env).toEqual({ PATH: '/usr/bin', TUNNEL_TOKEN: TOKEN });
		});

		it('runs a locally managed tunnel by name', async () => {
			void tunnelManager.start(3000, { hostname: 'maestro.example.com', tunnel: 'maestro' });
			await new Promise((resolve) => setImmediate(resolve));

			const [, args, options] = mocks.mockSpawn.mock.calls[0];
			expect(args).toEqual([
				'tunnel',
				'--protocol',
				'http2',
				'--metrics',
				'127.0.0.1:0',
				'run',
				'--url',
				'http://127.0.0.1:3000',
				'maestro',
			]);
			expect(options.env).not.toHaveProperty('TUNNEL_TOKEN');
		});

		it('connects on the first registered connection and reports the fixed hostname', async () => {
			const listener = vi.fn();
			tunnelManager.onEstablished(listener);

			const startPromise = tunnelManager.start(3000, {
				hostname: 'maestro.example.com',
				tunnel: TOKEN,
			});
			await new Promise((resolve) => setImmediate(resolve));
			mockProcess.stderr.emit(
				'data',
				Buffer.from(
					'2026-12-16T04:14:22Z INF Registered tunnel connection connIndex=0 protocol=http2\n'
				)
			);

			await expect(startPromise).resolves.toEqual({
				success: true,
				url: 'https://maestro.example.com',
			});
			expect(listener).toHaveBeenCalledWith('https://maestro.example.com');
			expect(tunnelManager.getStatus()).toEqual({
				isRunning: true,
				url: 'https://maestro.example.com',
				error: null,
				health: expect.objectContaining({ state: 'unknown', restarts: 0 }),
			});

			// The probe knows it is a named tunnel: a restart cannot fix its DNS route.
			await vi.advanceTimersByTimeAsync(20000);
			expect(mocks.mockProbeTunnelHealth).toHaveBeenCalledWith(
				expect.objectContaining({ url: 'https://maestro.example.com', named: true })
			);
		});

		it('ignores a trycloudflare.com address in a named tunnel log', async () => {
			const startPromise = tunnelManager.start(3000, {
				hostname: 'maestro.example.com',
				tunnel: TOKEN,
			});
			await new Promise((resolve) => setImmediate(resolve));
			mockProcess.stderr.emit('data', Buffer.from('https://abc.trycloudflare.com'));
			mockProcess.emit('exit', 1);

			await expect(startPromise).resolves.toMatchObject({ success: false });
		});

		it('fails at once and stops retrying when Cloudflare refuses the tunnel', async () => {
			const startPromise = tunnelManager.start(3000, {
				hostname: 'maestro.example.com',
				tunnel: TOKEN,
			});
			await new Promise((resolve) => setImmediate(resolve));
			// A token that parses but names no live tunnel: cloudflared retries
			// forever on its own, so Maestro must end it.
			mockProcess.stderr.emit(
				'data',
				Buffer.from(
					'ERR Register tunnel error from server side error="Failed to get tunnel" connIndex=0\n'
				)
			);

			const result = await startPromise;
			expect(result.success).toBe(false);
			expect(result.error).toMatch(/Cloudflare refused this tunnel/);
			expect(mockProcess.kill).toHaveBeenCalledWith('SIGTERM');

			mockProcess.emit('exit', 0);
			await vi.advanceTimersByTimeAsync(60000);
			expect(mocks.mockSpawn).toHaveBeenCalledTimes(1);
			expect(tunnelManager.getStatus().error).toMatch(/Cloudflare refused this tunnel/);
		});

		it('reports a malformed token without retrying', async () => {
			const startPromise = tunnelManager.start(3000, {
				hostname: 'maestro.example.com',
				tunnel: TOKEN,
			});
			await new Promise((resolve) => setImmediate(resolve));
			mockProcess.stderr.emit('data', Buffer.from('Provided Tunnel token is not valid.\n'));
			mockProcess.emit('exit', 255);

			await expect(startPromise).resolves.toMatchObject({
				success: false,
				error: expect.stringMatching(/rejected the tunnel token/),
			});
			await vi.advanceTimersByTimeAsync(60000);
			expect(mocks.mockSpawn).toHaveBeenCalledTimes(1);
		});

		it('a supervised restart keeps running the named tunnel', async () => {
			const startPromise = tunnelManager.start(3000, {
				hostname: 'maestro.example.com',
				tunnel: 'maestro',
			});
			await new Promise((resolve) => setImmediate(resolve));
			mockProcess.stderr.emit(
				'data',
				Buffer.from('INF Registered tunnel connection connIndex=0\n')
			);
			await startPromise;

			const retry = createMockProcess();
			mocks.mockSpawn.mockReturnValueOnce(retry);
			mockProcess.emit('exit', 1);
			await vi.advanceTimersByTimeAsync(1000);

			expect(mocks.mockSpawn).toHaveBeenCalledTimes(2);
			expect(mocks.mockSpawn.mock.calls[1][1]).toContain('maestro');
		});

		it('stop() forgets the named tunnel, so the next plain start is a quick tunnel', async () => {
			void tunnelManager.start(3000, { hostname: 'maestro.example.com', tunnel: 'maestro' });
			await new Promise((resolve) => setImmediate(resolve));
			const stopPromise = tunnelManager.stop();
			mockProcess.emit('exit', 0);
			await stopPromise;

			const quick = createMockProcess();
			mocks.mockSpawn.mockReturnValueOnce(quick);
			void tunnelManager.start(3000);
			await new Promise((resolve) => setImmediate(resolve));
			expect(mocks.mockSpawn.mock.calls[1][1]).toEqual([
				'tunnel',
				'--metrics',
				'127.0.0.1:0',
				'--url',
				'http://127.0.0.1:3000',
				'--protocol',
				'http2',
			]);
		});
	});
});
