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

	it('resolves at once, unconfirmed, when nothing is registered', async () => {
		await expect(flushSessionPersistenceNow()).resolves.toBe(false);
	});

	it('hands the snapshot to the registered flush and waits for it', async () => {
		let release!: (persisted: boolean) => void;
		const flush = vi.fn(() => new Promise<boolean>((resolve) => (release = resolve)));
		registerSessionPersistenceFlush(flush);
		const sessions = [{ id: 'a' }] as Session[];

		let done = false;
		const pending = flushSessionPersistenceNow(sessions).then((persisted) => {
			done = true;
			return persisted;
		});
		await Promise.resolve();

		expect(flush).toHaveBeenCalledWith(sessions);
		expect(done).toBe(false);
		release(true);
		// The registered flush's confirmed result is passed through.
		await expect(pending).resolves.toBe(true);
		expect(done).toBe(true);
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
