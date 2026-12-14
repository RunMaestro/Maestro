import React, { useMemo } from 'react';
import type { Theme, HistoryEntry, HistoryEntryType } from '../../types';
import { CUE_COLOR, AGENT_COLOR } from './historyConstants';
import { useSettingsStore } from '../../stores/settingsStore';
import { COLORBLIND_STATUS_COLORS } from '../../constants/colorblindPalettes';
import type { GraphBucket } from '../../../shared/history';
import {
	computeLookbackWindow,
	getLookbackBucketIndex,
	resolveLookbackOption,
} from '../../utils/activityLookback';
import { ActivityBarGraph, type ActivityBarBucket } from '../ui/ActivityBarGraph';

/**
 * A `GraphBucket` as received/computed by the renderer, where `agent` may be
 * absent: buckets cached to disk (or returned by an older backend) predate
 * the AGENT series, and treating a missing count as 0 is correct - those
 * entries were tallied into `auto` back when consults were written as AUTO.
 */
export type PrecomputedGraphBucket = Omit<GraphBucket, 'agent'> & { agent?: number };

// Activity bar graph component with configurable lookback window
export interface ActivityGraphProps {
	entries: HistoryEntry[];
	theme: Theme;
	viewportRange?: { start: number; end: number }; // Timestamps of currently visible entries in the list
	onBarClick?: (bucketStartTime: number, bucketEndTime: number) => void;
	lookbackHours: number | null; // null = all time
	onLookbackChange: (hours: number | null) => void;
	/** Pre-computed buckets from backend (uses all entries, not just first page) */
	precomputedBuckets?: PrecomputedGraphBucket[];
	/**
	 * Time range that `precomputedBuckets` actually spans. When the buckets
	 * come from the server's all-time aggregate, the renderer's loaded
	 * `entries` won't contain the earliest entry - so deriving the axis
	 * range from `entries` would mismatch the buckets. Pass the server's
	 * earliest/latest here to keep them aligned.
	 */
	precomputedRange?: { start: number; end: number };
	/** Always show the viewport date label, repositioning near edges instead of hiding */
	alwaysShowViewportLabel?: boolean;
	/**
	 * Active entry-type filters from the surrounding panel. When provided,
	 * deselected types are zeroed out of every bucket so the graph stays in
	 * sync with the list below (e.g. turning off the CUE chip hides the cyan
	 * segments). Omit to show all types unconditionally.
	 */
	activeFilters?: Set<HistoryEntryType>;
}

export const ActivityGraph: React.FC<ActivityGraphProps> = ({
	entries,
	theme,
	viewportRange,
	onBarClick,
	lookbackHours,
	onLookbackChange,
	precomputedBuckets,
	precomputedRange,
	alwaysShowViewportLabel = false,
	activeFilters,
}) => {
	const colorBlindMode = useSettingsStore((s) => s.colorBlindMode);
	const maestroCueEnabled = useSettingsStore((s) => s.encoreFeatures?.maestroCue === true);
	const autoBarColor = colorBlindMode ? COLORBLIND_STATUS_COLORS.warning : theme.colors.warning;

	const lookbackConfig = useMemo(() => resolveLookbackOption(lookbackHours), [lookbackHours]);

	// Always use current time as the end of the window (graph is static).
	// When a precomputed range is provided, prefer its `end` so the axis
	// stays consistent with the server's snapshot.
	const endTime = precomputedRange?.end ?? Date.now();

	const lookbackWindow = useMemo(() => {
		const earliestTimestamp =
			precomputedRange?.start ??
			(entries.length > 0 ? Math.min(...entries.map((e) => e.timestamp)) : undefined);
		return computeLookbackWindow({
			lookbackHours,
			bucketCount: lookbackConfig.bucketCount,
			endTime,
			earliestTimestamp,
		});
	}, [entries, endTime, lookbackHours, lookbackConfig.bucketCount, precomputedRange]);

	// Group entries into buckets - use precomputed data from backend when available
	const bucketData = useMemo(() => {
		const rawBuckets =
			precomputedBuckets && precomputedBuckets.length === lookbackWindow.bucketCount
				? precomputedBuckets
				: (() => {
						const buckets: PrecomputedGraphBucket[] = Array.from(
							{ length: lookbackWindow.bucketCount },
							() => ({ auto: 0, user: 0, cue: 0, agent: 0 })
						);

						entries.forEach((entry) => {
							const bucketIndex = getLookbackBucketIndex(entry.timestamp, lookbackWindow);
							if (bucketIndex === null) return;
							if (entry.type === 'AUTO') {
								buckets[bucketIndex].auto++;
							} else if (entry.type === 'USER') {
								buckets[bucketIndex].user++;
							} else if (entry.type === 'CUE') {
								buckets[bucketIndex].cue++;
							} else if (entry.type === 'AGENT') {
								buckets[bucketIndex].agent = (buckets[bucketIndex].agent ?? 0) + 1;
							}
						});

						return buckets;
					})();

		// Mask out deselected types so the graph mirrors the filtered list.
		if (!activeFilters) return rawBuckets;
		return rawBuckets.map((b) => ({
			auto: activeFilters.has('AUTO') ? b.auto : 0,
			user: activeFilters.has('USER') ? b.user : 0,
			cue: activeFilters.has('CUE') ? b.cue : 0,
			agent: activeFilters.has('AGENT') ? (b.agent ?? 0) : 0,
		}));
	}, [precomputedBuckets, entries, lookbackWindow, activeFilters]);

	const { totalAuto, totalUser, totalCue, totalAgent } = useMemo(() => {
		let auto = 0;
		let user = 0;
		let cue = 0;
		let agent = 0;
		for (const b of bucketData) {
			auto += b.auto;
			user += b.user;
			cue += b.cue;
			agent += b.agent ?? 0;
		}
		return { totalAuto: auto, totalUser: user, totalCue: cue, totalAgent: agent };
	}, [bucketData]);

	const barBuckets = useMemo<ActivityBarBucket[]>(
		() =>
			bucketData.map((bucket) => {
				const agentCount = bucket.agent ?? 0;
				return {
					total: bucket.auto + bucket.user + bucket.cue + agentCount,
					segments: [
						{ key: 'auto', value: bucket.auto, color: autoBarColor },
						{ key: 'cue', value: bucket.cue, color: CUE_COLOR },
						{ key: 'agent', value: agentCount, color: AGENT_COLOR },
						{ key: 'user', value: bucket.user, color: theme.colors.accent },
					],
				};
			}),
		[bucketData, autoBarColor, theme.colors.accent]
	);

	const containerTitle = `${lookbackConfig.label}: ${totalAuto} auto, ${totalUser} user${totalCue > 0 ? `, ${totalCue} cue` : ''}${totalAgent > 0 ? `, ${totalAgent} agent` : ''} (right-click to change)`;

	return (
		<ActivityBarGraph
			theme={theme}
			buckets={barBuckets}
			window={lookbackWindow}
			lookbackHours={lookbackHours}
			onLookbackChange={onLookbackChange}
			onBarClick={onBarClick}
			viewportRange={viewportRange}
			alwaysShowViewportLabel={alwaysShowViewportLabel}
			className="flex-1 min-w-0 flex flex-col relative mt-0.5"
			containerTitle={containerTitle}
			renderTooltipContent={(index) => {
				const bucket = bucketData[index];
				return (
					<div className="flex flex-col gap-0.5">
						<div className="flex items-center justify-between gap-3">
							<span style={{ color: autoBarColor }}>Auto</span>
							<span className="font-bold" style={{ color: autoBarColor }}>
								{bucket.auto}
							</span>
						</div>
						<div className="flex items-center justify-between gap-3">
							<span style={{ color: theme.colors.accent }}>User</span>
							<span className="font-bold" style={{ color: theme.colors.accent }}>
								{bucket.user}
							</span>
						</div>
						{/* With Maestro Cue off the row would read "Cue 0" forever. Entries
						    recorded while it was on still show their count. */}
						{(maestroCueEnabled || bucket.cue > 0) && (
							<div className="flex items-center justify-between gap-3">
								<span style={{ color: CUE_COLOR }}>Cue</span>
								<span className="font-bold" style={{ color: CUE_COLOR }}>
									{bucket.cue}
								</span>
							</div>
						)}
						<div className="flex items-center justify-between gap-3">
							<span style={{ color: AGENT_COLOR }}>Agent</span>
							<span className="font-bold" style={{ color: AGENT_COLOR }}>
								{bucket.agent ?? 0}
							</span>
						</div>
					</div>
				);
			}}
		/>
	);
};
