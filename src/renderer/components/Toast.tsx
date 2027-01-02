import React, { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Theme } from '../types';
import {
	useNotificationStore,
	type Toast as ToastType,
	type ToastColor,
} from '../stores/notificationStore';
import { useSessionStore } from '../stores/sessionStore';
import { selectStudioEnabled, useSettingsStore } from '../stores/settingsStore';
import { useLayerSnapshot } from '../contexts/LayerStackContext';
import { hasNotificationLink, openNotificationLink } from '../services/notificationInbox';
import { dispatchToastClickAction, runToastClick } from '../services/toastClickActions';
import { formatDurationParts as formatDuration, formatTimestamp } from '../../shared/formatters';
import { readableTextOn, tintedPillColors } from '../../shared/colorContrast';
import { getToastWidthDimensions, TOAST_VIEWPORT_GUTTER } from '../../shared/toastWidth';
import { useMediaPlaybackStore } from '../stores/mediaPlaybackStore';
import { mediaFloatLaneLift } from '../utils/mediaFloatGeometry';
import { withMonoFallback } from '../../shared/fontStack';
import {
	isLeftToastPosition,
	isTopToastPosition,
	TOAST_BOTTOM_OFFSET,
	TOAST_STACK_GAP,
	TOAST_TAB_STRIP_CLEARANCE,
	TOAST_TOP_OFFSET,
	toastSidePanel,
} from '../../shared/toastPosition';
import { useUIStore } from '../stores/uiStore';
import { useElementWidth } from '../hooks/ui/useElementWidth';
import { toastBottomInset, useToastAvoidZoneStore } from '../hooks/ui/useToastAvoidZone';
import { Z_LAYERS } from '../constants/zLayers';
import { usePhoneLayout } from '../hooks/ui/useViewportBreakpoint';
import { CopyIconButton } from './ui';

interface ToastContainerProps {
	theme: Theme;
	onSessionClick?: (sessionId: string, tabId?: string) => void;
}

/**
 * Flatten a toast into the plain text a user would want on the clipboard:
 * the context line, the title, the body, and any action URL. Exported for tests.
 */
export function buildToastClipboardText(toast: ToastType): string {
	const context = [toast.group, toast.project, toast.tabName].filter(Boolean).join(' · ');
	const lines = [context, toast.title, toast.message, toast.actionUrl];
	return lines
		.filter((line): line is string => Boolean(line && line.trim()))
		.join('\n')
		.trim();
}

/** Fixed orange - no theme defines this slot. Matches CenterFlash. */
const ORANGE_HEX = '#f97316';

/** The accent a toast color resolves to under a theme (icon, badge, progress bar). */
export function toastAccentColor(color: ToastColor, theme: Theme): string {
	switch (color) {
		case 'green':
			return theme.colors.success;
		case 'red':
			return theme.colors.error;
		case 'yellow':
			return theme.colors.warning;
		case 'orange':
			return ORANGE_HEX;
		case 'theme':
		default:
			return theme.colors.accent;
	}
}

/** Same glyph renderer for floating toasts and durable inbox entries. */
export function ToastIcon({
	color,
	className = 'w-5 h-5',
}: {
	color: ToastColor;
	className?: string;
}) {
	switch (color) {
		case 'green':
			return (
				<svg className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor">
					<path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
				</svg>
			);
		case 'red':
			// XCircle - error. Circled so it's not mistaken for the bare close (X) button.
			return (
				<svg className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor">
					<path
						strokeLinecap="round"
						strokeLinejoin="round"
						strokeWidth={2}
						d="M10 14l2-2m0 0l2-2m-2 2l-2-2m2 2l2 2m7-2a9 9 0 11-18 0 9 9 0 0118 0z"
					/>
				</svg>
			);
		case 'yellow':
			// Info-style "i" - yellow is a soft heads-up.
			return (
				<svg className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor">
					<path
						strokeLinecap="round"
						strokeLinejoin="round"
						strokeWidth={2}
						d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
					/>
				</svg>
			);
		case 'orange':
			// AlertTriangle - more emphatic warning than yellow.
			return (
				<svg className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor">
					<path
						strokeLinecap="round"
						strokeLinejoin="round"
						strokeWidth={2}
						d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"
					/>
				</svg>
			);
		case 'theme':
		default:
			// Sparkles - themed default, no semantic.
			return (
				<svg className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor">
					<path
						strokeLinecap="round"
						strokeLinejoin="round"
						strokeWidth={2}
						d="M5 3v4M3 5h4M6 17v4m-2-2h4m5-16l2.286 6.857L21 12l-5.714 2.143L13 21l-2.286-6.857L5 12l5.714-2.143L13 3z"
					/>
				</svg>
			);
	}
}

const ToastItem = memo(function ToastItem({
	toast,
	theme,
	onRemove,
	onSessionClick,
	widthDimensions,
	fromLeft,
}: {
	toast: ToastType;
	theme: Theme;
	onRemove: (toastId: string) => void;
	onSessionClick?: (sessionId: string, tabId?: string) => void;
	/** Pixel bounds from the toast-width setting, or null to fill the stack (phone). */
	widthDimensions: { minWidth: number; maxWidth: number } | null;
	/** Slide in from (and out to) the left edge instead of the right. */
	fromLeft: boolean;
}) {
	const [isExiting, setIsExiting] = useState(false);
	const [isEntering, setIsEntering] = useState(true);

	useEffect(() => {
		// Trigger enter animation
		const enterTimer = setTimeout(() => setIsEntering(false), 50);
		return () => clearTimeout(enterTimer);
	}, []);

	useEffect(() => {
		// Start exit animation before removal
		if (toast.duration && toast.duration > 0) {
			const exitTimer = setTimeout(() => {
				setIsExiting(true);
			}, toast.duration - 300); // Start exit animation 300ms before removal
			return () => clearTimeout(exitTimer);
		}
	}, [toast.duration]);

	const handleClose = (e?: React.MouseEvent) => {
		e?.stopPropagation();
		// Closing or clicking a toast is the user dealing with it; one that timed
		// out on its own stays unread in the notification center.
		useNotificationStore.getState().markNotificationRead(toast.id);
		setIsExiting(true);
		setTimeout(() => onRemove(toast.id), 300);
	};

	// Handle click on toast to navigate to session or trigger custom action.
	// The precedence lives in runToastClick so the notification center's entry
	// for this toast does the same thing.
	const handleToastClick = () => {
		runToastClick(toast, { onSessionClick });
		// An explicit click acknowledges this toast even if its destination is gone.
		handleClose();
	};

	// Check if toast is clickable (has session navigation or custom action)
	const isClickable = toast.onClick || toast.clickAction || (toast.sessionId && onSessionClick);

	const offscreen = fromLeft ? 'translateX(-100%)' : 'translateX(100%)';

	const typeColor = toastAccentColor(toast.color, theme);
	const { accent, bgSidebar } = theme.colors;
	const pill = tintedPillColors(accent, bgSidebar);
	const status = typeColor === accent ? pill : tintedPillColors(typeColor, bgSidebar);

	return (
		<div
			className="relative overflow-hidden transition-all duration-300 ease-out"
			style={{
				opacity: isEntering ? 0 : isExiting ? 0 : 1,
				transform: isEntering || isExiting ? offscreen : 'translateX(0)',
			}}
		>
			<div
				className={`flex items-start gap-3 p-4 rounded-lg shadow-lg backdrop-blur-sm ${isClickable ? 'cursor-pointer hover:ring-1 hover:ring-inset hover:ring-current' : ''}`}
				style={{
					backgroundColor: bgSidebar,
					color: theme.colors.textDim,
					border: `1px solid ${theme.colors.border}`,
					...(widthDimensions
						? {
								minWidth: `${widthDimensions.minWidth}px`,
								maxWidth: `${widthDimensions.maxWidth}px`,
							}
						: { width: '100%' }),
				}}
				onClick={isClickable ? handleToastClick : undefined}
			>
				{/* Icon */}
				<div
					className="flex-shrink-0 p-1 rounded"
					style={{
						color: status.text,
						backgroundColor: status.bg,
					}}
				>
					<ToastIcon color={toast.color} />
				</div>

				{/* Content */}
				<div className="flex-1 min-w-0">
					{/* Line 1: Group + Agent/Project name + Tab name (wraps to line 2 if
					    needed). The arrival time rides the title row below instead, so a
					    toast with no agent context does not spend a line on a lone clock. */}
					{(toast.group || toast.project || toast.tabName) && (
						<div
							className="flex flex-wrap items-center gap-2 text-xs mb-1"
							style={{ color: theme.colors.textDim }}
						>
							{toast.group && (
								<span
									className="px-1.5 py-0.5 rounded truncate"
									title={toast.group}
									style={{
										backgroundColor: pill.bg,
										color: readableTextOn(theme.colors.accentText, [pill.bg]),
									}}
								>
									{toast.group}
								</span>
							)}
							{toast.project && (
								<span
									className="truncate font-medium"
									title={toast.project}
									style={{ color: theme.colors.textMain }}
								>
									{toast.project}
								</span>
							)}
							{toast.tabName && (
								<span
									className="font-mono px-1.5 py-0.5 rounded-full truncate"
									style={{
										backgroundColor: pill.bg,
										color: pill.text,
										border: `1px solid ${pill.border}`,
									}}
									title={
										toast.agentSessionId ? `Claude Session: ${toast.agentSessionId}` : toast.tabName
									}
								>
									{toast.tabName}
								</span>
							)}
						</div>
					)}

					{/* Title, with the arrival time pinned right on the same line. Every
					    toast is stamped, not just the ones that carry agent context. */}
					<div className="flex items-baseline gap-2">
						<div
							className="font-medium text-sm min-w-0 flex-1 break-words"
							style={{ color: theme.colors.textMain }}
						>
							{toast.title}
						</div>
						{toast.timestamp > 0 && (
							<time
								className="flex-shrink-0 text-xs tabular-nums"
								style={{ color: theme.colors.textDim }}
								dateTime={new Date(toast.timestamp).toISOString()}
								title={formatTimestamp(toast.timestamp, 'full')}
							>
								{formatTimestamp(toast.timestamp, 'smart')}
							</time>
						)}
					</div>

					{/* Message. break-words: a full file path has no spaces to wrap at. */}
					<div
						className="text-xs mt-1 leading-relaxed break-words"
						style={{ color: theme.colors.textDim }}
					>
						{toast.message}
					</div>

					{/* Action link */}
					{hasNotificationLink(toast) && (
						<button
							type="button"
							className="flex max-w-full items-center gap-1 text-xs mt-2 hover:underline focus-ring"
							title={toast.actionLabel || toast.actionUrl}
							style={{ color: readableTextOn(accent, [bgSidebar]) }}
							onClick={(e) => {
								e.stopPropagation();
								openNotificationLink(toast);
							}}
						>
							<svg
								className="w-3 h-3 shrink-0"
								fill="none"
								viewBox="0 0 24 24"
								stroke="currentColor"
							>
								<path
									strokeLinecap="round"
									strokeLinejoin="round"
									strokeWidth={2}
									d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14"
								/>
							</svg>
							<span className="truncate">{toast.actionLabel || toast.actionUrl}</span>
						</button>
					)}

					{/* Action buttons ("Copy path", "Reveal"). They act without dismissing,
					    so a toast that carries a result can be used more than once. */}
					{toast.actions && toast.actions.length > 0 && (
						<div className="flex flex-wrap items-center gap-1.5 mt-2">
							{toast.actions.map((button) => (
								<button
									key={button.label}
									type="button"
									className="max-w-full truncate px-2 py-0.5 rounded text-xs border hover:ring-1 hover:ring-inset hover:ring-current focus-ring"
									title={button.label}
									style={{
										color: pill.text,
										borderColor: pill.border,
										backgroundColor: pill.bg,
									}}
									onClick={(e) => {
										e.stopPropagation();
										useNotificationStore.getState().markNotificationRead(toast.id);
										dispatchToastClickAction(button.action, { onSessionClick });
									}}
									data-testid="toast-action"
								>
									{button.label}
								</button>
							))}
						</div>
					)}

					{/* Duration badge */}
					{typeof toast.taskDuration === 'number' && toast.taskDuration > 0 && (
						<div
							className="flex items-center gap-1 text-xs mt-2"
							style={{ color: theme.colors.textDim }}
						>
							<svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
								<path
									strokeLinecap="round"
									strokeLinejoin="round"
									strokeWidth={2}
									d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z"
								/>
							</svg>
							<span>Completed in {formatDuration(toast.taskDuration)}</span>
						</div>
					)}
				</div>

				{/* Right rail: close on top, copy pinned to the bottom */}
				<div className="flex-shrink-0 self-stretch flex flex-col items-center justify-between gap-2">
					{/* Close button - emphasized when toast is dismissible (sticky) */}
					<button
						onClick={handleClose}
						className="p-1 rounded transition-colors"
						style={
							toast.dismissible
								? {
										color: status.text,
										backgroundColor: status.bg,
										boxShadow: `0 0 0 1px ${status.border} inset`,
									}
								: { color: theme.colors.textDim }
						}
						title={toast.dismissible ? 'Dismiss' : undefined}
						aria-label={toast.dismissible ? 'Dismiss notification' : 'Close'}
					>
						<svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
							<path
								strokeLinecap="round"
								strokeLinejoin="round"
								strokeWidth={2}
								d="M6 18L18 6M6 6l12 12"
							/>
						</svg>
					</button>

					{/* Copy the toast text - never navigates, even on a clickable toast */}
					<CopyIconButton
						value={() => buildToastClipboardText(toast)}
						theme={theme}
						title="Copy notification text"
						iconClassName="w-3.5 h-3.5"
						testId="toast-copy-button"
					/>
				</div>
			</div>

			{/* Progress bar - hidden for dismissible (sticky) toasts */}
			{!toast.dismissible && typeof toast.duration === 'number' && toast.duration > 0 && (
				<div
					className="absolute bottom-0 left-0 h-1 rounded-b-lg transition-all ease-linear"
					style={{
						backgroundColor: typeColor,
						width: '100%',
						animation: `shrink ${toast.duration}ms linear forwards`,
					}}
				/>
			)}

			<style>{`
        @keyframes shrink {
          from { width: 100%; }
          to { width: 0%; }
        }
      `}</style>
		</div>
	);
});

/** Breathing room left between a lifted toast stack and the media player. */
const TOAST_MEDIA_PLAYER_GAP = 8;

/** The phone stack is pinned `left-3 right-3`, so its gutter is 0.75rem. */
const TOAST_PHONE_GUTTER = 12;

/**
 * Where the conversation starts: past the Left Bar and under its header, tabs
 * and any failure bar. A review that covers the window has its buttons at the
 * top, so there the lane is its lower left corner instead.
 */
interface ConversationLane {
	left: number;
	top: number | null;
	/** The Left Bar's own strip for notices, when it can be seen: nothing is covered there. */
	dock: Element | null;
}

/**
 * A dialog other than the review pane, which is a dialog that sits beside the thread. One that is
 * parked keeps its overlay in the page, hidden.
 */
const DIALOG_SELECTOR =
	'.modal-overlay:not([aria-hidden="true"]):not(:has(> [data-modal-resize-key="git-diff"]))';

function transcriptScroller(): Element | null {
	let element = document.querySelector('[data-transcript-rows]')?.parentElement ?? null;
	while (element && !/auto|scroll/.test(getComputedStyle(element).overflowY)) {
		element = element.parentElement;
	}
	return element;
}

function conversationLane(): ConversationLane {
	const sidebar = document.querySelector('[data-panel="left"]')?.getBoundingClientRect().right ?? 0;
	const review = document
		.querySelector('[data-modal-resize-key="git-diff"]')
		?.getBoundingClientRect().left;
	if (review !== undefined && review < sidebar) return { left: review, top: null, dock: null };
	const dock = document.querySelector('[data-studio-toast-dock]');
	const usable =
		dock && dock.getBoundingClientRect().width >= 180 && !document.querySelector(DIALOG_SELECTOR);
	return {
		left: sidebar,
		top: transcriptScroller()?.getBoundingClientRect().top ?? 48,
		dock: usable ? dock : null,
	};
}

/** The lane once laid out, kept current while tabs, a failure bar or a dialog come and go. */
function useConversationLane(
	enabled: boolean,
	newestToastId: string | undefined
): ConversationLane | null {
	const [lane, setLane] = useState<ConversationLane | null>(null);
	const activeSessionId = useSessionStore((s) => (enabled ? s.activeSessionId : null));
	const layers = useLayerSnapshot();
	useLayoutEffect(() => {
		if (!enabled) return;
		const measure = () =>
			setLane((current) => {
				const next = conversationLane();
				return current?.left === next.left && current.top === next.top && current.dock === next.dock
					? current
					: next;
			});
		measure();
		const observer = new ResizeObserver(measure);
		const scroller = transcriptScroller();
		if (scroller) observer.observe(scroller);
		return () => observer.disconnect();
	}, [enabled, activeSessionId, newestToastId, layers]);
	return enabled ? lane : null;
}

export const ToastContainer = memo(function ToastContainer({
	theme,
	onSessionClick,
}: ToastContainerProps) {
	const toasts = useNotificationStore((s) => s.toasts);
	const removeToast = useNotificationStore((s) => s.removeToast);
	const toastWidth = useSettingsStore((s) => s.toastWidth);
	const toastPosition = useSettingsStore((s) => s.toastPosition);
	const isTop = isTopToastPosition(toastPosition);
	const isLeft = isLeftToastPosition(toastPosition);
	// Subscribed so 'dynamic' toasts re-render (and re-resize) live as the user
	// drags the side bar on the toast's side; ignored by the fixed presets.
	const leftSidebarWidth = useSettingsStore((s) => s.leftSidebarWidth);
	const rightPanelWidth = useSettingsStore((s) => s.rightPanelWidth);
	const studio = useSettingsStore(selectStudioEnabled);
	// Phone: every width preset is wider than the screen (small starts at 320px
	// plus the gutter, on a 390px viewport), so the stack spans the width
	// instead and each toast fills it. A phone stack stays pinned to the bottom
	// regardless of the corner setting: the top band belongs to the iOS status
	// bar, and a stack spanning the screen has no left or right to pick.
	const phone = usePhoneLayout();
	// On ALL phone layouts, anchor toasts cleanly at the top edge below `--maestro-top-inset`
	// so they never float mid-screen above the composer/keyboard and never cover the tab switcher.
	const studioMobileTopToast = phone;
	// Studio's right edge holds the review's buttons and the Files panel, and the
	// end of a conversation is what is being read, so its toasts stand at the top
	// left of the transcript, over the oldest text on screen. A corner the user
	// picked is kept.
	const studioLane = useConversationLane(
		studio && !phone && toastPosition === 'bottom-right' && toasts.length > 0,
		toasts[toasts.length - 1]?.id
	);
	const studioLeft = studioLane ? studioLane.left : null;
	const stackAtTop =
		studioMobileTopToast || (studioLane ? studioLane.top !== null : isTop && !phone);
	const stackAtLeft = studioLeft !== null || (isLeft && !phone);
	const widthDimensions = phone
		? null
		: studioLeft !== null
			? { minWidth: 280, maxWidth: 360 }
			: getToastWidthDimensions(
					toastWidth,
					toastSidePanel(toastPosition, { leftSidebarWidth, rightPanelWidth }).width
				);

	// In a bottom corner, lift the stack above the composer when it would cover
	// it (side bar closed or narrower than the toast). Width falls back to the
	// preset max until the stack is measured, which errs toward lifting rather
	// than covering. A top corner never meets the composer.
	const avoidZones = useToastAvoidZoneStore((s) => s.zones);
	const stackRef = useRef<HTMLDivElement>(null);
	const stackWidth =
		useElementWidth(stackRef, toasts.length > 0) ||
		(widthDimensions ? widthDimensions.maxWidth : window.innerWidth - 2 * TOAST_PHONE_GUTTER);
	const stackGutter = phone ? TOAST_PHONE_GUTTER : TOAST_VIEWPORT_GUTTER;
	const stackLeft = stackAtLeft
		? (studioLeft ?? 0) + stackGutter
		: window.innerWidth - stackGutter - stackWidth;
	const bottomInset = stackAtTop
		? 0
		: toastBottomInset(
				avoidZones,
				{ left: stackLeft, right: stackLeft + stackWidth },
				window.innerHeight
			);

	// The floating media player opens in the bottom-right corner and sits far
	// below toasts in z-order (toasts have to stay readable over modals), so an
	// arriving notification used to paint straight over the widget - it looked
	// like the player had closed itself. The stack steps over it instead: toasts
	// are transient, and the widget is where the user deliberately put it.
	//
	// The lane is measured at the preset's FULL width rather than at the width
	// this toast happens to render at, so the worst case is lifting when a short
	// toast would have cleared the widget anyway - which costs nothing, while
	// the other way round is the bug being fixed. The player's footprint is in
	// right-edge coordinates, so a left-corner lane is translated into them.
	const floatFootprint = useMediaPlaybackStore((s) => s.floatFootprint);
	const laneWidth = widthDimensions ? widthDimensions.maxWidth : Number.POSITIVE_INFINITY;
	const playerLift = stackAtTop
		? 0
		: mediaFloatLaneLift(floatFootprint, {
				fromRight: stackAtLeft
					? Math.max(0, window.innerWidth - stackGutter - laneWidth)
					: stackGutter,
				// A phone stack spans the screen, so it always shares the widget's column.
				width: laneWidth,
				gap: TOAST_MEDIA_PLAYER_GAP,
			});

	// Toasts portal to document.body, which puts them OUTSIDE the app shell -
	// the element that carries the interface font. Without restating it here
	// they inherit the body's default face, so a user who switched the UI font
	// kept getting toasts in the old one. Same monospace safety net the shell
	// applies, so a bare picker name can't fall through to serif.
	const fontFamily = useSettingsStore((s) => withMonoFallback(s.fontFamily));

	// Keep the stack off the Right Bar's Files / History / Auto Run tab strip
	// (#1628). Only a right-side stack over an open Right Bar can reach the
	// strip, so only that stack clears it: a top stack starts below the strip,
	// and a bottom stack is capped below it with the overflow scrolling inside
	// the stack. Every other stack only has to clear the title bar. Interactive
	// toasts over the strip swallowed the clicks meant for its tabs.
	const rightPanelOpen = useUIStore((s) => s.rightPanelOpen);
	const topOffset = studioLane?.top
		? studioLane.top + TOAST_STACK_GAP
		: studioMobileTopToast
			? 56
			: !stackAtLeft && rightPanelOpen
				? TOAST_TAB_STRIP_CLEARANCE
				: TOAST_TOP_OFFSET;
	const bottomOffset = TOAST_BOTTOM_OFFSET + Math.max(bottomInset, playerLift);
	// The scroller is padded (one stack gap above and below, the gutter at the
	// sides) and pulled back out by the same negative margin, so the toasts sit
	// exactly where they did while their shadows and the slide-in clip at the
	// window edge rather than at the toast. The cap is a border-box height that
	// includes that padding, so the toasts themselves never rise into the
	// clearance band (bottom stack) or run past the bottom offset (top stack).
	const roomHeight = studioMobileTopToast
		? '42dvh'
		: stackAtTop
			? `calc(100vh - ${topOffset - TOAST_STACK_GAP}px)`
			: `calc(100vh - ${bottomOffset + topOffset - 2 * TOAST_STACK_GAP}px)`;
	// A burst of toasts scrolls inside a short stack instead of filling the panel.
	const maxHeight = studio && !phone ? `min(${roomHeight}, 20rem)` : roomHeight;

	// A bottom stack puts the newest toast last, so once it overflows, scroll
	// to the end to keep that toast in view. A top stack renders reversed, so
	// its newest toast is already at the scroll origin.
	const scrollRef = useRef<HTMLDivElement>(null);
	const newestToastId = toasts[toasts.length - 1]?.id;
	useLayoutEffect(() => {
		const scroller = scrollRef.current;
		if (scroller && !stackAtTop) scroller.scrollTop = scroller.scrollHeight;
	}, [newestToastId, stackAtTop]);

	if (toasts.length === 0) return null;

	if (studioLane?.dock) {
		return createPortal(
			<div
				className="scrollbar-thin"
				data-testid="toast-stack"
				data-position={toastPosition}
				data-docked
				style={{ fontFamily }}
			>
				{[...toasts].reverse().map((toast) => (
					<ToastItem
						key={toast.id}
						toast={toast}
						theme={theme}
						onRemove={removeToast}
						onSessionClick={onSessionClick}
						widthDimensions={null}
						fromLeft
					/>
				))}
			</div>,
			studioLane.dock
		);
	}

	// The stack grows away from its corner with the newest toast nearest the
	// corner: toasts are appended, so a bottom stack renders in order and a top
	// stack renders reversed.
	return createPortal(
		<div
			ref={scrollRef}
			className="fixed scrollbar-thin"
			style={{
				...(stackAtTop
					? {
							top: studioMobileTopToast
								? `calc(var(--maestro-top-inset, 0px) + ${topOffset}px)`
								: topOffset,
						}
					: {
							// Whichever obstacle reaches higher wins: the composer or the
							// floating media player. Both are measured from the window bottom.
							bottom: bottomOffset,
							transition: 'bottom 200ms ease-out',
						}),
				maxHeight,
				overflowX: 'hidden',
				overflowY: 'auto',
				paddingTop: TOAST_STACK_GAP,
				paddingLeft: stackGutter,
				paddingRight: stackGutter,
				marginTop: -TOAST_STACK_GAP,
				marginBottom: -TOAST_STACK_GAP,
				marginLeft: -stackGutter,
				marginRight: -stackGutter,
				...(phone
					? { left: TOAST_PHONE_GUTTER, right: TOAST_PHONE_GUTTER }
					: stackAtLeft
						? { left: (studioLeft ?? 0) + TOAST_VIEWPORT_GUTTER }
						: { right: TOAST_VIEWPORT_GUTTER }),
				pointerEvents: 'none',
				// Over a conversation, an open menu draws above a toast. Over a dialog the
				// toast stays on top, since it may be about what the dialog just did.
				zIndex: studioLane?.top && !document.querySelector(DIALOG_SELECTOR) ? 45 : Z_LAYERS.TOAST,
				fontFamily,
				paddingBottom: phone
					? `calc(env(safe-area-inset-bottom, 0px) + ${TOAST_STACK_GAP}px)`
					: TOAST_STACK_GAP,
			}}
			data-testid="toast-stack"
			data-position={toastPosition}
		>
			<div
				ref={stackRef}
				className={`flex ${stackAtTop ? 'flex-col-reverse' : 'flex-col'}`}
				style={{ pointerEvents: 'auto', gap: TOAST_STACK_GAP }}
			>
				{toasts.map((toast) => (
					<ToastItem
						key={toast.id}
						toast={toast}
						theme={theme}
						onRemove={removeToast}
						onSessionClick={onSessionClick}
						widthDimensions={widthDimensions}
						fromLeft={stackAtLeft}
					/>
				))}
			</div>
		</div>,
		document.body
	);
});
