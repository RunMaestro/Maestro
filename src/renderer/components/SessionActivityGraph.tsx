import React, { useMemo } from 'react';
import type { Theme } from '../types';
import {
	LOOKBACK_OPTIONS,
	computeLookbackWindow,
	getLookbackBucketIndex,
	resolveLookbackOption,
	type LookbackPeriod,
} from '../utils/activityLookback';
import { ActivityBarGraph, type ActivityBarBucket } from './ui/ActivityBarGraph';

export { LOOKBACK_OPTIONS };
export type { LookbackPeriod };

// Generic entry type - just needs timestamp
export interface ActivityEntry {
	timestamp: string | number;
}

interface SessionActivityGraphProps {
	entries: ActivityEntry[];
	theme: Theme;
	onBarClick?: (bucketStartTime: number, bucketEndTime: number) => void;
	lookbackHours: number | null; // null = all time
	onLookbackChange: (hours: number | null) => void;
	className?: string;
}

export const SessionActivityGraph: React.FC<SessionActivityGraphProps> = ({
	entries,
	theme,
	onBarClick,
	lookbackHours,
	onLookbackChange,
	className = '',
}) => {
	// Default to "All time" when lookbackHours doesn't match a preset
	const lookbackConfig = useMemo(
		() => resolveLookbackOption(lookbackHours, LOOKBACK_OPTIONS, 'last'),
		[lookbackHours]
	);

	// Use current time as the end of our window - stabilized to avoid recalculation on every render
	const endTime = useMemo(() => Date.now(), [entries.length, lookbackHours]);

	const timestamps = useMemo(
		() =>
			entries.map((e) =>
				typeof e.timestamp === 'string' ? new Date(e.timestamp).getTime() : e.timestamp
			),
		[entries]
	);

	const lookbackWindow = useMemo(
		() =>
			computeLookbackWindow({
				lookbackHours,
				bucketCount: lookbackConfig.bucketCount,
				endTime,
				earliestTimestamp: timestamps.length > 0 ? Math.min(...timestamps) : undefined,
			}),
		[timestamps, endTime, lookbackHours, lookbackConfig.bucketCount]
	);

	const bucketData = useMemo(() => {
		const buckets: number[] = Array.from({ length: lookbackWindow.bucketCount }, () => 0);
		for (const timestamp of timestamps) {
			const bucketIndex = getLookbackBucketIndex(timestamp, lookbackWindow);
			if (bucketIndex !== null) {
				buckets[bucketIndex]++;
			}
		}
		return buckets;
	}, [timestamps, lookbackWindow]);

	const totalSessions = useMemo(
		() => bucketData.reduce((sum, count) => sum + count, 0),
		[bucketData]
	);

	const barBuckets = useMemo<ActivityBarBucket[]>(
		() =>
			bucketData.map((count) => ({
				total: count,
				segments: count > 0 ? [{ key: 'sessions', value: count, color: theme.colors.accent }] : [],
			})),
		[bucketData, theme.colors.accent]
	);

	return (
		<ActivityBarGraph
			theme={theme}
			buckets={barBuckets}
			window={lookbackWindow}
			lookbackHours={lookbackHours}
			onLookbackChange={onLookbackChange}
			onBarClick={onBarClick}
			className={`flex-1 min-w-0 flex flex-col relative ${className}`}
			containerTitle={`${lookbackConfig.label}: ${totalSessions} session${totalSessions !== 1 ? 's' : ''} (right-click to change)`}
			tooltipHeaderClassName="mb-0.5"
			renderTooltipContent={(index) => (
				<div className="flex items-center justify-between gap-3">
					<span style={{ color: theme.colors.textDim }}>Sessions</span>
					<span className="font-bold" style={{ color: theme.colors.accent }}>
						{bucketData[index]}
					</span>
				</div>
			)}
		/>
	);
};
