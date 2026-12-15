/**
 * @file tunnel-manager.test.ts
 * @description Tests for the TunnelManager class
 *
 * TunnelManager manages cloudflared tunnels for exposing local servers:
 * - start(port) - starts a tunnel on the specified port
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
});
