/**
 * @file profiling.test.ts
 * @description Tests for the `profiling start|stop|status` CLI commands.
 */

import { describe, it, expect, vi, beforeEach, type MockInstance } from 'vitest';
import path from 'path';
import os from 'os';

vi.mock('../../../cli/services/maestro-client', () => ({ withMaestroClient: vi.fn() }));
vi.mock('../../../cli/services/storage', () => ({
	resolveAgentId: vi.fn((ref: string) => {
		if (ref === 'Maestro' || ref === 'agent-1') return 'agent-1';
		throw new Error(`Agent not found: ${ref}`);
	}),
	readSessions: vi.fn(() => [{ id: 'agent-1', name: '🎼 Maestro' }]),
}));

import { profilingStart, profilingStop, profilingStatus } from '../../../cli/commands/profiling';
import { withMaestroClient } from '../../../cli/services/maestro-client';

/** Capture the payload + responseType + timeout passed to sendCommand. */
function mockSend(result: Record<string, unknown>) {
	const captured: { payload?: Record<string, unknown>; responseType?: string; timeout?: number } =
		{};
	vi.mocked(withMaestroClient).mockImplementation(async (action) =>
		action({
			sendCommand: vi
				.fn()
				.mockImplementation((payload: Record<string, unknown>, rt: string, timeout?: number) => {
					captured.payload = payload;
					captured.responseType = rt;
					captured.timeout = timeout;
					return Promise.resolve(result);
				}),
		} as never)
	);
	return captured;
}

describe('profiling commands', () => {
	let processExitSpy: MockInstance;

	beforeEach(() => {
		vi.clearAllMocks();
		vi.spyOn(console, 'log').mockImplementation(() => {});
		vi.spyOn(console, 'error').mockImplementation(() => {});
		processExitSpy = vi.spyOn(process, 'exit').mockImplementation(() => {
			throw new Error('__exit__');
		});
	});

	describe('start', () => {
		it('sends profiling_start and expects profiling_start_result', async () => {
			const cap = mockSend({ success: true, active: true });
			await profilingStart({});
			expect(cap.payload?.type).toBe('profiling_start');
			expect(cap.responseType).toBe('profiling_start_result');
		});

		it('exits non-zero when the app reports failure', async () => {
			mockSend({ success: false, error: 'boom' });
			await expect(profilingStart({})).rejects.toThrow('__exit__');
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});

		it('sends no cap and no target by default', async () => {
			const cap = mockSend({ success: true, active: true });
			await profilingStart({});
			expect(cap.payload).toMatchObject({ maxDurationMs: null, sendTo: null });
		});

		it('sends --max as a cap in ms and --send-to as a resolved agent', async () => {
			const cap = mockSend({ success: true, active: true });
			await profilingStart({ max: '2m', sendTo: 'Maestro' });
			expect(cap.payload).toMatchObject({
				type: 'profiling_start',
				maxDurationMs: 120_000,
				sendTo: { agentId: 'agent-1', agentName: '🎼 Maestro' },
			});
			expect(console.log).toHaveBeenCalledWith(
				'  Then 🎼 Maestro gets it in a new tab for analysis.'
			);
		});

		it('treats --max full as no time cap', async () => {
			const cap = mockSend({ success: true, active: true });
			await profilingStart({ max: 'full' });
			expect(cap.payload).toMatchObject({ maxDurationMs: null });
		});

		it('refuses a bad --max before connecting', async () => {
			await expect(profilingStart({ max: '10m' })).rejects.toThrow('__exit__');
			expect(withMaestroClient).not.toHaveBeenCalled();
			expect(console.error).toHaveBeenCalledWith(
				"Error: Invalid --max value '10m'. Use one of: 30s, 1m, 2m, 5m, full"
			);
		});

		it('refuses an unknown --send-to agent before connecting', async () => {
			await expect(profilingStart({ sendTo: 'Nobody' })).rejects.toThrow('__exit__');
			expect(withMaestroClient).not.toHaveBeenCalled();
			expect(console.error).toHaveBeenCalledWith('Error: Agent not found: Nobody');
		});
	});

	describe('stop', () => {
		it('requires --output and exits before connecting when missing', async () => {
			await expect(profilingStop({})).rejects.toThrow('__exit__');
			expect(withMaestroClient).not.toHaveBeenCalled();
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});

		it('resolves a relative output path to absolute and sends a long timeout', async () => {
			const cap = mockSend({ success: true, path: '/tmp/out.zip', durationMs: 1234 });
			await profilingStop({ output: 'sub/out.zip' });
			expect(cap.payload?.type).toBe('profiling_stop');
			expect(cap.responseType).toBe('profiling_stop_result');
			const outputPath = cap.payload?.outputPath as string;
			expect(path.isAbsolute(outputPath)).toBe(true);
			expect(outputPath.endsWith(path.join('sub', 'out.zip'))).toBe(true);
			// Compression is slow; the command must raise the default 10s timeout.
			expect(cap.timeout ?? 0).toBeGreaterThan(60_000);
		});

		it('expands a leading ~ to the home directory', async () => {
			const cap = mockSend({ success: true, path: '/x.zip' });
			await profilingStop({ output: '~/Desktop/p.zip' });
			const outputPath = cap.payload?.outputPath as string;
			expect(outputPath).toBe(path.join(os.homedir(), 'Desktop', 'p.zip'));
		});

		it('exits non-zero when the app reports failure', async () => {
			mockSend({ success: false, error: 'no active recording' });
			await expect(profilingStop({ output: '/tmp/p.zip' })).rejects.toThrow('__exit__');
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});
	});

	describe('status', () => {
		it('sends profiling_status and prints active state as JSON', async () => {
			const cap = mockSend({ success: true, active: true, elapsedMs: 4200 });
			await profilingStatus({ json: true });
			expect(cap.payload?.type).toBe('profiling_status');
			expect(cap.responseType).toBe('profiling_status_result');
			expect(console.log).toHaveBeenCalledWith(expect.stringContaining('"active":true'));
		});

		it('reports the cap, time left, and target', async () => {
			mockSend({
				success: true,
				active: true,
				elapsedMs: 15_000,
				bufferPercent: 0.2,
				maxDurationMs: 60_000,
				remainingMs: 45_000,
				sendTo: { agentId: 'agent-1', agentName: 'Maestro' },
			});
			await profilingStatus({});
			expect(console.log).toHaveBeenCalledWith('  Time cap 1m, 45s left');
			expect(console.log).toHaveBeenCalledWith('  Result goes to Maestro');
		});

		it('includes the cap, time left, and target in JSON', async () => {
			mockSend({
				success: true,
				active: true,
				maxDurationMs: 30_000,
				remainingMs: 1_000,
				sendTo: { agentId: 'agent-1', agentName: 'Maestro' },
			});
			await profilingStatus({ json: true });
			const printed = JSON.parse(vi.mocked(console.log).mock.calls[0][0] as string);
			expect(printed).toMatchObject({
				maxDurationMs: 30_000,
				remainingMs: 1_000,
				sendTo: { agentId: 'agent-1', agentName: 'Maestro' },
			});
		});
	});

	describe('status when captures are unavailable', () => {
		const unavailableReason = 'Performance capture is unavailable until Maestro restarts';

		it('prints the reason', async () => {
			mockSend({ success: true, active: false, unavailableReason });
			await profilingStatus({});
			expect(console.log).toHaveBeenCalledWith('Profiling is not active');
			expect(console.log).toHaveBeenCalledWith(`  ${unavailableReason}`);
		});

		it('includes the reason in JSON', async () => {
			mockSend({ success: true, active: false, unavailableReason });
			await profilingStatus({ json: true });
			expect(console.log).toHaveBeenCalledTimes(1);
			const printed = JSON.parse(vi.mocked(console.log).mock.calls[0][0] as string);
			expect(printed).toMatchObject({ active: false, unavailableReason });
		});
	});

	describe('stop hand-off', () => {
		it('says which agent received the profile', async () => {
			mockSend({
				success: true,
				path: '/tmp/p.zip',
				handoff: { agentId: 'agent-1', agentName: 'Maestro', delivered: true },
			});
			await profilingStop({ output: '/tmp/p.zip' });
			expect(console.log).toHaveBeenCalledWith('  Sent to Maestro for analysis in a new tab.');
		});
	});
});
