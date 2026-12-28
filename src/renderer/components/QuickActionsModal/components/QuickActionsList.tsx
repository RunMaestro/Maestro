import React, { useCallback, useEffect, useState } from 'react';
import type { Theme } from '../../../types';
import { getStatusColor } from '../../../utils/theme';
import { usePhoneLayout } from '../../../hooks/ui/useViewportBreakpoint';
import { getAgentBucket, type QuickAction } from '../types';
import { QuickActionRow } from './QuickActionRow';
import { SectionHeader } from '../../ui/SectionHeader';

/** Initial rows mounted on palette open; grows seamlessly as the user scrolls or arrows down. */
const INITIAL_VISIBLE_ROWS = 30;
const VISIBLE_ROW_CHUNK = 30;
const LOAD_MORE_SCROLL_THRESHOLD_PX = 240;

interface QuickActionsListProps {
	filtered: QuickAction[];
	selectedIndex: number;
	firstVisibleIndex: number;
	showBucketHeaders: boolean;
	/** Whether the row answers to a number hotkey, so its digit is only shown when it works. */
	isNumberable: (index: number) => boolean;
	now: number;
	theme: Theme;
	scrollContainerRef: React.Ref<HTMLDivElement>;
	selectedItemRef: React.Ref<HTMLButtonElement>;
	onScroll: () => void;
	onActionClick: (action: QuickAction) => void;
}

export function QuickActionsList({
	filtered,
	selectedIndex,
	firstVisibleIndex,
	showBucketHeaders,
	isNumberable,
	now,
	theme,
	scrollContainerRef,
	selectedItemRef,
	onScroll,
	onActionClick,
}: QuickActionsListProps) {
	// The number badges are the Cmd+1..9 hotkeys; a phone has no keyboard to
	// press them on, so the column reads as ten unexplained digits.
	const phone = usePhoneLayout();
	// Window the list to the first screenful + buffer on open and grow on demand
	// via scroll or keyboard navigation so Ctrl+K paints and dismisses cleanly
	// even with 150+ actions / 40+ agents.
	const [renderedCap, setRenderedCap] = useState(INITIAL_VISIBLE_ROWS);

	// Reset cap when filter list shrinks dramatically (e.g. new search query).
	useEffect(() => {
		setRenderedCap((prev) =>
			prev > INITIAL_VISIBLE_ROWS && filtered.length <= INITIAL_VISIBLE_ROWS
				? INITIAL_VISIBLE_ROWS
				: prev
		);
	}, [filtered.length]);

	// Expand automatically if keyboard navigation (End, PageDown, ArrowDown, wrap-around)
	// approaches or jumps past the currently mounted tail.
	useEffect(() => {
		if (selectedIndex >= renderedCap - 8 && renderedCap < filtered.length) {
			setRenderedCap(
				Math.min(
					filtered.length,
					Math.max(selectedIndex + VISIBLE_ROW_CHUNK, renderedCap + VISIBLE_ROW_CHUNK)
				)
			);
		}
	}, [selectedIndex, renderedCap, filtered.length]);

	const handleScroll = useCallback(
		(e: React.UIEvent<HTMLDivElement>) => {
			onScroll();
			const el = e.currentTarget;
			if (
				renderedCap < filtered.length &&
				el.scrollHeight - el.scrollTop - el.clientHeight < LOAD_MORE_SCROLL_THRESHOLD_PX
			) {
				setRenderedCap((prev) => Math.min(filtered.length, prev + VISIBLE_ROW_CHUNK));
			}
		},
		[onScroll, renderedCap, filtered.length]
	);

	const visibleCount = Math.min(filtered.length, Math.max(renderedCap, selectedIndex + 8));
	const visibleItems = visibleCount < filtered.length ? filtered.slice(0, visibleCount) : filtered;

	return (
		<div
			className="overflow-y-auto py-2 scrollbar-thin"
			style={{ contain: 'layout style' }}
			ref={scrollContainerRef}
			onScroll={handleScroll}
		>
			{visibleItems.map((action, index) => {
				const maxFirstIndex = Math.max(0, filtered.length - 10);
				const effectiveFirstIndex = Math.min(firstVisibleIndex, maxFirstIndex);
				const distanceFromFirstVisible = index - effectiveFirstIndex;
				const showNumber =
					!phone &&
					distanceFromFirstVisible >= 0 &&
					distanceFromFirstVisible < 10 &&
					isNumberable(index);
				const numberBadge = distanceFromFirstVisible === 9 ? 0 : distanceFromFirstVisible + 1;

				// One header at each bucket boundary. Derived from the shared bucket
				// helper so the labels cannot drift from the sort order.
				const bucket = getAgentBucket(action);
				const prevBucket = index > 0 ? getAgentBucket(filtered[index - 1]) : null;
				const startsBucket = showBucketHeaders && bucket !== prevBucket;

				const startsSection = action.section && action.section !== filtered[index - 1]?.section;

				return (
					<React.Fragment key={action.id}>
						{startsSection && <div data-studio-palette-section>{action.section}</div>}
						{startsBucket && bucket === 'live' && (
							<SectionHeader label="LIVE" color={getStatusColor('busy', theme)} />
						)}
						{startsBucket && bucket === 'idle' && (
							<SectionHeader label="IDLE" color={theme.colors.textDim} />
						)}
						{startsBucket && bucket === 'hidden' && (
							<SectionHeader label="HIDDEN" color={theme.colors.textDim} />
						)}
						<QuickActionRow
							action={action}
							isSelected={index === selectedIndex}
							showNumber={showNumber}
							numberBadge={numberBadge}
							now={now}
							theme={theme}
							selectedItemRef={selectedItemRef}
							onClick={onActionClick}
						/>
					</React.Fragment>
				);
			})}
			{filtered.length === 0 && (
				<div className="px-4 py-4 text-center opacity-50 text-sm">No actions found</div>
			)}
		</div>
	);
}
