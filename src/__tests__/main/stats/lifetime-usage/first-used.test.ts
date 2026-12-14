/**
 * The first-use date: the earliest plausible sign of Maestro on this computer,
 * persisted, and only ever moved earlier.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import os from 'os';
import path from 'path';
import { promises as fs } from 'fs';

const dataDir = vi.hoisted(() => ({ path: '' }));
vi.mock('../../../../main/utils/app-user-data', () => ({
	getAppUserDataDir: () => dataDir.path,
}));

import {
	FIRST_USE_FLOOR_MS,
	earliestPlausibleTime,
	loadFirstUsedMs,
	recordFirstUsedCandidates,
	resetFirstUsedForTests,
} from '../../../../main/stats/lifetime-usage/first-used';

const NOV_22 = Date.UTC(2025, 10, 22);

describe('earliestPlausibleTime', () => {
	it('ignores 0, NaN, values before Maestro existed, and values in the future', () => {
		const now = Date.UTC(2026, 11, 13);
		expect(
			earliestPlausibleTime(
				[0, Number.NaN, null, undefined, FIRST_USE_FLOOR_MS - 1, now + 7 * 86_400_000, NOV_22],
				now
			)
		).toBe(NOV_22);
		expect(earliestPlausibleTime([0, null], now)).toBeUndefined();
	});
});

describe('recordFirstUsedCandidates', () => {
	beforeEach(async () => {
		dataDir.path = await fs.mkdtemp(path.join(os.tmpdir(), 'maestro-first-used-'));
		resetFirstUsedForTests();
	});

	afterEach(async () => {
		await fs.rm(dataDir.path, { recursive: true, force: true });
	});

	it('persists the earliest candidate and only ever moves earlier', async () => {
		expect(await loadFirstUsedMs()).toBeUndefined();
		expect(await recordFirstUsedCandidates([NOV_22 + 86_400_000, 0])).toBe(NOV_22 + 86_400_000);
		expect(await recordFirstUsedCandidates([NOV_22])).toBe(NOV_22);
		// A later sign (a cleared History, a newer agent) never makes Maestro younger.
		expect(await recordFirstUsedCandidates([NOV_22 + 5 * 86_400_000])).toBe(NOV_22);

		resetFirstUsedForTests();
		expect(await loadFirstUsedMs()).toBe(NOV_22);
		const saved = JSON.parse(
			await fs.readFile(path.join(dataDir.path, 'stats-cache', 'first-used.json'), 'utf-8')
		);
		expect(saved).toEqual({ firstUsedMs: NOV_22 });
	});
});
