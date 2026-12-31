/**
 * Computer History - reads the digests an overview is put together from
 * (Node only: CLI and main). The assembly itself is `./overview`.
 */

import {
	buildOverview,
	digestsByDay,
	type ComputerHistoryOverview,
	type OverviewRange,
} from './overview';
import {
	listDigests,
	readDigest,
	type ActivitySummary,
	type DigestInfo,
	type DigestWithBody,
} from './reader';

/**
 * The most digest files one overview opens, newest days first. Far past what
 * a year of daily digests needs; it bounds an "all time" read of a store whose
 * roll-ups are off, where every day is told by its 15-minute digests.
 */
export const MAX_OVERVIEW_DIGESTS = 1000;

/**
 * The digests that tell each day of `range` once, newest day first and in time
 * order within a day. A day that does not fit under `limit` is left out whole.
 */
export async function listOverviewDigests(
	storeDir: string,
	range: OverviewRange,
	limit = MAX_OVERVIEW_DIGESTS
): Promise<DigestInfo[]> {
	const { sinceMs, endMs } = range;
	const infos = (await listDigests(storeDir, { sinceMs, untilMs: endMs - 1 })).filter(
		// A roll-up can reach across the range's first midnight; that day is not in it.
		(d) => sinceMs === undefined || d.startMs >= sinceMs
	);
	const out: DigestInfo[] = [];
	for (const day of digestsByDay(infos)) {
		if (out.length + day.length > limit) break;
		out.push(...day);
	}
	return out;
}

/** The overview of `range` (see `overviewRange`), with the activity already read for it. */
export async function readOverview(
	storeDir: string,
	range: OverviewRange,
	activity: ActivitySummary
): Promise<ComputerHistoryOverview> {
	const digests: DigestWithBody[] = [];
	for (const info of await listOverviewDigests(storeDir, range)) {
		const body = await readDigest(storeDir, info.file);
		// Null: cleared or pruned since it was listed.
		if (body !== null) digests.push({ ...info, body });
	}
	return buildOverview({ range, digests, activity });
}
