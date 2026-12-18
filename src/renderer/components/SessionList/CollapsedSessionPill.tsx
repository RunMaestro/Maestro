import { useHeadlessActivityStore } from '../../stores/headlessActivityStore';
import { memo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Session, Theme } from '../../types';
import { getStatusColor } from '../../utils/theme';
import { hasNoClaudeProviderSession } from '../SessionItem';
import { SessionTooltipContent } from './SessionTooltipContent';
import { CornerDot } from '../ui/CornerDot';
import { hasUnreadVisibleTab } from '../../utils/tabHelpers';
import { useConsultedSessionIds } from '../../stores/crossAgentInFlightStore';
import { elevatedSurfaceStyle } from '../../utils/elevatedSurface';
import { useAnchoredMenuPosition } from '../../hooks/ui/useAnchoredMenuPosition';

function CollapsedPillTooltip({
	anchor,
	leftSidebarWidth,
	session,
	theme,
	gitFileCount,
	isInBatch,
	contextWarningYellowThreshold,
	contextWarningRedThreshold,
}: {
	anchor: HTMLElement;
	leftSidebarWidth: number;
	session: Session;
	theme: Theme;
	gitFileCount: number;
	isInBatch: boolean;
	contextWarningYellowThreshold: number;
	contextWarningRedThreshold: number;
}) {
	const tooltipRef = useRef<HTMLDivElement>(null);
	const anchorRef = useRef<HTMLElement | null>(anchor);
	anchorRef.current = anchor;
	const { left, top, maxHeight, ready } = useAnchoredMenuPosition(tooltipRef, anchorRef, {
		placement: 'right',
		align: 'start',
		gap: 10,
		contentKey: session.id,
	});
	// Keep the tooltip clear of the sidebar edge while still respecting viewport clamping.
	const clampedLeft = Math.min(
		Math.max(left, leftSidebarWidth + 8),
		Math.max(8, (typeof window !== 'undefined' ? window.innerWidth : 1200) - 248)
	);

	return createPortal(
		<div
			ref={tooltipRef}
			className="fixed rounded px-3 py-2 z-[100] pointer-events-none overflow-y-auto transition-opacity"
			style={{
				minWidth: '240px',
				left: clampedLeft,
				top,
				maxHeight: Number.isFinite(maxHeight) ? maxHeight : undefined,
				opacity: ready ? 1 : 0,
				...elevatedSurfaceStyle(theme),
			}}
		>
			<SessionTooltipContent
				session={session}
				theme={theme}
				gitFileCount={gitFileCount}
				isInBatch={isInBatch}
				contextWarningYellowThreshold={contextWarningYellowThreshold}
				contextWarningRedThreshold={contextWarningRedThreshold}
			/>
		</div>,
		document.body
	);
}

interface CollapsedSessionPillProps {
	session: Session;
	keyPrefix: string;
	theme: Theme;
	activeBatchSessionIds: string[];
	leftSidebarWidth: number;
	contextWarningYellowThreshold: number;
	contextWarningRedThreshold: number;
	getFileCount: (sessionId: string) => number;
	getWorktreeChildren: (parentId: string) => Session[];
	setActiveSessionId: (id: string) => void;
}

/** Bounds + default for the configurable "pills per row" Left Bar setting. */
export const COLLAPSED_PILLS_PER_ROW_MIN = 5;
export const COLLAPSED_PILLS_PER_ROW_MAX = 50;
export const COLLAPSED_PILLS_PER_ROW_DEFAULT = 20;

type CollapsedSessionPillRowsProps = Omit<CollapsedSessionPillProps, 'session'> & {
	sessions: Session[];
	onContainerClick: () => void;
	/** Max pills per row before wrapping. Defaults to {@link COLLAPSED_PILLS_PER_ROW_DEFAULT}. */
	maxPerRow?: number;
};

export function CollapsedSessionPillRows({
	sessions,
	keyPrefix,
	onContainerClick,
	maxPerRow = COLLAPSED_PILLS_PER_ROW_DEFAULT,
	...pillProps
}: CollapsedSessionPillRowsProps) {
	const perRow = Math.max(1, Math.floor(maxPerRow) || COLLAPSED_PILLS_PER_ROW_DEFAULT);
	const rows: Session[][] = [];
	for (let i = 0; i < sessions.length; i += perRow) {
		rows.push(sessions.slice(i, i + perRow));
	}
	return (
		<div
			className="ml-8 mr-3 mt-1 mb-2 flex flex-col gap-1 cursor-pointer"
			onClick={onContainerClick}
		>
			{rows.map((row, rowIdx) => {
				const padding = rows.length > 1 ? perRow - row.length : 0;
				return (
					<div key={`${keyPrefix}-row-${rowIdx}`} className="flex gap-1 h-1.5">
						{row.map((s) => (
							<CollapsedSessionPill
								key={`${keyPrefix}-${s.id}`}
								session={s}
								keyPrefix={keyPrefix}
								{...pillProps}
							/>
						))}
						{padding > 0 &&
							Array.from({ length: padding }).map((_, i) => (
								<div key={`${keyPrefix}-row-${rowIdx}-spacer-${i}`} className="flex-1" />
							))}
					</div>
				);
			})}
		</div>
	);
}

export const CollapsedSessionPill = memo(function CollapsedSessionPill({
	session,
	keyPrefix,
	theme,
	activeBatchSessionIds,
	leftSidebarWidth,
	contextWarningYellowThreshold,
	contextWarningRedThreshold,
	getFileCount,
	getWorktreeChildren,
	setActiveSessionId,
}: CollapsedSessionPillProps) {
	const [hovered, setHovered] = useState<{ sessionId: string; anchor: HTMLElement } | null>(null);
	const consultedSessionIds = useConsultedSessionIds();
	const headlessCounts = useHeadlessActivityStore((s) => s.counts);

	const worktreeChildren = getWorktreeChildren(session.id);
	const allSessions = [session, ...worktreeChildren];
	const hasWorktrees = worktreeChildren.length > 0;

	return (
		<div
			key={`${keyPrefix}-${session.id}`}
			className="relative flex-1 flex rounded-full overflow-hidden opacity-50 hover:opacity-100 transition-opacity"
			style={{ gap: hasWorktrees ? '1px' : 0 }}
		>
			{allSessions.map((s, idx) => {
				const hasUnreadTabs = hasUnreadVisibleTab(s.aiTabs);
				const isFirst = idx === 0;
				const isLast = idx === allSessions.length - 1;
				const isInBatch = activeBatchSessionIds.includes(s.id);
				// A cross-agent consult is invisible to `session.state` by design, so
				// the pill folds it in beside Auto Run: same warning fill, same pulse,
				// and it outranks the unbound-Claude hollow pill (a consult tab has no
				// provider session of its own until the agent answers).
				const isBusyOffState =
					isInBatch || consultedSessionIds.has(s.id) || (headlessCounts[s.id] ?? 0) > 0;

				return (
					<div
						key={`${keyPrefix}-part-${s.id}`}
						role="button"
						tabIndex={0}
						aria-label={`Switch to ${s.name}`}
						className={`group/segment relative flex-1 h-full ${isBusyOffState ? 'animate-pulse' : ''}`}
						style={{
							...(hasNoClaudeProviderSession(s) && !isBusyOffState
								? { border: `1px solid ${theme.colors.textDim}`, backgroundColor: 'transparent' }
								: {
										backgroundColor: isBusyOffState
											? theme.colors.warning
											: getStatusColor(s.state, theme),
									}),
							borderRadius: hasWorktrees
								? `${isFirst ? '9999px' : '0'} ${isLast ? '9999px' : '0'} ${isLast ? '9999px' : '0'} ${isFirst ? '9999px' : '0'}`
								: '9999px',
						}}
						onMouseEnter={(e) => setHovered({ sessionId: s.id, anchor: e.currentTarget })}
						onMouseLeave={() => setHovered((prev) => (prev?.sessionId === s.id ? null : prev))}
						onFocus={(e) => setHovered({ sessionId: s.id, anchor: e.currentTarget })}
						onBlur={() => setHovered((prev) => (prev?.sessionId === s.id ? null : prev))}
						onClick={(e) => {
							e.stopPropagation();
							setActiveSessionId(s.id);
						}}
						onKeyDown={(e) => {
							if (e.key === 'Enter' || e.key === ' ') {
								e.preventDefault();
								e.stopPropagation();
								setActiveSessionId(s.id);
							}
						}}
					>
						{hasUnreadTabs && isLast && <CornerDot color={theme.colors.error} placement="right" />}
						{/* Mounted only while the pointer or focus is on this pill, and portaled
						    through useAnchoredMenuPosition so tooltips never clip off the viewport. */}
						{hovered?.sessionId === s.id && (
							<CollapsedPillTooltip
								anchor={hovered.anchor}
								leftSidebarWidth={leftSidebarWidth}
								session={s}
								theme={theme}
								gitFileCount={getFileCount(s.id)}
								isInBatch={isInBatch}
								contextWarningYellowThreshold={contextWarningYellowThreshold}
								contextWarningRedThreshold={contextWarningRedThreshold}
							/>
						)}
					</div>
				);
			})}
		</div>
	);
});
