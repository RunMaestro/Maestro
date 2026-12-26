import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startMainRuntimeDiagnostics } from '../../../main/utils/main-runtime-diagnostics';
import { logger } from '../../../main/utils/logger';

vi.mock('../../../main/utils/heap-guard', () => ({
	sampleHeap: () => ({ heapUsedMB: 128, heapLimitMB: 4096, rssMB: 256, fraction: 0.03125 }),
}));

// The feature only runs on macOS (gated in src/main/index.ts). The suite fakes
// setInterval but waits on real file I/O, and on Windows a rename over a file the
// polling read holds open fails with EPERM, so a tick is lost and the sample
// count lands one short. Skip it where the feature never runs.
/** The writes are real. A poll also moves the faked clock by its interval, so that stays small. */
const REAL_IO = { interval: 5, timeout: 5_000 };
/** A tick that comes while the last write is still ending is skipped, so tick until one is taken. */
const takeSample = (taken: () => number) => {
	const before = taken();
	return vi.waitFor(() => {
		vi.advanceTimersByTime(15_000);
		expect(taken()).toBe(before + 1);
	}, REAL_IO);
};

describe.skipIf(process.platform === 'win32')('main runtime diagnostics', () => {
	let profile: string;
	let directory: string;
	let stop: (() => Promise<void>) | undefined;

	const read = (name: string) => readFile(join(directory, name), 'utf8');
	const readCurrent = () => read('current.json');

	beforeEach(async () => {
		profile = await mkdtemp(join(tmpdir(), 'main-runtime-diagnostics-'));
		directory = join(profile, 'main-runtime-diagnostics');
		vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
	});

	afterEach(async () => {
		await stop?.();
		stop = undefined;
		vi.useRealTimers();
		vi.clearAllMocks();
		await rm(profile, { recursive: true, force: true });
	});

	it('writes allowlisted main-process fields and counts, and retains only the newest 20 samples', async () => {
		const cases = [
			'autorun:synthetic-project',
			'session:synthetic-tab',
			'cue:run:synthetic-trigger',
			'groupchat:synthetic-chat',
			'unknown:synthetic-value',
		];
		let turn = 0;
		stop = await startMainRuntimeDiagnostics(profile, '1.0.0-test', () => [
			...cases,
			...Array.from({ length: turn++ }, (_, index) => `session:synthetic-${index}`),
		]);

		for (let count = 1; count <= 24; count += 1) {
			await vi.waitFor(async () => {
				const raw = await readCurrent();
				const snapshot = JSON.parse(raw);
				expect(raw).not.toContain('synthetic-');
				expect(snapshot.pid).toBe(process.pid);
				expect(snapshot.maestroVersion).toBe('1.0.0-test');
				expect(snapshot.samples).toHaveLength(Math.min(count, 20));
				expect(snapshot.samples.at(-1)).toEqual({
					sampledAt: expect.any(String),
					uptimeMs: expect.any(Number),
					heapUsedMB: 128,
					heapLimitMB: 4096,
					rssMB: 256,
					autorunRuns: 1,
					agentProcesses: count,
					cueRuns: 1,
					groupChats: 1,
				});
			}, REAL_IO);
			if (count < 24) await takeSample(() => turn);
		}
		expect(JSON.parse(await readCurrent()).samples[0].agentProcesses).toBe(5);
		await stop();
		const lastSnapshot = await readCurrent();
		vi.advanceTimersByTime(30_000);
		expect(await readCurrent()).toBe(lastSnapshot);
	});

	it('preserves the last published snapshot on relaunch even with an interrupted staging write', async () => {
		stop = await startMainRuntimeDiagnostics(profile, '1.0.0-test', () => ['autorun:first']);
		await stop();
		const firstSnapshot = await readCurrent();
		await writeFile(join(directory, 'current.tmp'), '{"interrupted":', { mode: 0o600 });

		stop = await startMainRuntimeDiagnostics(profile, '1.0.1-test', () => []);
		await stop();
		expect(await read('previous.json')).toBe(firstSnapshot);
		const secondSnapshot = await readCurrent();
		expect(JSON.parse(secondSnapshot).maestroVersion).toBe('1.0.1-test');

		stop = await startMainRuntimeDiagnostics(profile, '1.0.2-test', () => []);
		await stop();
		expect(await read('previous.json')).toBe(secondSnapshot);
		expect((await readdir(directory)).sort()).toEqual(['current.json', 'previous.json']);
		if (process.platform !== 'win32') {
			expect((await stat(join(directory, 'current.json'))).mode & 0o777).toBe(0o600);
		}
	});

	it('leaves the last complete snapshot readable when writing fails and recovers on a later tick', async () => {
		let samples = 0;
		stop = await startMainRuntimeDiagnostics(profile, '1.0.0-test', () => {
			samples += 1;
			return [];
		});
		await vi.waitFor(readCurrent, REAL_IO);
		const firstSnapshot = await readCurrent();
		const staging = join(directory, 'current.tmp');
		await mkdir(staging);

		await takeSample(() => samples);
		await vi.waitFor(() => expect(logger.warn).toHaveBeenCalledTimes(1), REAL_IO);
		expect(await readCurrent()).toBe(firstSnapshot);
		await rm(staging, { recursive: true });

		await takeSample(() => samples);
		await stop();
		expect(JSON.parse(await readCurrent()).samples).toHaveLength(3);
	});
});
