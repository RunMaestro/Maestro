/**
 * Tests for `worker-isolation.ts`: a worker thread that runs out of its heap cap dies alone, and nothing in
 * main starts a thread without that cap. An uncapped thread shares main's 4 GB and can abort the app.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startWorkerThread, WORKER_THREAD_HEAP_MB } from '../../../main/utils/worker-isolation';

const MAIN = path.resolve(__dirname, '../../../main');

function sourceFiles(dir: string): string[] {
	return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) return sourceFiles(full);
		return entry.name.endsWith('.ts') ? [full] : [];
	});
}

describe('startWorkerThread', () => {
	let dir: string;
	beforeAll(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-isolation-'));
	});
	afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

	it('starts the thread with its data and the heap cap', async () => {
		const script = path.join(dir, 'report.js');
		fs.writeFileSync(
			script,
			`const { parentPort, workerData, resourceLimits } = require('worker_threads');
parentPort.postMessage({ workerData, cap: resourceLimits.maxOldGenerationSizeMb });`
		);
		const worker = startWorkerThread(script, { workerData: { root: '/vault' } });
		const message = await new Promise((resolve, reject) => {
			worker.once('message', resolve);
			worker.once('error', reject);
		});
		expect(message).toEqual({ workerData: { root: '/vault' }, cap: WORKER_THREAD_HEAP_MB });
		await worker.terminate();
	});
});

describe('worker threads in main', () => {
	it('all start through startWorkerThread', () => {
		const bare = sourceFiles(MAIN)
			.filter((file) => path.basename(file) !== 'worker-isolation.ts')
			.filter((file) => /^(?!\s*(\*|\/\/)).*\bnew Worker\(/m.test(fs.readFileSync(file, 'utf8')))
			.map((file) => path.relative(MAIN, file));
		expect(bare).toEqual([]);
	});
});
