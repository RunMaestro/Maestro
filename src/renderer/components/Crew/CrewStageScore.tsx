/**
 * CrewStageScore - Stage 3: The Living Score & Ribbon Loom ("Maestro's Conducting Stage").
 *
 * Declarative React JSX `<svg>` musical score + Sankey ribbon loom:
 * - Far-left Conductor's Podium with concentric tempo rings and a Split Prism unbraiding
 *   via smooth cubic-bezier Sankey curves into horizontal color-coded persona staves
 *   (auto-sizing height cleanly for 1..8 active staves, collapsing standby personas > 8
 *   into a clickable "Tacet / Bench (+N)" bottom rail).
 * - Left-margin clickable Persona Clef Badges (monogram + glyph + display name + action share)
 *   that filter the Transactions & Actions feed.
 * - 1:1 Clickable Transaction Noteheads (windowed cleanly with `Recent 30 | All` when
 *   `beats.length > 36`) using distinct geometric shapes per beat type:
 *   circle (huddle/intake), diamond (handoff/slice), rounded rect (tool build),
 *   starburst diamond (pushback), filled check circle (verified).
 * - Vertical Handoff Ties between sender & recipient staves, crisp Verification Double-Barlines,
 *   curved Da Capo Repeat Arc (`D.C. REVISE`) on pushback/revision rounds, and right-side
 *   Re-braiding Finale Chord seal.
 * - Live Synced Playhead Hairline tracking `hoveredBeatId` immediately (or current beat),
 *   dimming non-matching staves and supporting keyboard `ArrowLeft`/`ArrowRight` note stepping.
 *
 * Hard invariants:
 * - Declarative React JSX `<svg>` only (zero raw HTML injection).
 * - Zero hardcoded hex colors (strictly `theme.colors.*`, `src/shared/colorContrast.ts`,
 *   `getCrewPersonaTokens`, and `getCrewSemanticColor`).
 * - Motion strictly gated on `animate` (`!paused && !reducedMotion`).
 * - Zero em/en dashes (ASCII `-` only); tabs for indentation.
 */

import {
	memo,
	useCallback,
	useMemo,
	useState,
	type KeyboardEvent as ReactKeyboardEvent,
	type MouseEvent as ReactMouseEvent,
} from 'react';
import { AA_CONTRAST, readableTextOn, transparentize } from '../../../shared/colorContrast';
import { getElevatedSurfaceColors } from '../../utils/elevatedSurface';
import {
	getCrewPersonaTokens,
	getCrewSemanticColor,
	sanitizeBoardDisplayText,
	truncateSvgLabel,
} from './crewTheme';
import type { CrewChoreographyBeat, CrewChoreographyParticipant } from './crewChoreography';
import type { CrewStageCanvasProps, CrewStageTooltipContent } from './CrewChoreographyStage';

const VIEWBOX_W = 1080;
const MAX_DEFAULT_STAVES = 8;
const WINDOW_TRIGGER_BEATS = 36;
const RECENT_WINDOW_SIZE = 30;
const PLOT_LEFT_X = 238;
const PLOT_RIGHT_X = 910;
const STAVE_LEFT_X = 218;
const STAVE_RIGHT_X = 934;

/** Deterministic stroke weave patterns for colorblind stave differentiation. */
const COLORBLIND_STAVE_DASHES: readonly (string | undefined)[] = [
	undefined,
	'10 3',
	'5 3',
	'12 3 2 3',
	'3 2',
	'8 2 2 2 2 2',
	'14 4',
	'6 2 1 2',
];

type NoteheadShape = 'starburst' | 'rect' | 'diamond' | 'verified' | 'circle';

function getBeatPrimaryParticipantId(beat: CrewChoreographyBeat, fallbackId: string): string {
	if (beat.fromParticipantId && beat.fromParticipantId !== 'user') {
		return beat.fromParticipantId;
	}
	if (beat.toParticipantId && beat.toParticipantId !== 'user') {
		return beat.toParticipantId;
	}
	return fallbackId;
}

function resolveNoteheadShape(beat: CrewChoreographyBeat): NoteheadShape {
	if (beat.phase === 'pushback') return 'starburst';
	if (beat.phase === 'handoff' || beat.phase === 'slice') return 'diamond';
	if (beat.actionType === 'tool') return 'rect';
	if (beat.phase === 'verified' || beat.status === 'verified') return 'verified';
	return 'circle';
}

export const CrewStageScore = memo(function CrewStageScore({
	theme,
	colorBlindMode,
	model,
	fullModel,
	animate,
	selectedParticipantId,
	hoveredParticipantId,
	hoveredBeatId,
	activeBeatId,
	onSelectParticipant,
	onHoverParticipant,
	onHoverBeat,
	onSelectBeat,
	onShowTooltip,
}: CrewStageCanvasProps) {
	const [windowMode, setWindowMode] = useState<'recent30' | 'all'>('recent30');
	const [tacetExpanded, setTacetExpanded] = useState(false);

	const bg = theme.colors.bgMain;
	const panel = theme.colors.bgSidebar;
	const border = theme.colors.border;
	const elevated = getElevatedSurfaceColors(theme.colors);
	const okColor = getCrewSemanticColor('success', theme, colorBlindMode);
	const errColor = getCrewSemanticColor('error', theme, colorBlindMode);
	const accentColor = getCrewSemanticColor('accent', theme, colorBlindMode);
	const okTint = transparentize(okColor, bg, theme.mode === 'light' ? 0.14 : 0.16);
	const checkStrokeOnOk = readableTextOn(bg, [okColor], AA_CONTRAST);
	const errTextOnElevated = readableTextOn(errColor, [elevated.background], AA_CONTRAST);
	const activeWindowTextColor = readableTextOn(
		theme.colors.accent,
		[theme.colors.accentDim, theme.colors.bgMain],
		AA_CONTRAST
	);

	const allBeats = fullModel.beats;
	const needsWindowToggle = allBeats.length > WINDOW_TRIGGER_BEATS;
	const effectiveWindowMode = needsWindowToggle ? windowMode : 'all';

	const visibleBeats = useMemo(() => {
		if (effectiveWindowMode === 'recent30' && allBeats.length > RECENT_WINDOW_SIZE) {
			const replayCount = model.replayBeatCount;
			if (typeof replayCount === 'number' && replayCount < allBeats.length) {
				// Anchor the 30-beat window around the active replay cursor so early beats
				// (such as beat 1 on a 60-beat run) remain visible during replay (I29).
				const cursorIdx = Math.max(0, Math.min(allBeats.length - 1, replayCount - 1));
				const half = Math.floor(RECENT_WINDOW_SIZE / 2);
				const start = Math.max(0, Math.min(allBeats.length - RECENT_WINDOW_SIZE, cursorIdx - half));
				return allBeats.slice(start, start + RECENT_WINDOW_SIZE);
			}
			return allBeats.slice(-RECENT_WINDOW_SIZE);
		}
		return allBeats;
	}, [allBeats, effectiveWindowMode, model.replayBeatCount]);

	// Order staves: active/executed participants first, collapsing standby > 8 into Tacet / Bench rail
	const { visibleStaves, tacetParticipants } = useMemo(() => {
		const ordered = fullModel.allParticipants;
		if (ordered.length <= MAX_DEFAULT_STAVES) {
			return {
				visibleStaves: ordered,
				tacetParticipants: [] as CrewChoreographyParticipant[],
			};
		}
		if (tacetExpanded) {
			return {
				visibleStaves: ordered.slice(0, 16),
				tacetParticipants: ordered.slice(16),
			};
		}
		return {
			visibleStaves: ordered.slice(0, MAX_DEFAULT_STAVES),
			tacetParticipants: ordered.slice(MAX_DEFAULT_STAVES),
		};
	}, [fullModel.allParticipants, tacetExpanded]);

	const staveCount = Math.max(1, visibleStaves.length);
	const staveSpacing = staveCount <= 4 ? 44 : staveCount <= 8 ? 38 : 30;
	const topPad = 48;
	const hasTacetRail = tacetParticipants.length > 0 || tacetExpanded;
	const bottomPad = hasTacetRail ? 56 : 32;
	const svgHeight = Math.max(196, topPad + staveCount * staveSpacing + bottomPad);
	const podiumY = Math.round(topPad + ((staveCount - 1) * staveSpacing) / 2);

	const laneYById = useMemo(() => {
		const map = new Map<string, number>();
		visibleStaves.forEach((p, idx) => {
			map.set(p.id, topPad + idx * staveSpacing);
		});
		return map;
	}, [visibleStaves, staveSpacing]);

	const fallbackLaneId = visibleStaves[0]?.id ?? 'shared';

	// X coordinate mapping for visible beats
	const beatXById = useMemo(() => {
		const map = new Map<string, number>();
		const count = visibleBeats.length;
		if (count === 0) return map;
		if (count === 1) {
			map.set(visibleBeats[0].id, Math.round((PLOT_LEFT_X + PLOT_RIGHT_X) / 2));
			return map;
		}
		const span = PLOT_RIGHT_X - PLOT_LEFT_X;
		const step = span / (count - 1);
		visibleBeats.forEach((beat, idx) => {
			map.set(beat.id, Math.round(PLOT_LEFT_X + idx * step));
		});
		return map;
	}, [visibleBeats]);

	const currentStepLimit = model.replayBeatCount ?? fullModel.beats.length;
	const isShipped =
		model.currentPhase === 'verified' ||
		(model.slices.length > 0 && model.slices.every((sl) => sl.status === 'shipped'));

	// Action counts per participant up to current replay step
	const shareByParticipant = useMemo(() => {
		const map = new Map<string, { count: number; pct: number }>();
		for (const share of model.workloadShares) {
			map.set(share.participantId, {
				count: share.actionCount,
				pct: Math.round(share.actionPct),
			});
		}
		return map;
	}, [model.workloadShares]);

	// Resolve which beat the Playhead Hairline points to (hoveredBeatId wins immediately!)
	const playheadBeat = useMemo(() => {
		if (hoveredBeatId) {
			const match = visibleBeats.find((b) => b.id === hoveredBeatId);
			if (match) return match;
		}
		if (activeBeatId) {
			const match = visibleBeats.find((b) => b.id === activeBeatId);
			if (match) return match;
		}
		if (model.activeBeat) {
			const match = visibleBeats.find((b) => b.id === model.activeBeat?.id);
			if (match) return match;
		}
		return visibleBeats[visibleBeats.length - 1] ?? null;
	}, [hoveredBeatId, activeBeatId, model.activeBeat, visibleBeats]);

	const playheadX = playheadBeat ? (beatXById.get(playheadBeat.id) ?? PLOT_LEFT_X) : null;
	const hoveredBeatParticipantId = useMemo(() => {
		if (!hoveredBeatId) return null;
		const match = visibleBeats.find((b) => b.id === hoveredBeatId);
		return match ? getBeatPrimaryParticipantId(match, fallbackLaneId) : null;
	}, [hoveredBeatId, visibleBeats, fallbackLaneId]);

	const isParticipantFocused = (pid: string): boolean => {
		if (selectedParticipantId && selectedParticipantId !== pid) return false;
		if (hoveredParticipantId && hoveredParticipantId !== pid) return false;
		if (hoveredBeatParticipantId && hoveredBeatParticipantId !== pid) return false;
		return true;
	};

	// Act cadence divider x-positions (where act transitions occur across visibleBeats)
	const actDividers = useMemo(() => {
		const dividers: Array<{ key: string; x: number; act: number }> = [];
		for (let i = 1; i < visibleBeats.length; i += 1) {
			const prev = visibleBeats[i - 1];
			const cur = visibleBeats[i];
			if (cur.act !== prev.act && (cur.act === 3 || cur.act === 5)) {
				const x1 = beatXById.get(prev.id);
				const x2 = beatXById.get(cur.id);
				if (x1 !== undefined && x2 !== undefined) {
					dividers.push({ key: `act-${cur.act}-${i}`, x: Math.round((x1 + x2) / 2), act: cur.act });
				}
			}
		}
		return dividers;
	}, [visibleBeats, beatXById]);

	// Da Capo repeat arcs for pushback beats -> subsequent revision beat by target persona
	const daCapoArcs = useMemo(() => {
		const arcs: Array<{
			id: string;
			x1: number;
			y1: number;
			x2: number;
			y2: number;
			isLive: boolean;
		}> = [];
		for (let i = 0; i < visibleBeats.length; i += 1) {
			const beat = visibleBeats[i];
			if (beat.phase !== 'pushback' || beat.stepNumber > currentStepLimit) continue;
			const fromId = getBeatPrimaryParticipantId(beat, fallbackLaneId);
			const targetId = beat.toParticipantId ?? fromId;
			const x1 = beatXById.get(beat.id);
			const y1 = laneYById.get(fromId);
			if (x1 === undefined || y1 === undefined) continue;

			// Find next beat by the pushed-back author (or fall back slightly to right)
			const nextFix = visibleBeats
				.slice(i + 1)
				.find((b) => b.fromParticipantId === targetId || b.sliceId === beat.sliceId);
			const x2 = nextFix ? (beatXById.get(nextFix.id) ?? x1 + 42) : Math.min(PLOT_RIGHT_X, x1 + 42);
			const y2 = laneYById.get(targetId) ?? y1;
			arcs.push({
				id: `dc-${beat.id}`,
				x1,
				y1,
				x2,
				y2,
				isLive: beat.id === model.activeBeat?.id,
			});
		}
		return arcs;
	}, [visibleBeats, currentStepLimit, fallbackLaneId, beatXById, laneYById, model.activeBeat]);

	// Keyboard ArrowLeft / ArrowRight stepping through visible noteheads when focused
	const handleKeyDown = useCallback(
		(event: ReactKeyboardEvent<HTMLDivElement>) => {
			if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
			if (visibleBeats.length === 0) return;
			event.preventDefault();
			const currentId = activeBeatId ?? hoveredBeatId ?? playheadBeat?.id ?? null;
			const curIdx = currentId ? visibleBeats.findIndex((b) => b.id === currentId) : -1;
			const delta = event.key === 'ArrowRight' ? 1 : -1;
			const nextIdx =
				curIdx === -1
					? delta > 0
						? 0
						: visibleBeats.length - 1
					: Math.max(0, Math.min(visibleBeats.length - 1, curIdx + delta));
			const nextBeat = visibleBeats[nextIdx];
			if (nextBeat) {
				onSelectBeat(nextBeat.id);
				onHoverBeat(nextBeat.id);
			}
		},
		[visibleBeats, activeBeatId, hoveredBeatId, playheadBeat, onSelectBeat, onHoverBeat]
	);

	const showTip = (event: ReactMouseEvent<SVGGElement>, content: CrewStageTooltipContent) => {
		onShowTooltip(content, { clientX: event.clientX, clientY: event.clientY });
	};

	const coordinator =
		fullModel.allParticipants.find((p) => p.isCoordinator && p.personaId === 'headhoncho') ??
		fullModel.allParticipants.find((p) => p.isCoordinator) ??
		fullModel.allParticipants.find((p) => p.personaId === 'headhoncho') ??
		fullModel.allParticipants.find((p) => !p.isVerifier) ??
		visibleStaves[0] ??
		null;
	const coordTokens = getCrewPersonaTokens(
		coordinator?.personaId ?? coordinator?.id ?? 'headhoncho',
		theme,
		colorBlindMode
	);

	const doubleBarBottomY = topPad + (staveCount - 1) * staveSpacing + 18;
	const finaleTextColor = isShipped
		? readableTextOn(okColor, [okTint, panel], AA_CONTRAST)
		: theme.colors.textDim;

	return (
		<div
			className="relative focus-visible:outline-2 focus-visible:outline-offset-2"
			style={{ outlineColor: theme.colors.accent }}
			tabIndex={0}
			onKeyDown={handleKeyDown}
			aria-label="Living Score timeline (use Left and Right arrow keys to step noteheads)"
			data-testid="crew-score-container"
		>
			{/* Windowing toggle bar for dense > 36-beat runs */}
			{needsWindowToggle && (
				<div
					className="flex items-center justify-between gap-2 px-3 py-1 border-b text-2xs"
					style={{
						backgroundColor: theme.colors.bgSidebar,
						borderColor: theme.colors.border,
						color: theme.colors.textDim,
					}}
					data-testid="crew-score-window-bar"
				>
					<span className="tabular-nums">
						{effectiveWindowMode === 'recent30'
							? `Showing recent ${visibleBeats.length} of ${allBeats.length} beats`
							: `Showing all ${allBeats.length} beats`}
					</span>
					<div
						className="inline-flex items-center rounded border p-0.5"
						style={{
							backgroundColor: theme.colors.bgMain,
							borderColor: theme.colors.border,
						}}
						role="group"
						aria-label="Score beat window"
						data-testid="crew-score-window-toggle"
					>
						<button
							type="button"
							onClick={() => setWindowMode('recent30')}
							aria-pressed={effectiveWindowMode === 'recent30'}
							className="px-2 py-0.5 rounded text-2xs font-medium cursor-pointer"
							style={{
								backgroundColor:
									effectiveWindowMode === 'recent30' ? theme.colors.accentDim : 'transparent',
								color:
									effectiveWindowMode === 'recent30' ? activeWindowTextColor : theme.colors.textDim,
							}}
							data-testid="crew-score-window-recent30"
						>
							Recent 30
						</button>
						<button
							type="button"
							onClick={() => setWindowMode('all')}
							aria-pressed={effectiveWindowMode === 'all'}
							className="px-2 py-0.5 rounded text-2xs font-medium cursor-pointer"
							style={{
								backgroundColor:
									effectiveWindowMode === 'all' ? theme.colors.accentDim : 'transparent',
								color: effectiveWindowMode === 'all' ? activeWindowTextColor : theme.colors.textDim,
							}}
							data-testid="crew-score-window-all"
						>
							All ({allBeats.length})
						</button>
					</div>
				</div>
			)}

			<svg
				viewBox={`0 0 ${VIEWBOX_W} ${svgHeight}`}
				role="img"
				aria-label="Living Score and Ribbon Loom choreography visualization"
				className="block w-full h-auto select-none"
				data-testid="crew-stage-svg-score"
				data-stage-mode={model.mode}
				data-animate={animate ? 'true' : 'false'}
				data-visible-noteheads={visibleBeats.length}
			>
				<title>
					Living Score &amp; Ribbon Loom - 1:1 Persona Staves &amp; Transaction Noteheads
				</title>

				<rect x={0} y={0} width={VIEWBOX_W} height={svgHeight} fill={bg} />

				{/* Act Header Bands */}
				<g
					fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
					fontSize={9}
					fontWeight={700}
					fill={theme.colors.textDim}
					letterSpacing="0.05em"
				>
					<text x={32} y={20}>
						CONDUCTOR
					</text>
					<text x={144} y={20}>
						CLEF
					</text>
					<text x={238} y={20}>
						{model.mode === 'solo'
							? 'SOLO SCORE · LIVE ACTIONS'
							: 'UNBRAIDED PERSONA STAVES · 1:1 TRANSACTION NOTEHEADS'}
					</text>
					<text x={968} y={20}>
						FINALE
					</text>
				</g>

				{/* Act Divider Hairlines & Verification Double-Barlines */}
				<g stroke={border} strokeWidth={1}>
					{actDividers.map((div) => (
						<line
							key={div.key}
							x1={div.x}
							y1={28}
							x2={div.x}
							y2={doubleBarBottomY}
							strokeDasharray="3 4"
						/>
					))}
					{/* Verification Double-Barlines */}
					<line x1={920} y1={28} x2={920} y2={doubleBarBottomY} strokeWidth={1.4} />
					<line
						x1={926}
						y1={28}
						x2={926}
						y2={doubleBarBottomY}
						strokeWidth={2.6}
						stroke={isShipped || model.verifiedSliceCount > 0 ? okColor : border}
					/>
				</g>

				{/* Far-Left Conductor's Podium + Concentric Tempo Rings */}
				<g
					role="button"
					tabIndex={0}
					aria-label="Conductor Podium - Master Theme"
					className="cursor-pointer crew-stage-focusable"
					onClick={() => onSelectParticipant(null)}
					onKeyDown={(e) => {
						if (e.key === 'Enter' || e.key === ' ') {
							e.preventDefault();
							onSelectParticipant(null);
						}
					}}
					onMouseMove={(e) =>
						showTip(e, {
							title: 'Conductor Podium · Master Theme',
							subtitle: `${visibleStaves.length} active stave${visibleStaves.length === 1 ? '' : 's'} · ${allBeats.length} beats`,
							detail: model.missionTitle,
							accentColor: coordTokens.solid,
						})
					}
					onMouseLeave={() => onShowTooltip(null)}
					data-testid="crew-score-podium"
				>
					<circle
						cx={54}
						cy={podiumY}
						r={40}
						fill="none"
						stroke={coordTokens.solid}
						strokeOpacity={0.32}
						strokeDasharray="4 4"
						className={animate && model.currentAct <= 4 ? 'crew-stage-pulse' : undefined}
					/>
					<circle
						cx={54}
						cy={podiumY}
						r={31}
						fill={coordTokens.tint}
						stroke={coordTokens.solid}
						strokeWidth={2}
					/>
					<text
						x={54}
						y={podiumY - 2}
						textAnchor="middle"
						fill={coordTokens.text}
						fontSize={9}
						fontWeight={900}
					>
						MASTER
					</text>
					<text
						x={54}
						y={podiumY + 11}
						textAnchor="middle"
						fill={theme.colors.textDim}
						fontSize={8}
						fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
					>
						THEME
					</text>
				</g>

				{/* Unbraiding Sankey Ribbons, Clickable Persona Clef Badges, Staves & Re-braiding Finale Curves */}
				{visibleStaves.map((p, staveIdx) => {
					const y = laneYById.get(p.id) ?? topPad;
					const tokens = getCrewPersonaTokens(p.personaId ?? p.id, theme, colorBlindMode);
					const share = shareByParticipant.get(p.id);
					const actionCount = share?.count ?? p.actionCount;
					const focused = isParticipantFocused(p.id);
					const ribbonW = Math.min(6.5, 1.8 + actionCount * 0.9);
					const activeEndX = isShipped
						? STAVE_RIGHT_X
						: Math.max(PLOT_LEFT_X, playheadX !== null ? playheadX : PLOT_RIGHT_X);
					const weaveDash = colorBlindMode
						? COLORBLIND_STAVE_DASHES[staveIdx % COLORBLIND_STAVE_DASHES.length]
						: undefined;
					const safeName = truncateSvgLabel(p.displayName, 8);

					return (
						<g key={`stave-${p.id}`} opacity={focused ? 1 : 0.24}>
							{/* Split Prism Unbraiding Cubic-Bezier Sankey Ribbon */}
							<path
								d={`M 85,${podiumY} C 114,${podiumY} 112,${y} 134,${y}`}
								fill="none"
								stroke={tokens.solid}
								strokeWidth={actionCount > 0 ? ribbonW : 1.4}
								strokeOpacity={actionCount > 0 ? 0.78 : 0.28}
							/>

							{/* Left-Margin Clickable Persona Clef Badge */}
							<g
								role="button"
								tabIndex={0}
								aria-label={`Filter by ${sanitizeBoardDisplayText(p.displayName)} (${actionCount} actions)`}
								className="cursor-pointer crew-stage-focusable"
								onClick={() => onSelectParticipant(selectedParticipantId === p.id ? null : p.id)}
								onKeyDown={(e) => {
									if (e.key === 'Enter' || e.key === ' ') {
										e.preventDefault();
										onSelectParticipant(selectedParticipantId === p.id ? null : p.id);
									}
								}}
								onMouseMove={(e) => {
									onHoverParticipant(p.id);
									showTip(e, {
										title: `${sanitizeBoardDisplayText(p.displayName)} (${sanitizeBoardDisplayText(p.subtitle)})`,
										subtitle: `${actionCount} action${actionCount === 1 ? '' : 's'}${share ? ` (${share.pct}%)` : ''}`,
										detail: 'Click clef to filter Transactions & Actions',
										accentColor: tokens.solid,
									});
								}}
								onMouseLeave={() => {
									onHoverParticipant(null);
									onShowTooltip(null);
								}}
								data-testid={`crew-score-clef-${p.id}`}
							>
								<rect
									x={134}
									y={y - 12}
									width={84}
									height={24}
									rx={6}
									fill={actionCount > 0 ? tokens.tint : panel}
									stroke={
										selectedParticipantId === p.id
											? tokens.solid
											: actionCount > 0
												? tokens.border
												: border
									}
									strokeWidth={selectedParticipantId === p.id ? 2 : 1.2}
								/>
								<text x={141} y={y + 3.5} fill={tokens.text} fontSize={8.5} fontWeight={800}>
									{colorBlindMode ? `${tokens.glyphSymbol}${p.mono}` : p.mono}
								</text>
								<text
									x={colorBlindMode ? 166 : 160}
									y={y + 3.5}
									fill={theme.colors.textMain}
									fontSize={8.5}
									fontWeight={600}
								>
									{safeName}
								</text>
								{share && share.pct > 0 && (
									<text
										x={214}
										y={y + 3}
										textAnchor="end"
										fill={theme.colors.textDim}
										fontSize={7.5}
										fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
									>
										{`${share.pct}%`}
									</text>
								)}
							</g>

							{/* Musical Stave Hairline */}
							<line
								x1={STAVE_LEFT_X}
								y1={y}
								x2={STAVE_RIGHT_X}
								y2={y}
								stroke={border}
								strokeWidth={1}
							/>

							{/* Active Colored Ribbon Progress along Stave */}
							{actionCount > 0 && (
								<line
									x1={STAVE_LEFT_X}
									y1={y}
									x2={activeEndX}
									y2={y}
									stroke={tokens.solid}
									strokeWidth={Math.max(2, ribbonW * 0.6)}
									strokeOpacity={0.55}
									strokeDasharray={weaveDash}
								/>
							)}

							{/* Re-braiding Finale Chord Curve */}
							{isShipped && (
								<path
									d={`M ${STAVE_RIGHT_X},${y} C 966,${y} 966,${podiumY} 996,${podiumY}`}
									fill="none"
									stroke={tokens.solid}
									strokeWidth={Math.max(2, ribbonW)}
									strokeOpacity={0.85}
								/>
							)}
						</g>
					);
				})}

				{/* Vertical Handoff Ties Connecting Sender Stave -> Recipient Stave */}
				{visibleBeats.map((beat) => {
					if (beat.stepNumber > currentStepLimit) return null;
					const fromId = getBeatPrimaryParticipantId(beat, fallbackLaneId);
					const toId = beat.toParticipantId ?? fromId;
					const y1 = laneYById.get(fromId);
					const y2 = laneYById.get(toId);
					const x = beatXById.get(beat.id);
					if (x === undefined || y1 === undefined || y2 === undefined || y1 === y2) return null;
					const isPB = beat.phase === 'pushback';
					const tokens = getCrewPersonaTokens(beat.fromPersonaId ?? fromId, theme, colorBlindMode);
					const focused = isParticipantFocused(fromId) || isParticipantFocused(toId);
					return (
						<path
							key={`tie-${beat.id}`}
							d={`M ${x},${y1} C ${x + 16},${(y1 + y2) / 2} ${x + 16},${(y1 + y2) / 2} ${x},${y2}`}
							fill="none"
							stroke={isPB ? errColor : tokens.solid}
							strokeWidth={isPB ? 2.2 : 1.25}
							strokeOpacity={focused ? (isPB ? 0.95 : 0.48) : 0.12}
							strokeDasharray={isPB ? '4 3' : undefined}
						/>
					);
				})}

				{/* Curved Da Capo Repeat Arcs (D.C. REVISE) on Pushback/Revision Rounds */}
				{daCapoArcs.map((arc) => {
					const topY = Math.max(26, Math.min(arc.y1, arc.y2) - 26);
					const midX = Math.round((arc.x1 + arc.x2) / 2);
					return (
						<g key={arc.id} data-testid="crew-score-dc-revise">
							<path
								d={`M ${arc.x1},${arc.y1 - 9} C ${arc.x1 - 18},${topY} ${arc.x2 + 10},${topY} ${arc.x2},${arc.y2 - 9}`}
								fill="none"
								stroke={errColor}
								strokeWidth={2}
								className={animate && arc.isLive ? 'crew-stage-dash' : undefined}
							/>
							<rect
								x={midX - 34}
								y={topY - 7}
								width={68}
								height={15}
								rx={4}
								fill={elevated.background}
								stroke={errColor}
								strokeWidth={1}
							/>
							<text
								x={midX}
								y={topY + 3.5}
								textAnchor="middle"
								fill={errTextOnElevated}
								fontSize={8}
								fontWeight={800}
								fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
							>
								D.C. REVISE
							</text>
						</g>
					);
				})}

				{/* 1:1 Clickable Transaction Noteheads */}
				{visibleBeats.map((beat) => {
					const actorId = getBeatPrimaryParticipantId(beat, fallbackLaneId);
					const x = beatXById.get(beat.id);
					const y = laneYById.get(actorId) ?? laneYById.get(fallbackLaneId) ?? topPad;
					if (x === undefined) return null;

					const tokens = getCrewPersonaTokens(beat.fromPersonaId ?? actorId, theme, colorBlindMode);
					const shape = resolveNoteheadShape(beat);
					const isFuture = beat.stepNumber > currentStepLimit;
					const isCur = beat.id === model.activeBeat?.id;
					const isSelectedBeat = beat.id === activeBeatId;
					const isHovered = beat.id === hoveredBeatId;
					const focused = isParticipantFocused(actorId);
					const op = isFuture ? 0.2 : focused || isHovered || isSelectedBeat ? 1 : 0.22;
					const fillColor =
						shape === 'starburst' ? errColor : shape === 'verified' ? okColor : tokens.solid;
					const dense = visibleBeats.length > 26;
					const showStepLabel =
						!dense || isCur || isHovered || isSelectedBeat || beat.stepNumber % 5 === 0;

					return (
						<g
							key={`note-${beat.id}`}
							role="button"
							tabIndex={0}
							aria-label={`Beat #${beat.stepNumber}: ${sanitizeBoardDisplayText(beat.fromDisplayName)} - ${sanitizeBoardDisplayText(beat.verb)}`}
							className="cursor-pointer crew-stage-focusable"
							opacity={op}
							onClick={() => onSelectBeat(beat.id)}
							onKeyDown={(e) => {
								if (e.key === 'Enter' || e.key === ' ') {
									e.preventDefault();
									onSelectBeat(beat.id);
								}
							}}
							onMouseMove={(e) => {
								onHoverBeat(beat.id);
								showTip(e, {
									title: `#${beat.stepNumber} · ${sanitizeBoardDisplayText(beat.fromDisplayName)}${beat.toDisplayName ? ` -> ${sanitizeBoardDisplayText(beat.toDisplayName)}` : ''}`,
									subtitle: `${sanitizeBoardDisplayText(beat.verb)}${beat.wireTag ? ` · ${sanitizeBoardDisplayText(beat.wireTag)}` : ''}`,
									detail: truncateSvgLabel(beat.detail, 90),
									accentColor: fillColor,
								});
							}}
							onMouseLeave={() => {
								onHoverBeat(null);
								onShowTooltip(null);
							}}
							data-testid={`crew-score-note-${beat.id}`}
							data-note-shape={shape}
							data-beat-step={beat.stepNumber}
						>
							{(isCur || isHovered || isSelectedBeat) && (
								<circle
									cx={x}
									cy={y}
									r={dense ? 10 : 13}
									fill="none"
									stroke={fillColor}
									strokeWidth={1.8}
									className={animate && isCur ? 'crew-stage-pulse' : undefined}
								/>
							)}

							{shape === 'starburst' && (
								<polygon
									points={`${x},${y - 9} ${x + 3},${y - 3} ${x + 9},${y} ${x + 3},${y + 3} ${x},${y + 9} ${x - 3},${y + 3} ${x - 9},${y} ${x - 3},${y - 3}`}
									fill={errColor}
									stroke={bg}
									strokeWidth={1.3}
								/>
							)}

							{shape === 'rect' && (
								<rect
									x={x - (dense ? 5.5 : 7.5)}
									y={y - (dense ? 5 : 6.5)}
									width={dense ? 11 : 15}
									height={dense ? 10 : 13}
									rx={3}
									fill={fillColor}
									stroke={bg}
									strokeWidth={1.4}
								/>
							)}

							{shape === 'diamond' && (
								<polygon
									points={`${x},${y - (dense ? 6.5 : 8)} ${x + (dense ? 6.5 : 8)},${y} ${x},${y + (dense ? 6.5 : 8)} ${x - (dense ? 6.5 : 8)},${y}`}
									fill={fillColor}
									stroke={bg}
									strokeWidth={1.4}
								/>
							)}

							{shape === 'verified' && (
								<g>
									<circle
										cx={x}
										cy={y}
										r={dense ? 6.5 : 8}
										fill={okColor}
										stroke={bg}
										strokeWidth={1.4}
									/>
									<path
										d={`M ${x - 3},${y} L ${x - 0.8},${y + 2.4} L ${x + 3.4},${y - 2.4}`}
										fill="none"
										stroke={checkStrokeOnOk}
										strokeWidth={1.6}
										strokeLinecap="round"
										strokeLinejoin="round"
									/>
								</g>
							)}

							{shape === 'circle' && (
								<circle
									cx={x}
									cy={y}
									r={dense ? 5.5 : 7}
									fill={fillColor}
									stroke={bg}
									strokeWidth={1.4}
								/>
							)}

							{showStepLabel && (
								<text
									x={x}
									y={y + 18}
									textAnchor="middle"
									fill={
										isCur || isHovered || isSelectedBeat
											? theme.colors.textMain
											: theme.colors.textDim
									}
									fontSize={8}
									fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
									fontWeight={isCur || isHovered ? 800 : 500}
								>
									{`#${beat.stepNumber}`}
								</text>
							)}
						</g>
					);
				})}

				{/* Live Synced Playhead Hairline */}
				{playheadX !== null && playheadBeat && (
					<g
						pointerEvents="none"
						data-testid="crew-score-playhead"
						data-playhead-beat-id={playheadBeat.id}
						data-playhead-x={playheadX}
					>
						<line
							x1={playheadX}
							y1={26}
							x2={playheadX}
							y2={doubleBarBottomY + 4}
							stroke={accentColor}
							strokeWidth={1.6}
							strokeDasharray="3 3"
						/>
						<polygon
							points={`${playheadX - 5},26 ${playheadX + 5},26 ${playheadX},33`}
							fill={accentColor}
						/>
					</g>
				)}

				{/* Right-Side Re-braiding Finale Chord Seal */}
				<g
					role="button"
					tabIndex={0}
					aria-label="Finale Chord seal"
					className="cursor-pointer crew-stage-focusable"
					onClick={() => {
						const last = allBeats[allBeats.length - 1];
						if (last) onSelectBeat(last.id);
					}}
					onKeyDown={(e) => {
						if (e.key === 'Enter' || e.key === ' ') {
							e.preventDefault();
							const last = allBeats[allBeats.length - 1];
							if (last) onSelectBeat(last.id);
						}
					}}
					onMouseMove={(e) =>
						showTip(e, {
							title: isShipped ? 'Finale Chord · Shipped' : 'Finale Cadence',
							subtitle: `${currentStepLimit}/${allBeats.length} beats · ${model.verifiedSliceCount}/${model.totalSliceCount} slices verified`,
							detail: model.missionTitle,
							accentColor: finaleTextColor,
						})
					}
					onMouseLeave={() => onShowTooltip(null)}
					data-testid="crew-score-finale"
				>
					<circle
						cx={1028}
						cy={podiumY}
						r={31}
						fill={isShipped ? okTint : panel}
						stroke={isShipped ? okColor : border}
						strokeWidth={isShipped ? 2.4 : 1.3}
						className={animate && isShipped ? 'crew-stage-stamp' : undefined}
					/>
					<text
						x={1028}
						y={podiumY - 2}
						textAnchor="middle"
						fill={finaleTextColor}
						fontSize={9.5}
						fontWeight={900}
					>
						{isShipped ? 'SHIPPED' : 'FINALE'}
					</text>
					<text
						x={1028}
						y={podiumY + 12}
						textAnchor="middle"
						fill={finaleTextColor}
						fontSize={8.5}
						fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
					>
						{`${currentStepLimit}/${allBeats.length}`}
					</text>
				</g>

				{/* Clickable Tacet / Bench (+N) Bottom Rail for > 8 Personas */}
				{hasTacetRail && (
					<g
						role="button"
						tabIndex={0}
						aria-label={
							tacetExpanded
								? 'Collapse standby Tacet personas'
								: `Expand ${tacetParticipants.length} Tacet bench personas`
						}
						className="cursor-pointer crew-stage-focusable"
						onClick={() => setTacetExpanded((prev) => !prev)}
						onKeyDown={(e) => {
							if (e.key === 'Enter' || e.key === ' ') {
								e.preventDefault();
								setTacetExpanded((prev) => !prev);
							}
						}}
						onMouseMove={(e) =>
							showTip(e, {
								title: tacetExpanded
									? 'Collapse Tacet / Bench staves'
									: `Tacet / Bench (+${tacetParticipants.length})`,
								subtitle: 'Click to toggle standby staves',
								detail: tacetParticipants
									.slice(0, 6)
									.map((p) => p.displayName)
									.join(', '),
								accentColor: accentColor,
							})
						}
						onMouseLeave={() => onShowTooltip(null)}
						data-testid="crew-score-tacet-rail"
					>
						<rect
							x={134}
							y={svgHeight - 36}
							width={800}
							height={24}
							rx={6}
							fill={panel}
							stroke={border}
							strokeDasharray="4 3"
						/>
						<text
							x={534}
							y={svgHeight - 20.5}
							textAnchor="middle"
							fill={theme.colors.textDim}
							fontSize={9.5}
							fontWeight={700}
							fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
						>
							{tacetExpanded
								? `Tacet / Bench expanded (showing ${visibleStaves.length} of ${fullModel.allParticipants.length}) - click to collapse`
								: `Tacet / Bench (+${tacetParticipants.length}) - click to expand standby staves`}
						</text>
					</g>
				)}
			</svg>
		</div>
	);
});
