import { useHeadlessActivityStore } from '../../stores/headlessActivityStore';
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Session, Group, Theme } from '../../types';
import { getStatusColor } from '../../utils/theme';
import { hasNoClaudeProviderSession } from '../SessionItem';
import { SessionTooltipContent } from './SessionTooltipContent';
import { AgentModalButton } from '../AgentModal/AgentModalButton';
import { PluginUiItemsSlot } from '../plugins/PluginUiItemsSlot';
import { CornerDot } from '../ui/CornerDot';
import { Spinner } from '../ui/Spinner';
import { hasUnreadVisibleTab } from '../../utils/tabHelpers';
import { useConsultedSessionIds } from '../../stores/crossAgentInFlightStore';
import { buildAgentInitials } from '../../../shared/agentInitials';
import { readableTextOn, transparentize } from '../../../shared/colorContrast';
import { elevatedSurfaceStyle } from '../../utils/elevatedSurface';
import { useAnchoredMenuPosition } from '../../hooks/ui/useAnchoredMenuPosition';
import { isStudioProjectThread } from '../../utils/studioThreads';
import { withFoldedWorktreeChildren } from '../../utils/sidebarRowOrder';
import { STUDIO_STATUS_WORDS, type StudioStatus } from '../../utils/studioStatus';
import { StudioStatusMark, studioStatusColor, StudioStatusWord } from './StudioStatus';
import { getAgentDisplayName } from '../../../shared/agentMetadata';

/**
 * How much of the status color the initials badge is filled with. The active
 * agent gets the heavier fill plus a ring, which is what the 100% vs 25% dot
 * opacity says in dot mode.
 */
const INITIALS_FILL_ACTIVE = 0.34;
const INITIALS_FILL_INACTIVE = 0.16;

interface SkinnySessionTooltipProps {
	anchor: HTMLElement;
	session: Session;
	theme: Theme;
	gitFileCount: number;
	groupName?: string;
	isInBatch: boolean;
	contextWarningYellowThreshold: number;
	contextWarningRedThreshold: number;
	/** Studio: the badge's state, named. The rail itself has no room for the word. */
	status: StudioStatus | null;
	provider?: string;
}

function SkinnySessionTooltip({
	anchor,
	session,
	theme,
	gitFileCount,
	groupName,
	isInBatch,
	status,
	provider,
	contextWarningYellowThreshold,
	contextWarningRedThreshold,
}: SkinnySessionTooltipProps) {
	const tooltipRef = useRef<HTMLDivElement>(null);
	const anchorRef = useRef<HTMLElement | null>(anchor);
	anchorRef.current = anchor;
	const { left, top, maxHeight, ready } = useAnchoredMenuPosition(tooltipRef, anchorRef, {
		placement: 'right',
		align: 'start',
		gap: 14,
		contentKey: session.id,
	});

	return createPortal(
		<div
			ref={tooltipRef}
			className="fixed rounded px-3 py-2 z-[100] pointer-events-none overflow-y-auto transition-opacity"
			style={{
				minWidth: '240px',
				left,
				top,
				maxHeight: Number.isFinite(maxHeight) ? maxHeight : undefined,
				opacity: ready ? 1 : 0,
				...elevatedSurfaceStyle(theme),
			}}
		>
			{status && (
				<div
					className="flex items-center gap-1.5 mb-1.5 text-xs font-medium"
					style={{ color: theme.colors.textMain }}
				>
					<StudioStatusMark status={status} theme={theme} />
					<StudioStatusWord status={status} />
				</div>
			)}
			<SessionTooltipContent
				session={session}
				theme={theme}
				gitFileCount={gitFileCount}
				groupName={groupName}
				isInBatch={isInBatch}
				provider={provider}
				contextWarningYellowThreshold={contextWarningYellowThreshold}
				contextWarningRedThreshold={contextWarningRedThreshold}
			/>
		</div>,
		document.body
	);
}

interface SkinnySidebarProps {
	theme: Theme;
	sortedSessions: Session[];
	projectThreads: boolean;
	activeSessionId: string;
	groups: Group[];
	activeBatchSessionIds: string[];
	contextWarningYellowThreshold: number;
	contextWarningRedThreshold: number;
	getFileCount: (sessionId: string) => number;
	setActiveSessionId: (id: string) => void;
	handleContextMenu: (e: React.MouseEvent, sessionId: string) => void;
	visibleSessions: Session[];
	/** Draw each agent as a two-letter badge instead of a bare status dot. */
	showInitials: boolean;
	/** Studio: the state of a row, as the open Left Bar draws it. */
	statusOf?: (session: Session) => StudioStatus | null;
	/** Every parent's worktree children, including those folded out of `sortedSessions`. */
	worktreeChildrenByParentId?: ReadonlyMap<string, Session[]>;
}

const NO_CHILDREN: ReadonlyMap<string, Session[]> = new Map();

export const SkinnySidebar = memo(function SkinnySidebar({
	theme,
	sortedSessions,
	projectThreads,
	activeSessionId,
	groups,
	activeBatchSessionIds,
	contextWarningYellowThreshold,
	contextWarningRedThreshold,
	getFileCount,
	setActiveSessionId,
	handleContextMenu,
	visibleSessions,
	showInitials,
	statusOf,
	worktreeChildrenByParentId = NO_CHILDREN,
}: SkinnySidebarProps) {
	const [hovered, setHovered] = useState<{ sessionId: string; anchor: HTMLElement } | null>(null);
	const consultedSessionIds = useConsultedSessionIds();
	const headlessCounts = useHeadlessActivityStore((s) => s.counts);
	const firstAgent = projectThreads
		? visibleSessions.findIndex((s) => !s.parentSessionId && !isStudioProjectThread(s))
		: -1;
	// Clear tooltip if the hovered session disappears from the visible rail.
	useEffect(() => {
		if (!hovered) return;
		if (!visibleSessions.some((s) => s.id === hovered.sessionId)) {
			setHovered(null);
		}
	}, [hovered, visibleSessions]);
	// `sortedSessions` leaves out the children of a folded parent, which the unread
	// filter unfolds onto the rail, so the initials are built over them too.
	const allSessions = useMemo(
		() => withFoldedWorktreeChildren(sortedSessions, worktreeChildrenByParentId),
		[sortedSessions, worktreeChildrenByParentId]
	);
	// Labels come from the WHOLE list, not the filtered one, so toggling the
	// unread filter cannot rename an agent the user has already learned.
	const initialsById = useMemo(
		() => (showInitials ? buildAgentInitials(allSessions) : null),
		[showInitials, allSessions]
	);

	return (
		<div className="flex-1 min-h-0 flex flex-col items-center py-4 gap-2 overflow-y-auto overflow-x-visible no-scrollbar">
			{/* Studio only: everywhere else the status strip above the rail has it. */}
			{statusOf && (
				<AgentModalButton
					theme={theme}
					className="flex h-6 w-8 shrink-0 items-center justify-center rounded transition-colors hover:bg-white/10"
					hideWhenIdle
				/>
			)}
			<PluginUiItemsSlot surface="activity-bar" />
			{visibleSessions.map((session, index) => {
				const isInBatch = activeBatchSessionIds.includes(session.id);
				const hasUnreadTabs = hasUnreadVisibleTab(session.aiTabs);
				const isUnboundClaude = hasNoClaudeProviderSession(session);
				// A cross-agent consult never touches `session.state` (hidden tab,
				// synthetic process id), so it is folded in beside Auto Run: real work
				// the collapsed rail would otherwise draw as a green idle dot. It also
				// outranks the unbound-Claude hollow dot, since a consult tab has no
				// provider session of its own until the agent answers.
				const isConsulted = consultedSessionIds.has(session.id);
				// One flag for "working, but not via `session.state`", so the color and
				// the hollow-dot branch below cannot disagree about which wins.
				const isBusyOffState = isInBatch || isConsulted || (headlessCounts[session.id] ?? 0) > 0;
				const effectiveStatusColor = isBusyOffState
					? theme.colors.warning
					: isUnboundClaude
						? undefined
						: getStatusColor(session.state, theme);
				const shouldPulse = session.state === 'busy' || isBusyOffState;
				const isActive = activeSessionId === session.id;
				const status = projectThreads ? (statusOf?.(session) ?? null) : null;
				// Hollow means "no provider session yet": an outline, never a fill.
				const isHollow = isUnboundClaude && !isBusyOffState;
				const statusTitle =
					(headlessCounts[session.id] ?? 0) > 0
						? 'Running headless turn'
						: isConsulted
							? 'Answering a consult'
							: isUnboundClaude
								? 'No active Claude session'
								: undefined;
				const initials = initialsById?.get(session.id);
				const unreadDot = !isActive && hasUnreadTabs && (
					<CornerDot
						color={projectThreads ? theme.colors.textMain : theme.colors.error}
						title="Unread messages"
					/>
				);
				// Studio keeps color for what needs a person; a spinner says the rest.
				const badgeColor = projectThreads
					? ((status && studioStatusColor(status, theme)) ?? theme.colors.textDim)
					: (effectiveStatusColor ?? theme.colors.textDim);
				const badgeFill = transparentize(
					badgeColor,
					theme.colors.bgSidebar,
					isActive ? INITIALS_FILL_ACTIVE : INITIALS_FILL_INACTIVE
				);

				return (
					<div
						key={session.id}
						data-rail-worktree={!!session.parentSessionId || undefined}
						data-rail-thread={(projectThreads && isStudioProjectThread(session)) || undefined}
						data-rail-divider={(index > 0 && index === firstAgent) || undefined}
						role="button"
						tabIndex={0}
						aria-label={`Switch to ${session.name}${status ? `, ${STUDIO_STATUS_WORDS[status]}` : ''}`}
						onMouseEnter={(e) => setHovered({ sessionId: session.id, anchor: e.currentTarget })}
						onMouseLeave={() =>
							setHovered((prev) => (prev?.sessionId === session.id ? null : prev))
						}
						onFocus={(e) => setHovered({ sessionId: session.id, anchor: e.currentTarget })}
						onBlur={() => setHovered((prev) => (prev?.sessionId === session.id ? null : prev))}
						onClick={() => setActiveSessionId(session.id)}
						onContextMenu={(e) => handleContextMenu(e, session.id)}
						onKeyDown={(e) => {
							if (e.key === 'Enter' || e.key === ' ') {
								e.preventDefault();
								setActiveSessionId(session.id);
							}
						}}
						className={`group relative w-8 h-8 rounded-full flex items-center justify-center cursor-pointer transition-all outline-none ${isActive ? '' : 'hover:bg-white/10'}`}
					>
						{initials ? (
							<div
								className="relative w-8 h-8 flex items-center justify-center"
								title={statusTitle}
								data-testid="skinny-initials-badge"
							>
								{/* The fill is its own layer so a busy agent pulses its
								    background while the letters stay readable. */}
								<div
									className={`absolute inset-0 rounded-full transition-[filter] ${isActive ? '' : 'group-hover:brightness-125'} ${shouldPulse && !projectThreads ? 'animate-pulse' : ''}`}
									style={
										isHollow
											? {
													border: `1.5px solid ${theme.colors.textDim}`,
													backgroundColor: 'transparent',
													opacity: isActive ? 1 : 0.6,
												}
											: {
													backgroundColor: badgeFill,
													border: `1.5px solid ${isActive ? badgeColor : 'transparent'}`,
												}
									}
									data-testid="skinny-initials-fill"
									// Styling hooks only (studio.css): Studio quiets idle badges.
									data-status={isHollow || shouldPulse ? undefined : session.state}
									data-active={isActive || undefined}
								/>
								<span
									className="relative text-xs-plus font-semibold leading-none tracking-tight select-none"
									style={{
										color: isHollow
											? theme.colors.textDim
											: readableTextOn(badgeColor, [badgeFill]),
										opacity: isActive ? 1 : 0.8,
									}}
									aria-hidden
								>
									{initials}
								</span>
								{unreadDot}
								{projectThreads && shouldPulse && (
									<Spinner
										size={13}
										ariaLabel="Running"
										color={theme.colors.textMain}
										className="absolute -bottom-0.5 -right-1 rounded-full"
										style={{ backgroundColor: theme.colors.bgSidebar }}
									/>
								)}
							</div>
						) : (
							<div className="relative">
								<div
									className={`w-3 h-3 rounded-full ${shouldPulse ? 'animate-pulse' : ''}`}
									style={{
										opacity: isActive ? 1 : 0.25,
										...(isHollow
											? {
													border: `1.5px solid ${theme.colors.textDim}`,
													backgroundColor: 'transparent',
												}
											: {
													backgroundColor: effectiveStatusColor,
												}),
									}}
									title={statusTitle}
								/>
								{unreadDot}
							</div>
						)}

						{/* Hover / Focus Tooltip for Skinny Mode: mounted on demand and portaled
						    with useAnchoredMenuPosition so it never clips off the top or bottom edge. */}
						{hovered?.sessionId === session.id && (
							<SkinnySessionTooltip
								anchor={hovered.anchor}
								session={session}
								theme={theme}
								gitFileCount={getFileCount(session.id)}
								groupName={groups.find((g) => g.id === session.groupId)?.name}
								isInBatch={isInBatch}
								status={status}
								provider={projectThreads ? getAgentDisplayName(session.toolType) : undefined}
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
