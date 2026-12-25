/**
 * Antigravity plan quota: the snapshot shape both processes read, and the
 * parser for the answer `agy usage --json` gives.
 *
 * agy reports quota per model GROUP (Gemini, and the third-party models it
 * resells), each with its own five-hour and weekly bucket, as the fraction that
 * is LEFT. Maestro draws the fraction that is USED, like every other provider.
 */

export type AntigravityUsageAuthState = 'authenticated' | 'unauthenticated' | 'error';

export interface AntigravityUsageWindow {
	/** agy's own bucket id (`gemini-weekly`, `3p-5h`). */
	id: string;
	/** Row label: the model group and the window (`Gemini (weekly)`). */
	label: string;
	/** Percent used, 0-100. */
	percent: number;
	/** Absent while no window runs: it starts with the next request. */
	resetsAt?: string;
}

export interface AntigravityUsageSnapshot {
	sampledAt: string;
	/** agy's state directory. One per computer: agy has no account selector. */
	accountKey: string;
	authState: AntigravityUsageAuthState;
	/**
	 * What the account last reported. A signed-out sample keeps the previous
	 * windows, so the quota group stays and can offer the login.
	 */
	windows: AntigravityUsageWindow[];
	error?: string;
}

interface AgyQuotaBucket {
	id?: unknown;
	name?: unknown;
	window?: unknown;
	remaining_fraction?: unknown;
	reset_time?: unknown;
}

function text(value: unknown): string {
	return typeof value === 'string' ? value.trim() : '';
}

function parseBucket(groupLabel: string, bucket: AgyQuotaBucket): AntigravityUsageWindow | null {
	const remaining = bucket?.remaining_fraction;
	// agy leaves the fraction out when it does not know it, and for a bucket it
	// counts in requests. Neither is a percentage, and neither means 0% left.
	if (typeof remaining !== 'number' || !Number.isFinite(remaining)) return null;
	const windowLabel = text(bucket.window) || text(bucket.name);
	const label = windowLabel ? `${groupLabel} (${windowLabel})` : groupLabel;
	const used = Math.min(100, Math.max(0, (1 - remaining) * 100));
	const resetsAt = text(bucket.reset_time);
	return {
		id: text(bucket.id) || label,
		label,
		percent: Math.round(used * 10) / 10,
		...(Number.isFinite(Date.parse(resetsAt)) ? { resetsAt } : {}),
	};
}

/**
 * The quota windows in an `agy usage --json` result, or null when `result` is
 * not that answer. An empty list is a real answer: a plan with a shared pool
 * reports groups with no metered bucket.
 */
export function parseAntigravityUsage(
	result: Record<string, unknown> | null
): AntigravityUsageWindow[] | null {
	if (!result || result.status !== 'SUCCESS') return null;
	const command = result.command as { name?: unknown; data?: { groups?: unknown } } | undefined;
	if (command?.name !== 'usage' || !command.data) return null;
	const groups = Array.isArray(command.data.groups) ? command.data.groups : [];
	const windows: AntigravityUsageWindow[] = [];
	for (const group of groups as Array<{ name?: unknown; buckets?: unknown } | null>) {
		if (!Array.isArray(group?.buckets)) continue;
		// "Claude and GPT models" does not fit the label column with its window.
		const groupLabel = text(group.name).replace(/\s+models$/i, '') || 'Quota';
		const buckets = (group.buckets as AgyQuotaBucket[]).slice();
		// The short window first, as the other quota panels draw it.
		buckets.sort((a, b) => Number(a?.window === 'weekly') - Number(b?.window === 'weekly'));
		for (const bucket of buckets) {
			const parsed = parseBucket(groupLabel, bucket);
			if (parsed) windows.push(parsed);
		}
	}
	return windows;
}
