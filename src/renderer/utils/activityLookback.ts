/**
 * Shared lookback window, bucketing, tooltip time-range, and x-axis helpers
 * for activity bar graphs (History, Agent Sessions Browser, Group Chat History).
 */

export type LookbackPeriod = {
	label: string;
	hours: number | null; // null = all time
	bucketCount: number;
};

export const LOOKBACK_OPTIONS: LookbackPeriod[] = [
	{ label: '24 hours', hours: 24, bucketCount: 24 },
	{ label: '72 hours', hours: 72, bucketCount: 24 },
	{ label: '1 week', hours: 168, bucketCount: 28 },
	{ label: '2 weeks', hours: 336, bucketCount: 28 },
	{ label: '1 month', hours: 720, bucketCount: 30 },
	{ label: '6 months', hours: 4320, bucketCount: 24 },
	{ label: '1 year', hours: 8760, bucketCount: 24 },
	{ label: 'All time', hours: null, bucketCount: 24 },
];

export interface LookbackWindow {
	startTime: number;
	endTime: number;
	msPerBucket: number;
	bucketCount: number;
}

export interface LookbackAxisLabel {
	label: string;
	index: number;
}

/** Resolve the matching LookbackPeriod entry for a given lookbackHours value. */
export function resolveLookbackOption(
	lookbackHours: number | null,
	options: readonly LookbackPeriod[] = LOOKBACK_OPTIONS,
	fallback: 'first' | 'last' = 'first'
): LookbackPeriod {
	return (
		options.find((option) => option.hours === lookbackHours) ??
		(fallback === 'last' ? options[options.length - 1] : options[0])
	);
}

/**
 * Compute startTime, endTime, msPerBucket, and bucketCount for a lookback window.
 * When `lookbackHours === null` (All time), uses `earliestTimestamp` (or 24h prior to `endTime`).
 */
export function computeLookbackWindow({
	lookbackHours,
	bucketCount,
	endTime,
	earliestTimestamp,
}: {
	lookbackHours: number | null;
	bucketCount: number;
	endTime: number;
	earliestTimestamp?: number | null;
}): LookbackWindow {
	if (lookbackHours === null) {
		const earliest = earliestTimestamp ?? endTime - 24 * 60 * 60 * 1000;
		const totalMs = Math.max(endTime - earliest, 1);
		return {
			startTime: earliest,
			endTime,
			msPerBucket: totalMs / bucketCount,
			bucketCount,
		};
	}
	const totalMs = lookbackHours * 60 * 60 * 1000;
	return {
		startTime: endTime - totalMs,
		endTime,
		msPerBucket: totalMs / bucketCount,
		bucketCount,
	};
}

/** Map a timestamp into its bucket index within `window`, or null if outside `[startTime, endTime]`. */
export function getLookbackBucketIndex(timestamp: number, window: LookbackWindow): number | null {
	if (timestamp < window.startTime || timestamp > window.endTime) return null;
	const index = Math.min(
		window.bucketCount - 1,
		Math.floor((timestamp - window.startTime) / window.msPerBucket)
	);
	return index >= 0 && index < window.bucketCount ? index : null;
}

/** Return the `[start, end]` timestamps for bucket `index`. */
export function getBucketTimeRange(
	window: LookbackWindow,
	index: number
): { start: number; end: number } {
	return {
		start: window.startTime + index * window.msPerBucket,
		end: window.startTime + (index + 1) * window.msPerBucket,
	};
}

function formatHour12(date: Date): string {
	const hour = date.getHours();
	const ampm = hour >= 12 ? 'PM' : 'AM';
	const hour12 = hour % 12 || 12;
	return `${hour12}${ampm}`;
}

function formatShortDate(date: Date): string {
	return date.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

/** Format a human-readable time range label for a hovered bucket tooltip. */
export function formatBucketTimeRange(
	window: LookbackWindow,
	index: number,
	lookbackHours: number | null
): string {
	const { start, end } = getBucketTimeRange(window, index);
	const bucketStart = new Date(start);
	const bucketEnd = new Date(end);

	if (lookbackHours !== null && lookbackHours <= 72) {
		return `${formatHour12(bucketStart)} - ${formatHour12(bucketEnd)}`;
	}
	const startDate = formatShortDate(bucketStart);
	const endDate = formatShortDate(bucketEnd);
	if (startDate === endDate) {
		return startDate;
	}
	return `${startDate} - ${endDate}`;
}

/** Format the viewport position indicator timestamp for the x-axis row. */
export function formatViewportIndicatorLabel(
	timestamp: number,
	lookbackHours: number | null
): string {
	const date = new Date(timestamp);
	if (lookbackHours !== null && lookbackHours <= 24) {
		const hour = date.getHours();
		const min = date.getMinutes();
		const ampm = hour >= 12 ? 'PM' : 'AM';
		const hour12 = hour % 12 || 12;
		return `${hour12}:${min.toString().padStart(2, '0')}${ampm}`;
	}
	return formatShortDate(date);
}

/** Build x-axis labels for a lookback window. */
export function buildLookbackAxisLabels({
	lookbackHours,
	startTime,
	bucketCount,
	intermediateTicks = true,
}: {
	lookbackHours: number | null;
	startTime: number;
	bucketCount: number;
	intermediateTicks?: boolean;
}): LookbackAxisLabel[] {
	const lastIndex = bucketCount - 1;
	if (lookbackHours === null) {
		return [
			{ label: formatShortDate(new Date(startTime)), index: 0 },
			{ label: 'Now', index: lastIndex },
		];
	}
	if (lookbackHours <= 24) {
		if (!intermediateTicks) {
			return [
				{ label: `${lookbackHours}h`, index: 0 },
				{ label: '0h', index: lastIndex },
			];
		}
		return [
			{ label: `${lookbackHours}h`, index: 0 },
			{ label: `${Math.floor((lookbackHours * 2) / 3)}h`, index: Math.floor(bucketCount / 3) },
			{ label: `${Math.floor(lookbackHours / 3)}h`, index: Math.floor((bucketCount * 2) / 3) },
			{ label: '0h', index: lastIndex },
		];
	}
	if (lookbackHours <= 168) {
		const days = Math.floor(lookbackHours / 24);
		if (!intermediateTicks) {
			return [
				{ label: `${days}d`, index: 0 },
				{ label: 'Now', index: lastIndex },
			];
		}
		return [
			{ label: `${days}d`, index: 0 },
			{ label: `${Math.floor(days / 2)}d`, index: Math.floor(bucketCount / 2) },
			{ label: 'Now', index: lastIndex },
		];
	}
	return [
		{ label: formatShortDate(new Date(startTime)), index: 0 },
		{ label: 'Now', index: lastIndex },
	];
}
