import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../utils/execFile', () => ({ execFileNoThrow: vi.fn() }));
vi.mock('../../../utils/logger', () => ({ logger: { debug: vi.fn() } }));
vi.mock('../../../utils/sentry', () => ({ captureException: vi.fn() }));
vi.mock('../../../../shared/platformDetection', () => ({
	isWindows: vi.fn(() => false),
	isLinux: vi.fn(() => false),
}));

import { execFileNoThrow } from '../../../utils/execFile';
import { captureException } from '../../../utils/sentry';
import {
	parseCpuTimeMs,
	parseProcStat,
	parsePsStats,
	parseWindowsStats,
	resetProcessUsageSamples,
	sampleProcessUsage,
} from '../processUsage';

const mockExec = vi.mocked(execFileNoThrow);
const psReturns = (...lines: string[]) =>
	mockExec.mockResolvedValueOnce({ stdout: lines.join('\n'), stderr: '', exitCode: 0 });

describe('parsers', () => {
	it('reads every form of the ps TIME column', () => {
		expect(parseCpuTimeMs('0:01.23')).toBe(1230);
		expect(parseCpuTimeMs('123:45.67')).toBe(7_425_670);
		expect(parseCpuTimeMs('01:02:03')).toBe(3_723_000);
		expect(parseCpuTimeMs('2-01:00:00')).toBe(176_400_000);
	});

	it('reads ps rows and skips anything else', () => {
		expect(parsePsStats('  10     1   2048   0:01.00\ngarbage\n')).toEqual([
			{ pid: 10, ppid: 1, memoryBytes: 2048 * 1024, cpuMs: 1000 },
		]);
	});

	it('reads /proc stat when the command holds spaces and parentheses', () => {
		const stat = '42 (my (odd) app) S 7 0 0 0 0 0 0 0 0 0 150 50 0 0 20 0 1 0 100 9999 3 0 0';
		expect(parseProcStat(stat, 4096)).toEqual({
			pid: 42,
			ppid: 7,
			cpuMs: 2000,
			memoryBytes: 3 * 4096,
		});
		expect(parseProcStat('', 4096)).toBeNull();
	});

	it('reads the Windows query output', () => {
		expect(parseWindowsStats('100 4 25000000 1048576\r\n')).toEqual([
			{ pid: 100, ppid: 4, cpuMs: 2500, memoryBytes: 1048576 },
		]);
	});
});

describe('sampleProcessUsage', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(1_700_000_000_000);
		mockExec.mockReset();
		resetProcessUsageSamples();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it('adds descendants to each process and measures CPU between samples', async () => {
		psReturns('10 1 100 0:01.00', '11 10 200 0:02.00', '12 11 300 0:00.00', '99 1 900 0:09.00');
		const first = await sampleProcessUsage([10]);
		expect(first.get(10)).toEqual({ memoryBytes: 600 * 1024, cpuPercent: undefined });

		vi.advanceTimersByTime(2000);
		// 0.5 s and 1 s of CPU over 2 s, plus a new child that used 0.5 s.
		psReturns('10 1 100 0:01.50', '11 10 200 0:03.00', '13 11 100 0:00.50', '99 1 900 0:19.00');
		const second = await sampleProcessUsage([10]);
		expect(second.get(10)).toEqual({ memoryBytes: 400 * 1024, cpuPercent: 100 });
	});

	it('leaves out a process that no longer exists', async () => {
		psReturns('10 1 100 0:01.00');
		expect([...(await sampleProcessUsage([10, 555])).keys()]).toEqual([10]);
	});

	it('shares one snapshot between callers close together', async () => {
		psReturns('10 1 100 0:01.00');
		await Promise.all([sampleProcessUsage([10]), sampleProcessUsage([10])]);
		await sampleProcessUsage([10]);
		expect(mockExec).toHaveBeenCalledTimes(1);
	});

	it('starts CPU over when the last sample is old', async () => {
		psReturns('10 1 100 0:01.00');
		await sampleProcessUsage([10]);
		vi.advanceTimersByTime(60_000);
		psReturns('10 1 100 0:31.00');
		expect((await sampleProcessUsage([10])).get(10)?.cpuPercent).toBeUndefined();
	});

	it('returns nothing, rather than failing the process list, when sampling breaks', async () => {
		mockExec.mockResolvedValueOnce({ stdout: '', stderr: 'nope', exitCode: 1 });
		expect((await sampleProcessUsage([10])).size).toBe(0);
		mockExec.mockRejectedValueOnce(new Error('boom'));
		expect((await sampleProcessUsage([10])).size).toBe(0);
		expect(captureException).toHaveBeenCalledTimes(1);
	});

	it('does not read the system when there is nothing to measure', async () => {
		await sampleProcessUsage([]);
		expect(mockExec).not.toHaveBeenCalled();
	});
});
