/**
 * The date this computer first used Maestro: the earliest of its History, its
 * stats database, its agents' `createdAt`, and the birth of its data directory.
 *
 * Kept in its own small file (`stats-cache/first-used.json`) rather than inside
 * `global-stats.json`, so the Usage Dashboard can read it on every query without
 * parsing the lifetime cache. It only ever moves EARLIER: a source that vanishes
 * (a cleared History, a deleted agent) never makes Maestro younger.
 *
 * Lifetime totals leave out conversations last active before it, and the
 * dashboard starts its ranges there, so the date and the totals describe the same
 * period and no range can hold a conversation the lifetime total left out.
 */

import fs from 'fs/promises';
import path from 'path';
import { getAppUserDataDir } from '../../utils/app-user-data';
import { atomicWriteFile } from '../../utils/atomic-json-store';

/**
 * Nothing Maestro recorded can be older than this (Maestro did not exist): a
 * value before it is a clock or file system fault, not a first use.
 */
export const FIRST_USE_FLOOR_MS = Date.UTC(2024, 0, 1);

/** How far past now a value may be and still count (clock skew between sources). */
const FUTURE_SLACK_MS = 24 * 60 * 60 * 1000;

/**
 * The earliest plausible time among `candidates`: finite, after
 * {@link FIRST_USE_FLOOR_MS}, and not in the future. 0, NaN and implausible
 * values are ignored. Undefined when none qualifies.
 */
export function earliestPlausibleTime(
	candidates: Iterable<number | null | undefined>,
	nowMs: number = Date.now()
): number | undefined {
	let earliest: number | undefined;
	for (const value of candidates) {
		if (typeof value !== 'number' || !Number.isFinite(value)) continue;
		if (value < FIRST_USE_FLOOR_MS || value > nowMs + FUTURE_SLACK_MS) continue;
		if (earliest === undefined || value < earliest) earliest = value;
	}
	return earliest;
}

function firstUsedPath(): string {
	return path.join(getAppUserDataDir(), 'stats-cache', 'first-used.json');
}

/** The value in memory once read; `null` means read and absent. */
let cached: number | null | undefined;
let writeChain: Promise<void> = Promise.resolve();

/** The persisted first-use time, or undefined when none has been recorded yet. */
export async function loadFirstUsedMs(): Promise<number | undefined> {
	if (cached !== undefined) return cached ?? undefined;
	try {
		const parsed = JSON.parse(await fs.readFile(firstUsedPath(), 'utf-8')) as {
			firstUsedMs?: unknown;
		};
		const value = earliestPlausibleTime([parsed.firstUsedMs as number]);
		cached = value ?? null;
	} catch {
		cached = null;
	}
	return cached ?? undefined;
}

/**
 * Record `candidates` against the persisted value: the earliest plausible one
 * wins, and the stored value is only ever replaced by an earlier one. Returns
 * the value now in force.
 */
export async function recordFirstUsedCandidates(
	candidates: Iterable<number | null | undefined>
): Promise<number | undefined> {
	const current = await loadFirstUsedMs();
	const next = earliestPlausibleTime([current, ...candidates]);
	if (next === undefined || next === current) return current;
	cached = next;
	const write = writeChain.then(async () => {
		await fs.mkdir(path.dirname(firstUsedPath()), { recursive: true });
		await atomicWriteFile(firstUsedPath(), JSON.stringify({ firstUsedMs: next }));
	});
	writeChain = write.catch(() => undefined);
	await write;
	return next;
}

/** Test seam: forget the value read into memory. */
export function resetFirstUsedForTests(): void {
	cached = undefined;
	writeChain = Promise.resolve();
}
