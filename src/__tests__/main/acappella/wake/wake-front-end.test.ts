/**
 * @file wake-front-end.test.ts
 *
 * The wake word's front-end graphs run on every 80 ms hop for as long as
 * hands-free is on. They must open with the single-thread always-on policy: the
 * ONNX Runtime default (one spinning worker per core) held about one and a half
 * cores busy on an idle 18-core machine. They must also run in worker threads,
 * because the runtime infers synchronously on whichever thread calls it.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../../main/utils/sentry', () => ({ captureException: vi.fn() }));
vi.mock('../../../../main/utils/logger', () => ({
	logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../../../main/local-models/model-store', () => ({
	modelFilePath: (id: string, file: string) => `/models/${id}/${file}`,
}));

const release = vi.fn(async () => {});
const create = vi.fn(async () => ({
	inputNames: ['x'],
	outputNames: ['y'],
	run: vi.fn(),
	release,
}));
vi.mock('../../../../main/local-models/runtime/onnx-worker-session', () => ({
	loadOnnxWorkerRuntime: vi.fn(async () => ({ InferenceSession: { create }, Tensor: class {} })),
}));

import { loadWakeFrontEndModels } from '../../../../main/acappella/wake/wake-front-end';
import {
	ALWAYS_ON_ONNX_SESSION_OPTIONS,
	ONNX_SESSION_OPTIONS,
} from '../../../../main/local-models/runtime/onnx-types';

describe('loadWakeFrontEndModels', () => {
	beforeEach(() => {
		create.mockClear();
		release.mockClear();
	});

	it('ends the first graph worker when the second graph cannot open', async () => {
		create
			.mockResolvedValueOnce({ inputNames: ['x'], outputNames: ['y'], run: vi.fn(), release })
			.mockRejectedValueOnce(new Error('missing file'));

		expect(await loadWakeFrontEndModels()).toBeNull();
		expect(release).toHaveBeenCalledTimes(1);
	});

	it.each([
		['darwin', 'arm64', true],
		['darwin', 'x64', false],
		['linux', 'arm64', false],
		['win32', 'x64', false],
	] as const)(
		'keeps profiling safe on %s/%s without changing other platforms',
		async (platform, arch, needsGuard) => {
			const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
			const archDescriptor = Object.getOwnPropertyDescriptor(process, 'arch')!;
			try {
				Object.defineProperty(process, 'platform', { value: platform, configurable: true });
				Object.defineProperty(process, 'arch', { value: arch, configurable: true });
				vi.resetModules();
				const policy = await import('../../../../main/local-models/runtime/onnx-types');
				const expected = needsGuard ? { extra: { mlas: { disable_kleidiai: '1' } } } : {};
				expect(policy.ONNX_SESSION_OPTIONS).toEqual(expected);
				for (const options of [
					policy.ALWAYS_ON_ONNX_SESSION_OPTIONS,
					policy.SPEECH_ONNX_SESSION_OPTIONS,
				]) {
					expect(options.extra).toEqual(needsGuard ? expected.extra : undefined);
				}
			} finally {
				Object.defineProperty(process, 'platform', platformDescriptor);
				Object.defineProperty(process, 'arch', archDescriptor);
				vi.resetModules();
			}
		}
	);

	it('opens both graphs with one intra-op thread, never the per-core default pool', async () => {
		const models = await loadWakeFrontEndModels();

		expect(models).not.toBeNull();
		expect(create).toHaveBeenCalledTimes(2);
		for (const [path, options] of create.mock.calls as unknown as Array<[string, unknown]>) {
			expect(path).toMatch(/\.onnx$/);
			expect(options).toBe(ALWAYS_ON_ONNX_SESSION_OPTIONS);
		}
		expect(ALWAYS_ON_ONNX_SESSION_OPTIONS).toEqual({
			...ONNX_SESSION_OPTIONS,
			intraOpNumThreads: 1,
			interOpNumThreads: 1,
			executionMode: 'sequential',
		});
	});
});
