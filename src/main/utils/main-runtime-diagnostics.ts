import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { serializeError } from '../../shared/serializeError';
import { summarizeWorkReasons } from '../../shared/sentryContext';
import { sampleHeap } from './heap-guard';
import { logger } from './logger';

const SAMPLE_INTERVAL_MS = 15_000;
const MAX_SAMPLES = 20;

/**
 * Keep recent main-process samples on disk for incidents with no native report.
 * The desktop single-instance lock must be held for this userData directory.
 */
export async function startMainRuntimeDiagnostics(
	userDataPath: string,
	maestroVersion: string,
	readWorkReasons: () => Iterable<string>
): Promise<() => Promise<void>> {
	const dir = join(userDataPath, 'main-runtime-diagnostics');
	const current = join(dir, 'current.json');
	const previous = join(dir, 'previous.json');
	const staging = join(dir, 'current.tmp');
	await mkdir(dir, { recursive: true, mode: 0o700 });
	try {
		await rename(current, previous);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
	}

	const collect = () => {
		const { heapUsedMB, heapLimitMB, rssMB } = sampleHeap();
		return {
			sampledAt: new Date().toISOString(),
			uptimeMs: Math.round(process.uptime() * 1000),
			heapUsedMB,
			heapLimitMB,
			rssMB,
			...summarizeWorkReasons(readWorkReasons()),
		};
	};
	const samples: ReturnType<typeof collect>[] = [];
	const runtime = {
		schemaVersion: 1,
		maestroVersion,
		electronVersion: process.versions.electron,
		pid: process.pid,
	};
	let pending: Promise<void> | undefined;
	let warned = false;

	async function save() {
		samples.push(collect());
		if (samples.length > MAX_SAMPLES) samples.shift();
		// With one writer, a fixed staging path keeps disk use bounded even if
		// Maestro dies mid-write on consecutive launches. The last published
		// JSON remains readable while staging is incomplete.
		await writeFile(staging, JSON.stringify({ ...runtime, samples }), { mode: 0o600 });
		await rename(staging, current);
	}

	function tick() {
		if (pending) return;
		pending = save()
			.catch((error: unknown) => {
				if (warned) return;
				warned = true;
				logger.warn(
					'Could not save local main runtime diagnostics',
					'MainRuntimeDiagnostics',
					serializeError(error)
				);
			})
			.finally(() => {
				pending = undefined;
			});
	}

	tick();
	const timer = setInterval(tick, SAMPLE_INTERVAL_MS);
	timer.unref();
	return async () => {
		clearInterval(timer);
		await pending;
	};
}
