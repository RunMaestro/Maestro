import { describe, it, expect, vi, afterEach } from 'vitest';
import {
	flushBatchedOutputNow,
	flushSessionPersistenceNow,
	registerBatchedOutputFlush,
	registerSessionPersistenceFlush,
} from '../../../renderer/services/sessionPersistenceFlush';
import type { Session } from '../../../renderer/types';

describe('sessionPersistenceFlush', () => {
	afterEach(() => registerSessionPersistenceFlush(null));

	it('resolves true at once when nothing is registered', async () => {
		await expect(flushSessionPersistenceNow()).resolves.toBe(true);
	});

	it('hands the snapshot to the registered flush, waits for it, and forwards its result', async () => {
		let release!: (saved: boolean) => void;
		const flush = vi.fn(() => new Promise<boolean>((resolve) => (release = resolve)));
		registerSessionPersistenceFlush(flush);
		const sessions = [{ id: 'a' }] as Session[];

		let result: boolean | undefined;
		const pending = flushSessionPersistenceNow(sessions).then((saved) => {
			result = saved;
		});
		await Promise.resolve();

		expect(flush).toHaveBeenCalledWith(sessions);
		expect(result).toBeUndefined();
		release(false);
		await pending;
		expect(result).toBe(false);
	});

	it('lands the batched output through the registered flush, and does nothing once it is gone (R29)', () => {
		const flush = vi.fn();
		registerBatchedOutputFlush(flush);
		flushBatchedOutputNow();
		expect(flush).toHaveBeenCalledTimes(1);
		registerBatchedOutputFlush(null);
		expect(() => flushBatchedOutputNow()).not.toThrow();
		expect(flush).toHaveBeenCalledTimes(1);
	});
});
