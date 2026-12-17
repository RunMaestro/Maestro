/**
 * CrewChoreographyStage - Shared 4-way choreography stage shell for Crew HQ.
 *
 * Wraps the switchable visual stages (`Atelier`, `Switchboard`, `Score`, `Diorama`)
 * with one synchronized instrument frame:
 * - Header toolbar: Act/phase status pill, sanitized mission title, 4-way layout
 *   `<SegmentedControl<CrewChoreographyLayout>>`, Play/Pause/Prev/Next replay
 *   controls (defaulting to Live Head), and Collapse/Expand toggle (persisted in `crewStore`).
 * - `<ChartErrorBoundary>` around the declarative React JSX `<svg>` canvas.
 * - Explicit opaque hover tooltip styled via `elevatedSurfaceStyle(theme)` clamped
 *   cleanly inside the stage container.
 * - Compact 1-line standby banner with 1-click **Preview Sample Run** button when
 *   `model.mode === 'empty'` (zero giant empty canvas), plus clean `solo` and `flashmob`
 *   rendering and overflow cardinality guardrails (`+N Bench`).
 * - Footer strip with live Huddle Caption (speaker badge + wire tag + sanitized
 *   quote/summary) and color-coded Beat Scrubber dots.
 *
 * Hard invariants:
 * - Declarative React JSX `<svg>` only (zero raw HTML injection or string-built SVG).
 * - Zero hardcoded hex colors (strictly `theme.colors.*`, `getCrewPersonaTokens`,
 *   `getCrewSemanticColor`, `elevatedSurfaceStyle`, and `src/shared/colorContrast.ts`).
 * - Zero idle GPU burn: pauses all CSS/SVG motion when `paused === true` OR
 *   `prefers-reduced-motion: reduce`; zero `requestAnimationFrame` loops at rest.
 * - Zero em/en dashes (ASCII `-` only); tabs for indentation.
 */

import {
	forwardRef,
	useCallback,
	useEffect,
	useImperativeHandle,
	useMemo,
	useRef,
	useState,
	type ComponentType,
} from 'react';
import {
	AlertTriangle,
	ChevronDown,
	ChevronUp,
	Pause,
	Play,
	Radio,
	SkipBack,
	SkipForward,
	Sparkles,
} from 'lucide-react';
import type { Theme } from '../../types';
import { useCrewStore, type CrewChoreographyLayout } from '../../stores/crewStore';
import { AA_CONTRAST, readableTextOn, transparentize } from '../../../shared/colorContrast';
import { elevatedSurfaceStyle } from '../../utils/elevatedSurface';
import { SegmentedControl, type SegmentedOption } from '../ui/SegmentedControl';
import { ChartErrorBoundary } from '../widgets';
import {
	CrewPausedIcon,
	CrewPersonaBadge,
	getCrewPersonaTokens,
	getCrewSemanticColor,
	sanitizeBoardDisplayText,
} from './crewTheme';
import {
	CREW_CHOREOGRAPHY_ACT_LABELS,
	sliceChoreographyAtBeat,
	type CrewChoreographyBeat,
	type CrewChoreographyModel,
	type CrewChoreographyPhase,
} from './crewChoreography';
import { CrewStageAtelier } from './CrewStageAtelier';
import { CrewStagePneumatic } from './CrewStagePneumatic';
import { CrewStageScore } from './CrewStageScore';
import { CrewStageDiorama } from './CrewStageDiorama';
import { usePrefersReducedMotion } from './crewStageHelpers';
import { useSwipeNavigation } from '../../hooks/ui/useSwipeNavigation';
import './crew.css';

export interface CrewStageTooltipContent {
	title: string;
	subtitle?: string;
	detail?: string;
	accentColor?: string;
}

export interface CrewStageCanvasProps {
	theme: Theme;
	colorBlindMode: boolean;
	/** Active model (sliced when replaying, or live head). */
	model: CrewChoreographyModel;
	/** Complete unsliced model (used by timeline views to dim future beats during replay). */
	fullModel: CrewChoreographyModel;
	/** True only when `!paused && !reducedMotion`. */
	animate: boolean;
	paused: boolean;
	reducedMotion: boolean;
	selectedParticipantId: string | null;
	hoveredParticipantId: string | null;
	hoveredBeatId: string | null;
	activeBeatId: string | null;
	onSelectParticipant: (participantId: string | null) => void;
	onHoverParticipant: (participantId: string | null) => void;
	onHoverBeat: (beatId: string | null) => void;
	onSelectBeat: (beatId: string) => void;
	onShowTooltip: (
		content: CrewStageTooltipContent | null,
		anchor?: { clientX: number; clientY: number }
	) => void;
}

export interface CrewChoreographyStageProps {
	theme: Theme;
	colorBlindMode: boolean;
	paused: boolean;
	/** Full choreography model from `buildCrewChoreographyModel`. */
	model: CrewChoreographyModel;
	selectedParticipantId: string | null;
	hoveredParticipantId: string | null;
	hoveredBeatId: string | null;
	activeBeatId: string | null;
	/** Optional controlled 1-based replay beat index (`null` = Live Head). */
	activeBeatIndex?: number | null;
	onActiveBeatIndexChange?: (beatIndex: number | null) => void;
	onSelectParticipant: (participantId: string | null) => void;
	onHoverParticipant: (participantId: string | null) => void;
	onHoverBeat: (beatId: string | null) => void;
	onSelectBeat: (beatId: string) => void;
	/** Optional callback invoked when user clicks Preview Sample Run in empty mode. */
	onPreviewSampleRun?: () => void;
	/** Optional controlled layout override (defaults to persisted `crewStore.txVisualLayout`). */
	layout?: CrewChoreographyLayout;
	onLayoutChange?: (layout: CrewChoreographyLayout) => void;
	/** Optional controlled collapsed override (defaults to persisted `crewStore.txVisualCollapsed`). */
	collapsed?: boolean;
	onCollapsedChange?: (collapsed: boolean) => void;
	/** Optional stage renderer registry override (useful for testing error boundaries / stages). */
	stageRenderers?: Partial<Record<CrewChoreographyLayout, ComponentType<CrewStageCanvasProps>>>;
}

interface PositionedTooltip extends CrewStageTooltipContent {
	x: number;
	y: number;
}

const LAYOUT_OPTIONS: ReadonlyArray<SegmentedOption<CrewChoreographyLayout>> = [
	{
		value: 'atelier',
		label: 'Atelier',
		title: 'Atelier - Drafting Table',
	},
	{
		value: 'pneumatic',
		label: 'Switchboard',
		title: 'Switchboard - Pneumatic Tubes & Split-Flap',
	},
	{
		value: 'score',
		label: 'Score',
		title: 'Score - Living Score & Ribbon Loom',
	},
	{
		value: 'diorama',
		label: 'Diorama',
		title: 'Diorama - Studio Diorama',
	},
];

const MAX_SCRUBBER_DOTS = 28;
const TOOLTIP_ESTIMATED_WIDTH = 248;
const TOOLTIP_ESTIMATED_HEIGHT = 76;

/** Stage renderer registry populated by dedicated layout modules (TX-03-02, TX-03-03, TX-04-01). */
const REGISTERED_STAGE_RENDERERS: Record<
	CrewChoreographyLayout,
	ComponentType<CrewStageCanvasProps>
> = {
	atelier: CrewStageAtelier,
	pneumatic: CrewStagePneumatic,
	score: CrewStageScore,
	diorama: CrewStageDiorama,
};

interface CrewStageTooltipHandle {
	setTooltip: (next: PositionedTooltip | null) => void;
}

/**
 * Isolated opaque tooltip overlay driven imperatively via ref so 60-120 Hz
 * SVG `onMouseMove` events never re-render `CrewChoreographyStage` or its SVG stage.
 */
const CrewStageTooltipOverlay = forwardRef<CrewStageTooltipHandle, { theme: Theme }>(
	function CrewStageTooltipOverlay({ theme }, ref) {
		const [tooltip, setTooltip] = useState<PositionedTooltip | null>(null);
		useImperativeHandle(ref, () => ({ setTooltip }), []);
		if (!tooltip) return null;
		return (
			<div
				role="tooltip"
				className="pointer-events-none absolute z-20 rounded-md px-2.5 py-1.5 text-2xs max-w-64 space-y-0.5"
				style={{
					...elevatedSurfaceStyle(theme),
					left: tooltip.x,
					top: tooltip.y,
					borderLeftWidth: tooltip.accentColor ? 3 : 1,
					borderLeftColor: tooltip.accentColor ?? undefined,
				}}
				data-testid="crew-stage-tooltip"
			>
				<div className="font-semibold truncate" style={{ color: theme.colors.textMain }}>
					{sanitizeBoardDisplayText(tooltip.title)}
				</div>
				{tooltip.subtitle && (
					<div className="truncate" style={{ color: theme.colors.textDim }}>
						{sanitizeBoardDisplayText(tooltip.subtitle)}
					</div>
				)}
				{tooltip.detail && (
					<div className="font-mono break-words" style={{ color: theme.colors.textMain }}>
						{sanitizeBoardDisplayText(tooltip.detail)}
					</div>
				)}
			</div>
		);
	}
);

function getPhasePillMeta(
	phase: CrewChoreographyPhase,
	act: CrewChoreographyModel['currentAct']
): { label: string; tone: 'accent' | 'warning' | 'error' | 'success' | 'dim' } {
	switch (phase) {
		case 'intake':
			return { label: 'Intake', tone: 'accent' };
		case 'discuss':
			return { label: 'Huddle', tone: 'accent' };
		case 'slice':
			return { label: 'Slicing', tone: 'accent' };
		case 'handoff':
			return { label: 'Handoff', tone: 'accent' };
		case 'pushback':
			return { label: 'Craft & Pushback', tone: 'error' };
		case 'execute':
		case 'review':
			return { label: 'Craft & Pushback', tone: 'warning' };
		case 'verified':
			return { label: 'Verified Ship', tone: 'success' };
		default:
			return {
				label: CREW_CHOREOGRAPHY_ACT_LABELS[act].title,
				tone: 'dim',
			};
	}
}

function getBeatActorKey(beat: CrewChoreographyBeat): string {
	if (beat.fromParticipantId === 'user' && (beat.toPersonaId || beat.toParticipantId)) {
		return (beat.toPersonaId ?? beat.toParticipantId ?? 'headhoncho').toLowerCase();
	}
	return (beat.fromPersonaId ?? beat.fromParticipantId ?? 'shared').toLowerCase();
}

function getPlaybackDelayMs(beat: CrewChoreographyBeat | null): number {
	if (!beat) return 1500;
	switch (beat.phase) {
		case 'pushback':
			return 2400;
		case 'slice':
			return 2000;
		case 'handoff':
			return 1150;
		default:
			return 1650;
	}
}

export function CrewChoreographyStage({
	theme,
	colorBlindMode,
	paused,
	model: fullModel,
	selectedParticipantId,
	hoveredParticipantId,
	hoveredBeatId,
	activeBeatId,
	activeBeatIndex: controlledBeatIndex,
	onActiveBeatIndexChange,
	onSelectParticipant,
	onHoverParticipant,
	onHoverBeat,
	onSelectBeat,
	onPreviewSampleRun,
	layout: controlledLayout,
	onLayoutChange,
	collapsed: controlledCollapsed,
	onCollapsedChange,
	stageRenderers,
}: CrewChoreographyStageProps) {
	const storeLayout = useCrewStore((s) => s.txVisualLayout);
	const setStoreLayout = useCrewStore((s) => s.setTxVisualLayout);
	const storeCollapsed = useCrewStore((s) => s.txVisualCollapsed);
	const setStoreCollapsed = useCrewStore((s) => s.setTxVisualCollapsed);
	const setSampleRunActive = useCrewStore((s) => s.setSampleRunActive);
	const hydrateStoredPreferences = useCrewStore((s) => s.hydrateStoredPreferences);

	useEffect(() => {
		hydrateStoredPreferences();
	}, [hydrateStoredPreferences]);

	const layout = controlledLayout ?? storeLayout;
	const collapsed = controlledCollapsed ?? storeCollapsed;

	const handleLayoutChange = useCallback(
		(next: CrewChoreographyLayout) => {
			if (onLayoutChange) onLayoutChange(next);
			else setStoreLayout(next);
		},
		[onLayoutChange, setStoreLayout]
	);

	const handleCollapsedChange = useCallback(
		(next: boolean) => {
			if (onCollapsedChange) onCollapsedChange(next);
			else setStoreCollapsed(next);
		},
		[onCollapsedChange, setStoreCollapsed]
	);

	const handlePreviewSampleRun = useCallback(() => {
		if (onPreviewSampleRun) onPreviewSampleRun();
		else setSampleRunActive(true);
	}, [onPreviewSampleRun, setSampleRunActive]);

	const [internalBeatIndex, setInternalBeatIndex] = useState<number | null>(null);
	const replayBeatIndex =
		controlledBeatIndex !== undefined ? controlledBeatIndex : internalBeatIndex;

	const setReplayBeatIndex = useCallback(
		(next: number | null) => {
			if (onActiveBeatIndexChange) onActiveBeatIndexChange(next);
			if (controlledBeatIndex === undefined) setInternalBeatIndex(next);
		},
		[onActiveBeatIndexChange, controlledBeatIndex]
	);

	const [isPlaying, setIsPlaying] = useState(false);
	const tooltipOverlayRef = useRef<CrewStageTooltipHandle>(null);
	const stageViewportRef = useRef<HTMLDivElement>(null);

	const reducedMotion = usePrefersReducedMotion();
	const animate = !paused && !reducedMotion;

	const totalBeats = fullModel.beats.length;

	// Reset stale replay index if underlying run shrinks or empties
	useEffect(() => {
		if (totalBeats === 0) {
			if (replayBeatIndex !== null) setReplayBeatIndex(null);
			setIsPlaying(false);
			return;
		}
		if (replayBeatIndex !== null && replayBeatIndex > totalBeats) {
			setReplayBeatIndex(null);
		}
	}, [totalBeats, replayBeatIndex, setReplayBeatIndex]);

	// Pause auto-playback immediately when window/panel pauses or collapses
	useEffect(() => {
		if (paused || collapsed) {
			setIsPlaying(false);
		}
	}, [paused, collapsed]);

	const activeModel = useMemo(
		() => sliceChoreographyAtBeat(fullModel, replayBeatIndex),
		[fullModel, replayBeatIndex]
	);

	const currentStep = replayBeatIndex ?? totalBeats;
	const currentBeat = activeModel.activeBeat;

	// Keep refs to the latest model beats, delay, and callback so live 1-second clock
	// updates do not reset the active replay timer deadline mid-beat.
	const fullModelBeatsRef = useRef(fullModel.beats);
	fullModelBeatsRef.current = fullModel.beats;
	const onSelectBeatRef = useRef(onSelectBeat);
	onSelectBeatRef.current = onSelectBeat;
	const currentBeatDelayRef = useRef(getPlaybackDelayMs(currentBeat));
	currentBeatDelayRef.current = getPlaybackDelayMs(currentBeat);

	const hasBeats = totalBeats > 0;
	const runIdentity = `${fullModel.mode}::${fullModel.missionTitle}::${fullModel.beats[0]?.id ?? ''}`;

	// Deterministic setTimeout stepping when user explicitly starts Play mode (zero idle rAF).
	// Keyed to run identity and replay step so live clock ticks never restart the beat deadline.
	useEffect(() => {
		if (!isPlaying || paused || collapsed || !hasBeats) return;
		const delay = currentBeatDelayRef.current;
		const timer = window.setTimeout(() => {
			const latestBeats = fullModelBeatsRef.current;
			const latestTotal = latestBeats.length;
			if (latestTotal === 0) {
				setReplayBeatIndex(null);
				setIsPlaying(false);
				return;
			}
			const next = (replayBeatIndex ?? 0) + 1;
			if (next >= latestTotal) {
				setReplayBeatIndex(null);
				setIsPlaying(false);
				const lastBeat = latestBeats[latestTotal - 1];
				if (lastBeat) onSelectBeatRef.current(lastBeat.id);
			} else {
				setReplayBeatIndex(next);
				const nextBeat = latestBeats[next - 1];
				if (nextBeat) onSelectBeatRef.current(nextBeat.id);
			}
		}, delay);
		return () => window.clearTimeout(timer);
	}, [isPlaying, paused, collapsed, hasBeats, runIdentity, replayBeatIndex, setReplayBeatIndex]);

	const handleTogglePlay = useCallback(() => {
		if (totalBeats === 0) return;
		if (isPlaying) {
			setIsPlaying(false);
			return;
		}
		if (replayBeatIndex === null || replayBeatIndex >= totalBeats) {
			setReplayBeatIndex(1);
			const first = fullModel.beats[0];
			if (first) onSelectBeat(first.id);
		}
		setIsPlaying(true);
	}, [totalBeats, isPlaying, replayBeatIndex, setReplayBeatIndex, fullModel.beats, onSelectBeat]);

	const handlePrevBeat = useCallback(() => {
		if (totalBeats === 0) return;
		setIsPlaying(false);
		const base = replayBeatIndex ?? totalBeats;
		const prev = Math.max(1, base - 1);
		setReplayBeatIndex(prev);
		const target = fullModel.beats[prev - 1];
		if (target) onSelectBeat(target.id);
	}, [totalBeats, replayBeatIndex, setReplayBeatIndex, fullModel.beats, onSelectBeat]);

	const handleNextBeat = useCallback(() => {
		if (totalBeats === 0) return;
		setIsPlaying(false);
		if (replayBeatIndex === null) return;
		const next = replayBeatIndex + 1;
		if (next >= totalBeats) {
			setReplayBeatIndex(null);
			const last = fullModel.beats[totalBeats - 1];
			if (last) onSelectBeat(last.id);
		} else {
			setReplayBeatIndex(next);
			const target = fullModel.beats[next - 1];
			if (target) onSelectBeat(target.id);
		}
	}, [totalBeats, replayBeatIndex, setReplayBeatIndex, fullModel.beats, onSelectBeat]);

	// Swipe left for the next beat, right for the previous one (phone, tablet),
	// the same steps as the replay controls' Previous / Next buttons.
	const swipeNavigation = useSwipeNavigation({
		onPrevious: currentStep > 1 ? handlePrevBeat : undefined,
		onNext: replayBeatIndex !== null ? handleNextBeat : undefined,
		enabled: totalBeats > 0 && !collapsed,
	});

	const handleReturnToLive = useCallback(() => {
		setIsPlaying(false);
		setReplayBeatIndex(null);
	}, [setReplayBeatIndex]);

	const handleScrubToBeat = useCallback(
		(stepNumber: number, beatId: string) => {
			setIsPlaying(false);
			setReplayBeatIndex(stepNumber >= totalBeats ? null : stepNumber);
			onSelectBeat(beatId);
		},
		[totalBeats, setReplayBeatIndex, onSelectBeat]
	);

	const handleShowTooltip = useCallback(
		(content: CrewStageTooltipContent | null, anchor?: { clientX: number; clientY: number }) => {
			if (!content) {
				tooltipOverlayRef.current?.setTooltip(null);
				return;
			}
			const rect = stageViewportRef.current?.getBoundingClientRect();
			const containerW = rect && rect.width > 0 ? rect.width : 720;
			const containerH = rect && rect.height > 0 ? rect.height : 320;
			const pointerX = anchor && rect ? anchor.clientX - rect.left : 16;
			const pointerY = anchor && rect ? anchor.clientY - rect.top : 16;
			const preferLeft = pointerX + TOOLTIP_ESTIMATED_WIDTH + 20 > containerW;
			const preferAbove = pointerY + TOOLTIP_ESTIMATED_HEIGHT + 20 > containerH;
			const rawX = preferLeft ? pointerX - TOOLTIP_ESTIMATED_WIDTH - 12 : pointerX + 12;
			const rawY = preferAbove ? pointerY - TOOLTIP_ESTIMATED_HEIGHT - 12 : pointerY + 12;
			const maxX = Math.max(8, containerW - TOOLTIP_ESTIMATED_WIDTH - 8);
			const maxY = Math.max(8, containerH - TOOLTIP_ESTIMATED_HEIGHT - 8);
			const clampedX = Math.max(8, Math.min(maxX, rawX));
			const clampedY = Math.max(8, Math.min(maxY, rawY));
			tooltipOverlayRef.current?.setTooltip({
				...content,
				x: clampedX,
				y: clampedY,
			});
		},
		[]
	);

	// Compute windowed scrubber beats so 100-beat runs never overflow the footer strip
	const scrubberWindow = useMemo(() => {
		const all = fullModel.beats;
		if (all.length <= MAX_SCRUBBER_DOTS) {
			return { beats: all, startOffset: 0, truncated: false };
		}
		const anchorIdx = Math.max(0, Math.min(all.length - 1, currentStep - 1));
		const half = Math.floor(MAX_SCRUBBER_DOTS / 2);
		const start = Math.max(0, Math.min(all.length - MAX_SCRUBBER_DOTS, anchorIdx - half));
		return {
			beats: all.slice(start, start + MAX_SCRUBBER_DOTS),
			startOffset: start,
			truncated: true,
		};
	}, [fullModel.beats, currentStep]);

	const participantById = useMemo(() => {
		const map = new Map(activeModel.allParticipants.map((p) => [p.id, p]));
		return map;
	}, [activeModel.allParticipants]);

	const speakerBeat = useMemo(() => {
		if (hoveredBeatId) {
			const hovered = fullModel.beats.find((b) => b.id === hoveredBeatId);
			if (hovered) return hovered;
		}
		return currentBeat;
	}, [hoveredBeatId, fullModel.beats, currentBeat]);

	// Compact 1-line standby banner for empty state (zero giant empty canvas)
	if (fullModel.mode === 'empty') {
		return (
			<section
				aria-label="Crew choreography stage standby"
				className="rounded-lg border px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs"
				style={{
					backgroundColor: theme.colors.bgMain,
					borderColor: theme.colors.border,
				}}
				data-testid="crew-choreography-stage-empty"
			>
				<div className="flex items-center gap-2 min-w-0">
					<Sparkles
						className="w-3.5 h-3.5 shrink-0"
						style={{ color: theme.colors.accent }}
						aria-hidden="true"
					/>
					<span
						className="font-medium truncate"
						style={{ color: theme.colors.textMain }}
						title="Crew choreography stage on standby"
					>
						Crew choreography stage on standby
					</span>
					<span
						className="truncate hidden sm:inline"
						style={{ color: theme.colors.textDim }}
						title="Send a task or preview a multi-persona FlashMob run"
					>
						- send a task or preview a multi-persona FlashMob run
					</span>
				</div>
				<button
					type="button"
					onClick={handlePreviewSampleRun}
					className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded text-2xs font-semibold shrink-0 cursor-pointer"
					style={{
						backgroundColor: theme.colors.accent,
						color: theme.colors.accentForeground,
					}}
					data-testid="crew-stage-preview-sample-btn"
				>
					<Play className="w-3 h-3" aria-hidden="true" />
					Preview Sample Run
				</button>
			</section>
		);
	}

	const phaseMeta = getPhasePillMeta(activeModel.currentPhase, activeModel.currentAct);
	const phaseColor = getCrewSemanticColor(phaseMeta.tone, theme, colorBlindMode);
	const phaseTextColor = readableTextOn(phaseColor, [theme.colors.bgMain], AA_CONTRAST);
	const errorColor = getCrewSemanticColor('error', theme, colorBlindMode);
	const errorTextColor = readableTextOn(errorColor, [theme.colors.bgMain], AA_CONTRAST);
	const successColor = getCrewSemanticColor('success', theme, colorBlindMode);
	const successTextColor = readableTextOn(successColor, [theme.colors.bgMain], AA_CONTRAST);
	const warnColor = getCrewSemanticColor('warning', theme, colorBlindMode);
	const warnTextColor = readableTextOn(warnColor, [theme.colors.bgMain], AA_CONTRAST);
	const accentTextColor = readableTextOn(theme.colors.accent, [theme.colors.bgMain], AA_CONTRAST);
	const safeMissionTitle = sanitizeBoardDisplayText(activeModel.missionTitle);

	// Stage phase badge (Planning vs. Executing vs. Verifying vs. Shipped) in the footer status bar
	const stagePhaseMeta = (() => {
		const phase = speakerBeat?.phase ?? activeModel.currentPhase;
		const isDelivered =
			phase === 'verified' ||
			(activeModel.slices.length > 0 && activeModel.slices.every((s) => s.status === 'shipped'));
		if (isDelivered) {
			return {
				kind: 'delivered' as const,
				label: 'SHIPPED',
				color: successColor,
				bg: transparentize(successColor, theme.colors.bgSidebar, 0.16),
				text: successTextColor,
			};
		}
		if (phase === 'intake' || phase === 'discuss' || phase === 'slice') {
			return {
				kind: 'planning' as const,
				label: 'PLANNING',
				color: theme.colors.accent,
				bg: transparentize(theme.colors.accent, theme.colors.bgSidebar, 0.16),
				text: accentTextColor,
			};
		}
		if (phase === 'review' || phase === 'pushback') {
			const c = phase === 'pushback' ? errorColor : theme.colors.accent;
			return {
				kind: 'verification' as const,
				label: phase === 'pushback' ? 'PUSHBACK' : 'VERIFYING',
				color: c,
				bg: transparentize(c, theme.colors.bgSidebar, 0.16),
				text: phase === 'pushback' ? errorTextColor : accentTextColor,
			};
		}
		return {
			kind: 'execution' as const,
			label: 'EXECUTING',
			color: warnColor,
			bg: transparentize(warnColor, theme.colors.bgSidebar, 0.16),
			text: warnTextColor,
		};
	})();

	const speakerActorKey = speakerBeat ? getBeatActorKey(speakerBeat) : null;
	const speakerParticipant = speakerActorKey ? participantById.get(speakerActorKey) : undefined;
	const speakerTokens = getCrewPersonaTokens(
		speakerActorKey ?? 'headhoncho',
		theme,
		colorBlindMode
	);
	const speakerDisplayName = speakerBeat
		? speakerBeat.fromParticipantId === 'user' && speakerBeat.toDisplayName
			? speakerBeat.toDisplayName
			: speakerBeat.fromDisplayName
		: 'Crew';
	const recipientParticipant =
		speakerBeat?.toParticipantId &&
		speakerBeat.toParticipantId !== 'user' &&
		speakerBeat.toParticipantId !== speakerBeat.fromParticipantId
			? participantById.get(speakerBeat.toParticipantId)
			: undefined;
	const recipientDisplayName =
		recipientParticipant?.displayName ??
		(speakerBeat?.toParticipantId &&
		speakerBeat.toParticipantId !== 'user' &&
		speakerBeat.toParticipantId !== speakerBeat.fromParticipantId
			? speakerBeat.toDisplayName
			: null);
	const speakerCaptionText = speakerBeat
		? sanitizeBoardDisplayText(speakerBeat.quote ?? speakerBeat.detail)
		: sanitizeBoardDisplayText(activeModel.missionSubtitle);

	// Semantic directional action chip for the dedicated Current Step Status Bar
	const stepStatusMeta = (() => {
		if (!speakerBeat) {
			return {
				label: 'standby',
				border: theme.colors.border,
				bg: theme.colors.bgMain,
				text: theme.colors.textDim,
				rail: speakerTokens.solid,
			};
		}
		const verdict = speakerBeat.sequenceStep?.verdict;
		const isReject =
			speakerBeat.phase === 'pushback' ||
			verdict === 'reject' ||
			verdict === 'blocked' ||
			speakerBeat.status === 'blocked' ||
			speakerBeat.status === 'failed';
		if (isReject) {
			return {
				label: recipientDisplayName ? 'rejected' : 'blocked',
				border: errorColor,
				bg: transparentize(errorColor, theme.colors.bgSidebar, 0.14),
				text: errorTextColor,
				rail: errorColor,
			};
		}
		const isReturningToCoord = Boolean(
			recipientParticipant?.isCoordinator && !speakerParticipant?.isCoordinator
		);
		if (isReturningToCoord) {
			return {
				label: 'returns work to',
				border: successColor,
				bg: transparentize(successColor, theme.colors.bgSidebar, 0.14),
				text: successTextColor,
				rail: successColor,
			};
		}
		if (
			speakerBeat.phase === 'verified' ||
			verdict === 'pass' ||
			speakerBeat.status === 'verified'
		) {
			return {
				label: recipientDisplayName ? 'verified' : 'shipped',
				border: successColor,
				bg: transparentize(successColor, theme.colors.bgSidebar, 0.14),
				text: successTextColor,
				rail: successColor,
			};
		}
		if (
			(speakerBeat.phase === 'handoff' || speakerBeat.phase === 'slice') &&
			recipientDisplayName
		) {
			return {
				label: 'hands work to',
				border: speakerTokens.border,
				bg: speakerTokens.tint,
				text: speakerTokens.text,
				rail: speakerTokens.solid,
			};
		}
		if (speakerBeat.phase === 'execute' || speakerBeat.status === 'running') {
			return {
				label: 'is working',
				border: speakerTokens.border,
				bg: speakerTokens.tint,
				text: speakerTokens.text,
				rail: speakerTokens.solid,
			};
		}
		if (speakerBeat.phase === 'review') {
			return {
				label: recipientDisplayName ? 'reviews' : 'verifying',
				border: speakerTokens.border,
				bg: speakerTokens.tint,
				text: speakerTokens.text,
				rail: speakerTokens.solid,
			};
		}
		return {
			label: speakerBeat.phase === 'intake' ? 'starts mission' : 'plans',
			border: speakerTokens.border,
			bg: speakerTokens.tint,
			text: speakerTokens.text,
			rail: speakerTokens.solid,
		};
	})();

	const StageRenderer =
		stageRenderers?.[layout] ?? REGISTERED_STAGE_RENDERERS[layout] ?? CrewStageDiorama;
	const isLiveHead = replayBeatIndex === null;

	return (
		<section
			aria-label="Crew handoff choreography stage"
			className="rounded-lg border overflow-hidden"
			style={{
				backgroundColor: theme.colors.bgMain,
				borderColor: theme.colors.border,
			}}
			data-testid="crew-choreography-stage"
			data-layout={layout}
			data-mode={activeModel.mode}
			data-crew-stage-animate={animate ? 'true' : 'false'}
			data-paused={paused ? 'true' : 'false'}
			data-reduced-motion={reducedMotion ? 'true' : 'false'}
		>
			{/* Header Toolbar */}
			<div
				className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 border-b"
				style={{
					backgroundColor: theme.colors.bgSidebar,
					borderColor: theme.colors.border,
				}}
				data-testid="crew-stage-header"
			>
				<div className="flex items-center gap-2 min-w-[140px] flex-1">
					<span
						className="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-2xs font-semibold uppercase tracking-wide shrink-0"
						style={{
							backgroundColor: theme.colors.bgMain,
							borderColor: phaseColor,
							color: phaseTextColor,
						}}
						data-testid="crew-stage-phase-pill"
					>
						{phaseMeta.label}
					</span>

					{activeModel.pushbackCount > 0 && (
						<span
							className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-2xs font-semibold tabular-nums shrink-0"
							style={{
								backgroundColor: theme.colors.bgMain,
								borderColor: errorColor,
								color: errorTextColor,
							}}
							data-testid="crew-stage-pushback-pill"
						>
							<AlertTriangle className="w-2.5 h-2.5" aria-hidden="true" />
							{activeModel.pushbackCount} pushback
						</span>
					)}

					<span
						className="text-xs font-semibold truncate"
						style={{ color: theme.colors.textMain }}
						title={safeMissionTitle}
						data-testid="crew-stage-mission-title"
					>
						{safeMissionTitle}
					</span>

					{(paused || reducedMotion) && (
						<span
							className="inline-flex items-center gap-1 text-2xs shrink-0"
							style={{ color: theme.colors.textDim }}
							title={paused ? 'Motion paused while inactive' : 'Reduced motion active'}
							data-testid="crew-stage-motion-paused-indicator"
						>
							<CrewPausedIcon color={theme.colors.textDim} />
							<span className="hidden md:inline">{paused ? 'Paused' : 'Reduced motion'}</span>
						</span>
					)}
				</div>

				<div className="flex flex-wrap items-center gap-1.5 min-w-0 max-w-full">
					{/* 4-Way Layout Switcher */}
					<SegmentedControl<CrewChoreographyLayout>
						value={layout}
						onChange={handleLayoutChange}
						options={LAYOUT_OPTIONS}
						theme={theme}
						ariaLabel="Choreography visual layout"
						testId="crew-stage-layout-switcher"
					/>

					{/* Compact Replay Controls */}
					{totalBeats > 0 && !collapsed && (
						<div
							className="inline-flex items-center gap-1 rounded border px-1 py-0.5"
							style={{
								backgroundColor: theme.colors.bgMain,
								borderColor: theme.colors.border,
							}}
							role="group"
							aria-label="Replay step controls"
							data-testid="crew-stage-replay-controls"
						>
							<button
								type="button"
								onClick={handlePrevBeat}
								disabled={currentStep <= 1}
								aria-label="Previous beat"
								title="Previous beat"
								className="p-1 rounded disabled:opacity-35 cursor-pointer"
								style={{ color: theme.colors.textMain }}
								data-testid="crew-stage-replay-prev"
							>
								<SkipBack className="w-3 h-3" aria-hidden="true" />
							</button>
							<button
								type="button"
								onClick={handleTogglePlay}
								disabled={paused}
								aria-label={isPlaying ? 'Pause replay' : 'Play replay'}
								title={isPlaying ? 'Pause replay' : 'Play replay'}
								className="p-1 rounded disabled:opacity-35 cursor-pointer"
								style={{
									backgroundColor: isPlaying ? theme.colors.accentDim : 'transparent',
									color: isPlaying
										? readableTextOn(
												theme.colors.accent,
												[
													theme.colors.bgMain,
													transparentize(theme.colors.accent, theme.colors.bgMain, 0.18),
												],
												AA_CONTRAST
											)
										: theme.colors.textMain,
								}}
								data-testid="crew-stage-replay-play"
							>
								{isPlaying ? (
									<Pause className="w-3 h-3" aria-hidden="true" />
								) : (
									<Play className="w-3 h-3" aria-hidden="true" />
								)}
							</button>
							<button
								type="button"
								onClick={handleNextBeat}
								disabled={isLiveHead}
								aria-label="Next beat"
								title="Next beat"
								className="p-1 rounded disabled:opacity-35 cursor-pointer"
								style={{ color: theme.colors.textMain }}
								data-testid="crew-stage-replay-next"
							>
								<SkipForward className="w-3 h-3" aria-hidden="true" />
							</button>
							<span
								className="px-1 text-2xs font-mono tabular-nums"
								style={{ color: theme.colors.textDim }}
								data-testid="crew-stage-step-counter"
							>
								{isLiveHead
									? `Live · ${totalBeats}`
									: `${String(currentStep).padStart(2, '0')}/${totalBeats}`}
							</span>
							{!isLiveHead && (
								<button
									type="button"
									onClick={handleReturnToLive}
									aria-label="Return to live head"
									title="Return to live head"
									className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-2xs font-semibold cursor-pointer"
									style={{
										backgroundColor: theme.colors.accent,
										color: theme.colors.accentForeground,
									}}
									data-testid="crew-stage-replay-live-btn"
								>
									<Radio className="w-2.5 h-2.5" aria-hidden="true" />
									Live
								</button>
							)}
						</div>
					)}

					{/* Collapse / Expand Toggle */}
					<button
						type="button"
						onClick={() => handleCollapsedChange(!collapsed)}
						aria-expanded={!collapsed}
						aria-label={collapsed ? 'Expand choreography stage' : 'Collapse choreography stage'}
						title={collapsed ? 'Expand choreography stage' : 'Collapse choreography stage'}
						className="inline-flex items-center gap-1 px-2 py-1 rounded border text-2xs font-medium cursor-pointer"
						style={{
							backgroundColor: theme.colors.bgMain,
							borderColor: theme.colors.border,
							color: theme.colors.textDim,
						}}
						data-testid="crew-stage-collapse-btn"
					>
						{collapsed ? (
							<>
								<ChevronDown className="w-3 h-3" aria-hidden="true" />
								<span>Expand</span>
							</>
						) : (
							<>
								<ChevronUp className="w-3 h-3" aria-hidden="true" />
								<span>Collapse</span>
							</>
						)}
					</button>
				</div>
			</div>

			{/* Stage SVG Canvas + Opaque Elevated Tooltip */}
			{!collapsed && (
				<>
					<div
						ref={stageViewportRef}
						className="relative w-full overflow-hidden"
						style={{ backgroundColor: theme.colors.bgMain }}
						onMouseLeave={() => tooltipOverlayRef.current?.setTooltip(null)}
						data-testid="crew-stage-viewport"
						{...swipeNavigation}
					>
						<ChartErrorBoundary theme={theme} chartName="Crew Choreography Stage">
							<StageRenderer
								theme={theme}
								colorBlindMode={colorBlindMode}
								model={activeModel}
								fullModel={fullModel}
								animate={animate}
								paused={paused}
								reducedMotion={reducedMotion}
								selectedParticipantId={selectedParticipantId}
								hoveredParticipantId={hoveredParticipantId}
								hoveredBeatId={hoveredBeatId}
								activeBeatId={activeBeatId}
								onSelectParticipant={onSelectParticipant}
								onHoverParticipant={onHoverParticipant}
								onHoverBeat={onHoverBeat}
								onSelectBeat={onSelectBeat}
								onShowTooltip={handleShowTooltip}
							/>
						</ChartErrorBoundary>

						{/* Explicit Opaque Hover Tooltip (isolated overlay; zero stage re-renders on mouseMove) */}
						<CrewStageTooltipOverlay ref={tooltipOverlayRef} theme={theme} />
					</div>

					{/* Dedicated Current Step Status Bar + Color-Coded Beat Scrubber Dots */}
					<div
						className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 border-t text-xs"
						style={{
							backgroundColor: theme.colors.bgSidebar,
							borderColor: theme.colors.border,
							borderLeftWidth: 3,
							borderLeftColor: stepStatusMeta.rail,
						}}
						data-testid="crew-stage-footer"
					>
						<div
							className="flex flex-wrap items-center gap-1.5 min-w-0 flex-1"
							aria-live="polite"
							data-testid="crew-stage-huddle-caption"
						>
							{fullModel.beats.length > 0 && (
								<span
									className="font-mono text-2xs tabular-nums px-1.5 py-0.5 rounded border shrink-0"
									style={{
										backgroundColor: theme.colors.bgMain,
										borderColor: theme.colors.border,
										color: theme.colors.textDim,
									}}
									data-testid="crew-stage-step-pill"
								>
									{`Step ${currentStep}/${fullModel.beats.length}`}
								</span>
							)}
							<span
								className="font-mono text-2xs font-bold uppercase tracking-wide px-1.5 py-0.5 rounded border shrink-0"
								style={{
									backgroundColor: stagePhaseMeta.bg,
									borderColor: stagePhaseMeta.color,
									color: stagePhaseMeta.text,
								}}
								data-testid="crew-stage-footer-stage-pill"
								data-stage-kind={stagePhaseMeta.kind}
							>
								{stagePhaseMeta.label}
							</span>
							<CrewPersonaBadge
								personaId={speakerParticipant?.personaId ?? speakerActorKey}
								displayName={speakerDisplayName}
								avatarDataUrl={speakerParticipant?.avatarDataUrl ?? null}
								theme={theme}
								colorBlindMode={colorBlindMode}
								compact
							/>
							<span
								className="text-2xs font-semibold px-1.5 py-0.5 rounded border shrink-0"
								style={{
									backgroundColor: stepStatusMeta.bg,
									borderColor: stepStatusMeta.border,
									color: stepStatusMeta.text,
								}}
								data-testid="crew-stage-action-pill"
							>
								{stepStatusMeta.label}
							</span>
							{recipientDisplayName && (
								<CrewPersonaBadge
									personaId={recipientParticipant?.personaId ?? speakerBeat?.toPersonaId ?? null}
									displayName={recipientDisplayName}
									avatarDataUrl={recipientParticipant?.avatarDataUrl ?? null}
									theme={theme}
									colorBlindMode={colorBlindMode}
									compact
								/>
							)}
							{speakerBeat?.wireTag && (
								<span
									className="font-mono text-2xs font-semibold px-1.5 py-0.5 rounded border shrink-0"
									style={{
										backgroundColor: theme.colors.bgMain,
										borderColor:
											speakerBeat.phase === 'pushback' ? errorColor : theme.colors.border,
										color: speakerBeat.phase === 'pushback' ? errorTextColor : theme.colors.textDim,
									}}
									data-testid="crew-stage-caption-wire"
								>
									{sanitizeBoardDisplayText(speakerBeat.wireTag)}
								</span>
							)}
							<span
								className="text-xs min-w-0 flex-1 basis-[180px] truncate"
								style={{ color: theme.colors.textMain }}
								title={speakerCaptionText}
								data-testid="crew-stage-caption-text"
							>
								{speakerCaptionText}
							</span>
						</div>

						{fullModel.beats.length > 0 && (
							<div
								className="flex flex-wrap items-center gap-0 min-w-0 max-w-full"
								role="group"
								aria-label="Beat timeline scrubber"
								data-testid="crew-stage-beat-scrubber"
							>
								{scrubberWindow.truncated && (
									<span
										className="text-2xs font-mono tabular-nums mr-1"
										style={{ color: theme.colors.textDim }}
									>
										{`${scrubberWindow.startOffset + 1}-${scrubberWindow.startOffset + scrubberWindow.beats.length}/${fullModel.beats.length}`}
									</span>
								)}
								{scrubberWindow.beats.map((beat) => {
									const actorKey = getBeatActorKey(beat);
									const tokens = getCrewPersonaTokens(actorKey, theme, colorBlindMode);
									const dotColor = beat.phase === 'pushback' ? errorColor : tokens.solid;
									const isFilled = beat.stepNumber <= currentStep;
									const isCurrent = beat.stepNumber === currentStep;
									const isHovered = hoveredBeatId === beat.id;
									return (
										<button
											key={beat.id}
											type="button"
											onClick={() => handleScrubToBeat(beat.stepNumber, beat.id)}
											onMouseEnter={() => onHoverBeat(beat.id)}
											onMouseLeave={() => onHoverBeat(null)}
											aria-label={`Jump to beat ${beat.stepNumber}: ${sanitizeBoardDisplayText(beat.fromDisplayName)} - ${sanitizeBoardDisplayText(beat.verb)}`}
											aria-pressed={isCurrent}
											title={`#${beat.stepNumber} · ${sanitizeBoardDisplayText(beat.fromDisplayName)} · ${sanitizeBoardDisplayText(beat.verb)}`}
											className="min-w-[24px] min-h-[24px] inline-flex items-center justify-center p-0 rounded cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1"
											style={{ outlineColor: theme.colors.accent }}
											data-testid={`crew-stage-scrub-dot-${beat.stepNumber}`}
											data-beat-id={beat.id}
										>
											<span
												aria-hidden="true"
												className="block h-2 rounded-sm border transition-transform"
												style={{
													width: isCurrent || isHovered ? 16 : 11,
													backgroundColor: isFilled ? dotColor : theme.colors.bgActivity,
													borderColor:
														isCurrent || isHovered
															? theme.colors.textMain
															: isFilled
																? dotColor
																: theme.colors.border,
													transform: isCurrent ? 'scaleY(1.35)' : undefined,
												}}
											/>
										</button>
									);
								})}
							</div>
						)}
					</div>
				</>
			)}
		</section>
	);
}
