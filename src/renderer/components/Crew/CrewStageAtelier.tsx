/**
 * CrewStageAtelier - Stage 1: The Atelier Drafting Table ("Paper Split & Wax Seal").
 *
 * Declarative React JSX `<svg>` top-down architectural cutting mat (`viewBox="0 0 1080 356"`):
 * - Dot-grid cutting mat + corner registration crop marks + 4 vertical zone guides.
 * - Left mat: uncut Master Brief Sheet (Intake/Huddle with dog-ear corner & annotation pins)
 *   sheared by an animated Drafting T-Square along perforated cut lines into color-banded
 *   die-cut Work Tickets once slices exist.
 * - Center: Parabolic bezier dispatch arcs to Specialist Drafting Desks adapting cleanly
 *   for 1, 2-5, 6-8, and 9+ personas (with compact `+N Bench` folio pill), showing monogram,
 *   roster color rail, status badge, and live ink tick-marks.
 * - Right-center: Verifier Optical Loupe station with animated red-ink pushback return arc.
 * - Far right: Binding Tray stacking verified color-banded signatures + `SHIPPED` seal.
 *
 * Hard invariants:
 * - Declarative React JSX `<svg>` only (zero raw HTML injection).
 * - Zero hardcoded hex colors (strictly `theme.colors.*`, `src/shared/colorContrast.ts`,
 *   `getCrewPersonaTokens`, `getCrewSemanticColor`, and `getElevatedSurfaceColors`).
 * - Motion strictly gated on `animate` (`!paused && !reducedMotion`).
 * - Zero em/en dashes (ASCII `-` only); tabs for indentation.
 */

import type { MouseEvent as ReactMouseEvent } from 'react';
import {
	AA_CONTRAST,
	blendColors,
	readableTextOn,
	transparentize,
} from '../../../shared/colorContrast';
import { getElevatedSurfaceColors } from '../../utils/elevatedSurface';
import { getCrewPersonaTokens, getCrewSemanticColor, sanitizeBoardDisplayText } from './crewTheme';
import type { CrewChoreographyParticipant, CrewChoreographySlice } from './crewChoreography';
import type { CrewStageCanvasProps, CrewStageTooltipContent } from './CrewChoreographyStage';

const VIEWBOX_W = 1080;
const VIEWBOX_H = 356;

function truncateSvgLabel(raw: string, maxChars: number): string {
	const clean = sanitizeBoardDisplayText(raw);
	if (clean.length <= maxChars) return clean;
	return `${clean.slice(0, Math.max(1, maxChars - 3)).trimEnd()}...`;
}

function getSliceBadgeMeta(
	slice: CrewChoreographySlice | null,
	participant: CrewChoreographyParticipant,
	errorColor: string,
	successColor: string,
	accentText: string,
	dimColor: string
): { label: string; color: string } {
	if (slice) {
		switch (slice.status) {
			case 'pushback':
				return {
					label: slice.reviewRounds > 0 ? `REVISE R${slice.reviewRounds + 1}` : 'REVISE',
					color: errorColor,
				};
			case 'revising':
				return { label: 'PATCHED', color: accentText };
			case 'verified':
			case 'shipped':
				return { label: 'VERIFIED', color: successColor };
			case 'in_review':
				return { label: 'IN AUDIT', color: accentText };
			case 'in_flight':
				return { label: 'DRAFTING', color: accentText };
			case 'cut':
			case 'queued':
				return { label: 'QUEUED', color: dimColor };
			default:
				return { label: 'STANDBY', color: dimColor };
		}
	}
	if (participant.statusKind === 'blocked' || participant.statusKind === 'error') {
		return {
			label: sanitizeBoardDisplayText(participant.statusLabel).toUpperCase().slice(0, 9),
			color: errorColor,
		};
	}
	if (participant.statusKind === 'working') {
		return { label: 'DRAFTING', color: accentText };
	}
	if (participant.statusKind === 'verifying') {
		return { label: 'AUDITING', color: accentText };
	}
	if (participant.actionCount > 0) {
		return { label: 'ACTIVE', color: successColor };
	}
	return { label: 'STANDBY', color: dimColor };
}

export function CrewStageAtelier({
	theme,
	colorBlindMode,
	model,
	animate,
	selectedParticipantId,
	hoveredParticipantId,
	onSelectParticipant,
	onHoverParticipant,
	onShowTooltip,
}: CrewStageCanvasProps) {
	const bg = theme.colors.bgMain;
	const paper = blendColors(theme.colors.bgSidebar, theme.colors.bgMain, 0.18);
	const paperStroke = blendColors(theme.colors.border, theme.colors.textDim, 0.25);
	const gridDot = transparentize(theme.colors.textDim, bg, theme.mode === 'light' ? 0.28 : 0.2);
	const elevated = getElevatedSurfaceColors(theme.colors);
	const okColor = getCrewSemanticColor('success', theme, colorBlindMode);
	const errColor = getCrewSemanticColor('error', theme, colorBlindMode);
	const okTint = transparentize(okColor, bg, theme.mode === 'light' ? 0.14 : 0.16);
	const errTint = transparentize(errColor, bg, theme.mode === 'light' ? 0.14 : 0.16);
	const okTextOnBg = readableTextOn(okColor, [bg, paper, okTint], AA_CONTRAST);
	const errTextOnBg = readableTextOn(errColor, [bg, paper, errTint], AA_CONTRAST);
	const errTextOnElevated = readableTextOn(errColor, [elevated.background], AA_CONTRAST);

	const activeBeat = model.activeBeat;
	const isPushbackActive = activeBeat?.phase === 'pushback';
	const isShipped =
		model.currentPhase === 'verified' ||
		(model.slices.length > 0 && model.slices.every((s) => s.status === 'shipped'));

	const isDimmed = (participantId: string | null): boolean => {
		if (!participantId) return false;
		if (selectedParticipantId && selectedParticipantId !== participantId) return true;
		if (hoveredParticipantId && hoveredParticipantId !== participantId) return true;
		return false;
	};

	const bindStationHandlers = (participantId: string | null, tip: CrewStageTooltipContent) => ({
		role: 'button' as const,
		tabIndex: 0,
		'aria-label': `${sanitizeBoardDisplayText(tip.title)}${tip.subtitle ? ` - ${sanitizeBoardDisplayText(tip.subtitle)}` : ''}`,
		className: 'cursor-pointer crew-stage-focusable',
		onClick: () => {
			if (!participantId) return;
			onSelectParticipant(selectedParticipantId === participantId ? null : participantId);
		},
		onKeyDown: (e: React.KeyboardEvent<SVGGElement>) => {
			if (!participantId) return;
			if (e.key === 'Enter' || e.key === ' ') {
				e.preventDefault();
				onSelectParticipant(selectedParticipantId === participantId ? null : participantId);
			}
		},
		onMouseMove: (e: ReactMouseEvent<SVGGElement>) => {
			if (participantId) onHoverParticipant(participantId);
			onShowTooltip(tip, { clientX: e.clientX, clientY: e.clientY });
		},
		onMouseLeave: () => {
			onHoverParticipant(null);
			onShowTooltip(null);
		},
	});

	// Identify Coordinator, Verifier, Huddle specialists, and Drafting Desk specialists
	const coordinator =
		model.allParticipants.find((p) => p.isCoordinator) ??
		model.allParticipants.find((p) => p.personaId === 'headhoncho') ??
		model.participants[0] ??
		null;
	const coordKey = coordinator?.personaId ?? coordinator?.id ?? 'headhoncho';
	const coordTokens = getCrewPersonaTokens(coordKey, theme, colorBlindMode);

	const verifier =
		model.allParticipants.find((p) => p.isVerifier && p.id !== coordinator?.id) ??
		model.allParticipants.find((p) => p.personaId === 'edgelord') ??
		null;
	const verifierKey = verifier?.personaId ?? verifier?.id ?? 'edgelord';
	const verifierTokens = getCrewPersonaTokens(verifierKey, theme, colorBlindMode);

	// Slice owner IDs map
	const sliceByOwnerId = new Map<string, CrewChoreographySlice>();
	for (const sl of model.slices) {
		if (sl.ownerParticipantId) sliceByOwnerId.set(sl.ownerParticipantId, sl);
	}

	// Build Specialist Desks list cleanly for solo, 2-5, 6-8, and 9+
	const huddleParticipants: CrewChoreographyParticipant[] = [];
	const deskParticipants: CrewChoreographyParticipant[] = [];

	if (model.mode === 'solo') {
		if (model.participants[0]) {
			deskParticipants.push(model.participants[0]);
		}
	} else {
		const sliceOwners: CrewChoreographyParticipant[] = [];
		const otherBuilders: CrewChoreographyParticipant[] = [];
		for (const p of model.participants) {
			if (p.id === coordinator?.id) continue;
			if (p.id === verifier?.id && !sliceByOwnerId.has(p.id)) continue;
			if (sliceByOwnerId.has(p.id)) {
				sliceOwners.push(p);
			} else if (
				huddleParticipants.length < 2 &&
				(p.squad.toLowerCase() === 'governance' ||
					p.personaId === 'rainmaker' ||
					p.personaId === 'propellerhead')
			) {
				huddleParticipants.push(p);
			} else {
				otherBuilders.push(p);
			}
		}
		deskParticipants.push(...sliceOwners, ...otherBuilders);
		if (deskParticipants.length === 0 && coordinator) {
			deskParticipants.push(coordinator);
		}
	}

	// Cap desks rendered inside the vertical drafting column (up to 7 desks cleanly; extra fold into Bench pill)
	const MAX_VISIBLE_DESKS = 7;
	const visibleDesks = deskParticipants.slice(0, MAX_VISIBLE_DESKS);
	const extraDeskOverflow = Math.max(0, deskParticipants.length - visibleDesks.length);
	const totalBenchCount = model.overflowCount + extraDeskOverflow;

	// Determine whether the Master Brief has been sheared into tickets
	const hasSliced =
		model.mode !== 'solo' &&
		model.slices.length > 0 &&
		(model.currentAct >= 3 ||
			model.slices.some((sl) => sl.status !== 'unborn') ||
			model.beats.some((b) => b.phase === 'slice' || b.phase === 'handoff'));

	// Compute vertical geometry for Specialist Drafting Desks
	const deskCount = Math.max(1, visibleDesks.length);
	const deskAreaTop = 52;
	const deskAreaBottom = totalBenchCount > 0 ? 304 : 330;
	const deskAreaHeight = deskAreaBottom - deskAreaTop;
	const deskGap = deskCount <= 3 ? 16 : deskCount <= 5 ? 9 : 6;
	const deskHeight = Math.min(
		deskCount === 1 ? 92 : 68,
		Math.max(32, Math.floor((deskAreaHeight - deskGap * (deskCount - 1)) / deskCount))
	);
	const totalDesksBlockH = deskCount * deskHeight + (deskCount - 1) * deskGap;
	const deskStartY = deskAreaTop + Math.max(0, Math.floor((deskAreaHeight - totalDesksBlockH) / 2));

	const deskCenters = new Map<string, number>();
	visibleDesks.forEach((p, idx) => {
		const cy = deskStartY + idx * (deskHeight + deskGap) + deskHeight / 2;
		deskCenters.set(p.id, cy);
	});

	// Identify pushback target desk for Red-Ink Return Arc
	const pushbackBeat =
		activeBeat?.phase === 'pushback'
			? activeBeat
			: ([...model.beats].reverse().find((b) => b.phase === 'pushback') ?? null);
	const pushbackTargetId = pushbackBeat?.toParticipantId ?? visibleDesks[0]?.id ?? null;
	const pushbackTargetY =
		(pushbackTargetId ? deskCenters.get(pushbackTargetId) : undefined) ??
		(visibleDesks[0] ? deskCenters.get(visibleDesks[0].id) : 112) ??
		112;

	// Verified slices for Binding Tray
	const verifiedSlices = model.slices.filter(
		(sl) => sl.status === 'verified' || sl.status === 'shipped'
	);
	const loupeCleared =
		isShipped ||
		model.beats.some((b) => b.phase === 'review' && b.status === 'verified') ||
		(verifiedSlices.length > 0 && verifiedSlices.length === model.slices.length);
	const loupeAuditing =
		!isPushbackActive &&
		!loupeCleared &&
		(model.slices.some((sl) => sl.status === 'in_review') ||
			activeBeat?.phase === 'review' ||
			(verifier !== null && verifier.actionCount > 0));

	const safeMission = truncateSvgLabel(model.missionTitle, 26);
	const safeMissionSub = truncateSvgLabel(model.missionSubtitle, 32);

	// Huddle annotations on uncut Master Brief Sheet
	const huddleBeats = model.beats.filter((b) => b.phase === 'discuss').slice(-2);

	const badgeFillOnOk = readableTextOn(bg, [okColor], AA_CONTRAST);

	return (
		<svg
			viewBox={`0 0 ${VIEWBOX_W} ${VIEWBOX_H}`}
			role="img"
			aria-label="Atelier Drafting Table choreography visualization"
			className="block w-full h-auto select-none"
			data-testid="crew-stage-svg-atelier"
			data-stage-mode={model.mode}
			data-animate={animate ? 'true' : 'false'}
		>
			<title>
				Atelier Drafting Table - Task Slicing, Drafting Desks, Loupe Audit &amp; Binding
			</title>
			<defs>
				<pattern id="crew-atelier-dot-grid" width="24" height="24" patternUnits="userSpaceOnUse">
					<circle cx={2} cy={2} r={1.1} fill={gridDot} />
				</pattern>
				<marker
					id="crew-atelier-arr-ok"
					viewBox="0 0 10 10"
					refX={8}
					refY={5}
					markerWidth={6}
					markerHeight={6}
					orient="auto-start-reverse"
				>
					<path d="M1,1 L9,5 L1,9 Z" fill={okColor} />
				</marker>
				<marker
					id="crew-atelier-arr-err"
					viewBox="0 0 10 10"
					refX={8}
					refY={5}
					markerWidth={6}
					markerHeight={6}
					orient="auto-start-reverse"
				>
					<path d="M1,1 L9,5 L1,9 Z" fill={errColor} />
				</marker>
			</defs>

			{/* Architectural Cutting Mat */}
			<rect x={0} y={0} width={VIEWBOX_W} height={VIEWBOX_H} fill={bg} />
			<rect
				x={14}
				y={14}
				width={1052}
				height={328}
				rx={10}
				fill="url(#crew-atelier-dot-grid)"
				stroke={theme.colors.border}
				strokeWidth={1}
			/>

			{/* Corner Registration Crop Marks */}
			<g stroke={theme.colors.textDim} strokeOpacity={0.45} strokeWidth={1} fill="none">
				<path d="M22,30 L22,22 L30,22 M1050,22 L1058,22 L1058,30 M22,326 L22,334 L30,334 M1050,334 L1058,334 L1058,326" />
			</g>

			{/* 4 Zone Headers */}
			<g
				fill={theme.colors.textDim}
				fontSize={9.5}
				fontWeight={700}
				fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
				letterSpacing="0.06em"
			>
				<text x={34} y={34}>
					MAT 01 · CUTTING &amp; HUDDLE
				</text>
				<text x={486} y={34}>
					SPECIALIST DRAFTING DESKS
				</text>
				<text x={744} y={34}>
					LOUPE AUDIT
				</text>
				<text x={928} y={34}>
					BINDING TRAY
				</text>
			</g>

			{/* Vertical Hairline Zone Guides */}
			<g stroke={theme.colors.border} strokeDasharray="3 5" strokeWidth={1}>
				<line x1={466} y1={44} x2={466} y2={332} />
				<line x1={726} y1={44} x2={726} y2={332} />
				<line x1={908} y1={44} x2={908} y2={332} />
			</g>

			{/* Top Huddle Specialist Cards (e.g. RainMaker & PropellerHead) */}
			{huddleParticipants.map((hp, idx) => {
				const hTokens = getCrewPersonaTokens(hp.personaId ?? hp.id, theme, colorBlindMode);
				const hx = 46 + idx * 170;
				const hy = 52;
				const isSpeaking =
					activeBeat?.fromParticipantId === hp.id || activeBeat?.toParticipantId === hp.id;
				const stamped = hp.actionCount > 0;
				const safeName = truncateSvgLabel(hp.displayName, 14);
				const safeSub = truncateSvgLabel(hp.latestVerb ?? hp.subtitle, 18);

				return (
					<g
						key={`huddle-${hp.id}`}
						opacity={isDimmed(hp.id) ? 0.28 : 1}
						data-testid={`crew-atelier-huddle-${hp.id}`}
						{...bindStationHandlers(hp.id, {
							title: `${sanitizeBoardDisplayText(hp.displayName)} (${sanitizeBoardDisplayText(hp.subtitle)})`,
							subtitle: `${hp.statusLabel} · ${hp.actionCount} action${hp.actionCount === 1 ? '' : 's'}`,
							detail: hp.latestVerb ?? hp.roleSummary,
							accentColor: hTokens.solid,
						})}
					>
						<rect
							x={hx}
							y={hy}
							width={158}
							height={46}
							rx={8}
							fill={isSpeaking ? hTokens.tint : paper}
							stroke={isSpeaking ? hTokens.solid : paperStroke}
							strokeWidth={isSpeaking ? 2 : 1.2}
						/>
						<rect x={hx} y={hy} width={5} height={46} rx={2} fill={hTokens.solid} />
						<text x={hx + 14} y={hy + 19} fill={hTokens.text} fontSize={10.5} fontWeight={800}>
							{colorBlindMode ? `${hTokens.glyphSymbol} ${safeName}` : safeName}
						</text>
						<text x={hx + 14} y={hy + 35} fill={theme.colors.textDim} fontSize={9}>
							{safeSub}
						</text>
						{stamped && (
							<g>
								<rect
									x={hx + 112}
									y={hy + 8}
									width={38}
									height={16}
									rx={4}
									fill={okTint}
									stroke={okColor}
									strokeWidth={1}
								/>
								<text
									x={hx + 131}
									y={hy + 19}
									textAnchor="middle"
									fill={okColor}
									fontSize={8}
									fontWeight={800}
								>
									PASS
								</text>
							</g>
						)}
					</g>
				);
			})}

			{/* Zone 1: Master Brief Sheet OR Sheared Die-Cut Work Tickets + Drafting T-Square */}
			<g
				opacity={isDimmed(coordinator?.id ?? null) ? 0.3 : 1}
				data-testid="crew-atelier-cutting-mat"
				{...bindStationHandlers(coordinator?.id ?? null, {
					title: `${sanitizeBoardDisplayText(coordinator?.displayName ?? 'Coordinator')} · Cutting Mat`,
					subtitle: hasSliced
						? `${model.slices.length} die-cut work ticket${model.slices.length === 1 ? '' : 's'}`
						: 'Master Brief Sheet',
					detail: model.missionTitle,
					accentColor: coordTokens.solid,
				})}
			>
				{!hasSliced ? (
					<g data-testid="crew-atelier-master-brief">
						{/* Uncut Master Brief Sheet with folded dog-ear */}
						<path
							d="M46,124 L250,124 L274,148 L274,302 L46,302 Z"
							fill={paper}
							stroke={model.currentPhase === 'intake' ? coordTokens.solid : paperStroke}
							strokeWidth={model.currentPhase === 'intake' ? 2 : 1.3}
						/>
						<path
							d="M250,124 L250,148 L274,148"
							fill={coordTokens.tint}
							stroke={paperStroke}
							strokeWidth={1.2}
						/>
						<rect x={46} y={124} width={6} height={178} fill={coordTokens.solid} />
						<text
							x={64}
							y={148}
							fill={coordTokens.text}
							fontSize={9.5}
							fontWeight={800}
							fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
						>
							{`MASTER BRIEF · ${colorBlindMode ? `${coordTokens.glyphSymbol} ` : ''}${truncateSvgLabel(coordinator?.displayName ?? 'CREW', 14).toUpperCase()}`}
						</text>
						<text x={64} y={172} fill={theme.colors.textMain} fontSize={13} fontWeight={700}>
							{safeMission}
						</text>
						<text x={64} y={190} fill={theme.colors.textDim} fontSize={10}>
							{safeMissionSub}
						</text>
						<line
							x1={64}
							y1={206}
							x2={256}
							y2={206}
							stroke={theme.colors.border}
							strokeDasharray="3 3"
						/>
						{huddleBeats.length > 0 ? (
							huddleBeats.map((hb, idx) => {
								const hbTokens = getCrewPersonaTokens(
									hb.fromPersonaId ?? hb.fromParticipantId,
									theme,
									colorBlindMode
								);
								return (
									<text
										key={hb.id}
										x={64}
										y={228 + idx * 20}
										fill={hbTokens.text}
										fontSize={9.5}
										fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
									>
										{`✓ ${truncateSvgLabel(`${hb.fromDisplayName}: ${hb.verb}`, 26)}`}
									</text>
								);
							})
						) : (
							<text x={64} y={232} fill={theme.colors.textDim} fontSize={10}>
								{model.mode === 'solo'
									? 'Single-specialist direct drafting flow'
									: 'Collecting scope & threat annotations...'}
							</text>
						)}
						<text x={64} y={282} fill={theme.colors.textDim} fontSize={9.5}>
							{model.beats.length > 0
								? `${model.beats.length} beat${model.beats.length === 1 ? '' : 's'} logged`
								: 'Ready for drafting'}
						</text>

						{/* Live Huddle Annotation Pin on discuss beat */}
						{activeBeat?.phase === 'discuss' && (
							<g className={animate ? 'crew-stage-stamp' : undefined}>
								{(() => {
									const spTokens = getCrewPersonaTokens(
										activeBeat.fromPersonaId ?? activeBeat.fromParticipantId,
										theme,
										colorBlindMode
									);
									return (
										<>
											<line
												x1={274}
												y1={186}
												x2={288}
												y2={186}
												stroke={spTokens.solid}
												strokeWidth={1.4}
											/>
											<rect
												x={288}
												y={162}
												width={166}
												height={48}
												rx={7}
												fill={elevated.background}
												stroke={spTokens.solid}
												strokeWidth={1.5}
											/>
											<text x={298} y={180} fill={spTokens.text} fontSize={9.5} fontWeight={800}>
												{`${colorBlindMode ? `${spTokens.glyphSymbol} ` : ''}${truncateSvgLabel(activeBeat.fromDisplayName, 14)} · Huddle`}
											</text>
											<text x={298} y={197} fill={theme.colors.textMain} fontSize={9.5}>
												{truncateSvgLabel(activeBeat.quote ?? activeBeat.verb, 24)}
											</text>
										</>
									);
								})()}
							</g>
						)}
					</g>
				) : (
					<g data-testid="crew-atelier-sheared-tickets">
						{/* Ghost dashed outline of original master brief */}
						<rect
							x={44}
							y={114}
							width={216}
							height={204}
							rx={4}
							fill="none"
							stroke={theme.colors.border}
							strokeDasharray="4 4"
						/>

						{/* Die-Cut Color-Banded Work Tickets (up to 4 stacked cleanly) */}
						{model.slices.slice(0, 4).map((sl, idx) => {
							const slTokens = getCrewPersonaTokens(
								sl.ownerPersonaId ?? sl.ownerParticipantId ?? sl.id,
								theme,
								colorBlindMode
							);
							const ticketCount = Math.min(4, model.slices.length);
							const tkH = ticketCount <= 3 ? 52 : 42;
							const tkGap = ticketCount <= 3 ? 12 : 7;
							const tkY = 122 + idx * (tkH + tkGap);
							const tkX = 52 + idx * 2;
							const dispatched =
								sl.status !== 'unborn' && sl.status !== 'cut' && sl.status !== 'queued';
							const filesLabel =
								sl.ownedPaths.length > 0
									? sl.ownedPaths
											.slice(0, 2)
											.map((p) => p.split('/').pop() ?? p)
											.join(' · ')
									: sl.label;

							return (
								<g
									key={sl.id}
									opacity={dispatched ? 0.42 : 1}
									data-testid={`crew-atelier-ticket-${sl.id}`}
								>
									<rect
										x={tkX}
										y={tkY}
										width={198}
										height={tkH}
										rx={5}
										fill={paper}
										stroke={slTokens.solid}
										strokeWidth={1.6}
									/>
									<rect x={tkX} y={tkY} width={6} height={tkH} rx={2} fill={slTokens.solid} />
									<text
										x={tkX + 16}
										y={tkY + 19}
										fill={slTokens.text}
										fontSize={10.5}
										fontWeight={800}
									>
										{`${colorBlindMode ? `${slTokens.glyphSymbol} ` : ''}${truncateSvgLabel(`${sl.id} · ${sl.label}`, 20)}`}
									</text>
									<text
										x={tkX + 16}
										y={tkY + (tkH > 46 ? 37 : 33)}
										fill={theme.colors.textDim}
										fontSize={9}
										fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
									>
										{truncateSvgLabel(filesLabel, 24)}
									</text>
									{dispatched && (
										<text
											x={tkX + 162}
											y={tkY + 19}
											fill={theme.colors.textDim}
											fontSize={8.5}
											fontWeight={700}
											fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
										>
											SENT
										</text>
									)}
								</g>
							);
						})}

						{/* Drafting T-Square & Perforated Cut Lines */}
						{(() => {
							const isCuttingNow = model.currentPhase === 'slice';
							const tsTokens = getCrewPersonaTokens('propellerhead', theme, colorBlindMode);
							const tsX = isCuttingNow ? 278 : 262;
							return (
								<g opacity={isCuttingNow ? 1 : 0.48} data-testid="crew-atelier-tsquare">
									<rect
										x={tsX}
										y={110}
										width={12}
										height={212}
										rx={2}
										fill={tsTokens.tint}
										stroke={tsTokens.solid}
										strokeWidth={1.4}
									/>
									<rect x={tsX - 8} y={108} width={28} height={10} rx={2} fill={tsTokens.solid} />
									{isCuttingNow && (
										<>
											<line
												x1={52}
												y1={180}
												x2={tsX}
												y2={180}
												stroke={tsTokens.solid}
												strokeWidth={1.5}
												className={animate ? 'crew-stage-dash' : undefined}
											/>
											<line
												x1={52}
												y1={244}
												x2={tsX}
												y2={244}
												stroke={tsTokens.solid}
												strokeWidth={1.5}
												className={animate ? 'crew-stage-dash' : undefined}
											/>
											<text x={298} y={210} fill={tsTokens.text} fontSize={10} fontWeight={800}>
												T-SQUARE CUT
											</text>
											<text x={298} y={225} fill={theme.colors.textDim} fontSize={9}>
												{`${model.slices.length} disjoint slices`}
											</text>
										</>
									)}
								</g>
							);
						})()}
					</g>
				)}
			</g>

			{/* Parabolic Bezier Dispatch Arcs from Cutting Mat -> Specialist Drafting Desks */}
			{visibleDesks.map((desk, idx) => {
				const slice = sliceByOwnerId.get(desk.id) ?? null;
				const dispatched =
					model.mode === 'solo' ||
					(slice
						? slice.status !== 'unborn' && slice.status !== 'cut'
						: desk.actionCount > 0 || desk.isActive);
				if (!dispatched) return null;

				const dTokens = getCrewPersonaTokens(desk.personaId ?? desk.id, theme, colorBlindMode);
				const y1 = hasSliced ? 148 + Math.min(idx, 3) * 58 : 210;
				const y2 = deskCenters.get(desk.id) ?? 180;
				const isLiveArc =
					(activeBeat?.phase === 'handoff' && activeBeat.toParticipantId === desk.id) ||
					(activeBeat?.fromParticipantId === desk.id && activeBeat.phase === 'execute');
				const pathD = `M 274,${y1} C 356,${y1 - 20} 402,${y2} 484,${y2}`;

				return (
					<g key={`arc-${desk.id}`} opacity={isDimmed(desk.id) ? 0.2 : 1}>
						<path
							d={pathD}
							fill="none"
							stroke={dTokens.solid}
							strokeWidth={isLiveArc ? 2.4 : 1.5}
							strokeOpacity={isLiveArc ? 1 : 0.55}
							className={animate && isLiveArc ? 'crew-stage-dash' : undefined}
						/>
						{isLiveArc && slice && (
							<g transform={`translate(382, ${(y1 + y2) / 2 - 12})`}>
								<rect
									x={-24}
									y={-11}
									width={48}
									height={22}
									rx={4}
									fill={paper}
									stroke={dTokens.solid}
									strokeWidth={1.6}
								/>
								<rect x={-24} y={-11} width={5} height={22} fill={dTokens.solid} />
								<text
									x={3}
									y={3.5}
									textAnchor="middle"
									fill={dTokens.text}
									fontSize={9}
									fontWeight={800}
								>
									{truncateSvgLabel(slice.id, 6)}
								</text>
							</g>
						)}
					</g>
				);
			})}

			{/* Zone 2: Specialist Drafting Desks */}
			{visibleDesks.map((desk, idx) => {
				const dTokens = getCrewPersonaTokens(desk.personaId ?? desk.id, theme, colorBlindMode);
				const slice = sliceByOwnerId.get(desk.id) ?? null;
				const y = deskStartY + idx * (deskHeight + deskGap);
				const isSpeaking =
					activeBeat?.fromParticipantId === desk.id || activeBeat?.toParticipantId === desk.id;
				const isPushbackDesk =
					slice?.status === 'pushback' ||
					(isPushbackActive && activeBeat?.toParticipantId === desk.id);
				const badge = getSliceBadgeMeta(
					slice,
					desk,
					errColor,
					okColor,
					dTokens.text,
					theme.colors.textDim
				);
				const compactDesk = deskHeight < 48;
				const safeName = truncateSvgLabel(desk.displayName, compactDesk ? 13 : 15);
				const safeSub = truncateSvgLabel(
					slice ? `${slice.id} · ${slice.label}` : (desk.latestVerb ?? desk.subtitle),
					20
				);
				const litTicks = Math.min(
					6,
					Math.max(
						desk.actionCount > 0 ? Math.min(6, desk.actionCount) : 0,
						slice && (slice.status === 'verified' || slice.status === 'shipped') ? 6 : 0
					)
				);

				return (
					<g
						key={`desk-${desk.id}`}
						opacity={isDimmed(desk.id) ? 0.25 : 1}
						data-testid={`crew-atelier-desk-${desk.id}`}
						{...bindStationHandlers(desk.id, {
							title: `${sanitizeBoardDisplayText(desk.displayName)} (${sanitizeBoardDisplayText(desk.subtitle)})`,
							subtitle: `${badge.label} · ${desk.actionCount} action${desk.actionCount === 1 ? '' : 's'}`,
							detail: slice
								? `${slice.id} ${slice.label}${slice.ownedPaths.length > 0 ? ` (${slice.ownedPaths.join(', ')})` : ''}`
								: (desk.latestVerb ?? desk.roleSummary),
							accentColor: isPushbackDesk ? errColor : dTokens.solid,
						})}
					>
						<rect
							x={486}
							y={y}
							width={222}
							height={deskHeight}
							rx={8}
							fill={isSpeaking ? dTokens.tint : paper}
							stroke={isPushbackDesk ? errColor : isSpeaking ? dTokens.solid : paperStroke}
							strokeWidth={isSpeaking || isPushbackDesk ? 2.1 : 1.25}
						/>
						<rect x={486} y={y} width={6} height={deskHeight} rx={2} fill={dTokens.solid} />

						{/* Monogram Circle */}
						<circle
							cx={510}
							cy={y + (compactDesk ? deskHeight / 2 : 22)}
							r={compactDesk ? 10 : 12}
							fill={dTokens.tint}
							stroke={dTokens.solid}
							strokeWidth={1.4}
						/>
						<text
							x={510}
							y={y + (compactDesk ? deskHeight / 2 + 3.5 : 25.5)}
							textAnchor="middle"
							fill={dTokens.text}
							fontSize={compactDesk ? 8 : 9}
							fontWeight={800}
						>
							{desk.mono}
						</text>

						{/* Display Name & Slice Sub-label */}
						<text
							x={528}
							y={y + (compactDesk ? 15 : 20)}
							fill={theme.colors.textMain}
							fontSize={compactDesk ? 10.5 : 11.5}
							fontWeight={700}
						>
							{colorBlindMode ? `${dTokens.glyphSymbol} ${safeName}` : safeName}
						</text>
						<text
							x={528}
							y={y + (compactDesk ? 28 : 34)}
							fill={theme.colors.textDim}
							fontSize={compactDesk ? 8.5 : 9}
							fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
						>
							{safeSub}
						</text>

						{/* Status Badge */}
						<rect
							x={634}
							y={y + (compactDesk ? 6 : 9)}
							width={66}
							height={16}
							rx={4}
							fill={bg}
							stroke={badge.color}
							strokeWidth={1}
						/>
						<text
							x={667}
							y={y + (compactDesk ? 17 : 20)}
							textAnchor="middle"
							fill={readableTextOn(badge.color, [bg], AA_CONTRAST)}
							fontSize={8}
							fontWeight={800}
						>
							{badge.label}
						</text>

						{/* Live Ink Tick-Marks for executed actions */}
						{!compactDesk && (
							<g transform={`translate(500, ${y + deskHeight - 16})`}>
								{[0, 1, 2, 3, 4, 5].map((tick) => (
									<rect
										key={tick}
										x={tick * 16}
										y={0}
										width={12}
										height={5.5}
										rx={2}
										fill={tick < litTicks ? dTokens.solid : theme.colors.border}
									/>
								))}
							</g>
						)}
					</g>
				);
			})}

			{/* Compact +N Bench Folio Pill when 9+ personas */}
			{totalBenchCount > 0 && (
				<g
					data-testid="crew-atelier-bench-pill"
					{...bindStationHandlers(null, {
						title: `+${totalBenchCount} Bench / Standby Specialists`,
						subtitle: 'Overflow guardrail active (overview cap <= 9)',
						detail: model.overflowParticipants
							.slice(0, 6)
							.map((p) => p.displayName)
							.join(', '),
						accentColor: theme.colors.accent,
					})}
				>
					<rect
						x={486}
						y={312}
						width={222}
						height={22}
						rx={6}
						fill={theme.colors.bgActivity}
						stroke={theme.colors.border}
						strokeWidth={1}
					/>
					<text
						x={597}
						y={326.5}
						textAnchor="middle"
						fill={theme.colors.textMain}
						fontSize={9.5}
						fontWeight={700}
						fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
					>
						{`+${totalBenchCount} Bench folio`}
					</text>
				</g>
			)}

			{/* Zone 3: Verifier's Optical Loupe Station */}
			<g
				opacity={isDimmed(verifier?.id ?? null) ? 0.28 : 1}
				data-testid="crew-atelier-loupe"
				{...bindStationHandlers(verifier?.id ?? null, {
					title: `${sanitizeBoardDisplayText(verifier?.displayName ?? 'Verifier')} · Optical Loupe`,
					subtitle: isPushbackActive
						? 'Pushback / Changes Requested'
						: loupeCleared
							? 'Verification Gate Passed'
							: loupeAuditing
								? 'Auditing Slice'
								: 'Standing by',
					detail: verifier?.gateStamp ?? verifier?.roleSummary ?? 'Red-team & gate audit',
					accentColor: isPushbackActive ? errColor : loupeCleared ? okColor : verifierTokens.solid,
				})}
			>
				<rect
					x={744}
					y={84}
					width={146}
					height={142}
					rx={10}
					fill={isPushbackActive ? errTint : paper}
					stroke={isPushbackActive ? errColor : loupeCleared ? okColor : verifierTokens.solid}
					strokeWidth={isPushbackActive || activeBeat?.phase === 'review' ? 2.2 : 1.3}
				/>
				<rect x={744} y={84} width={146} height={5} rx={2} fill={verifierTokens.solid} />
				<text
					x={817}
					y={108}
					textAnchor="middle"
					fill={verifierTokens.text}
					fontSize={10.5}
					fontWeight={800}
				>
					{`${colorBlindMode ? `${verifierTokens.glyphSymbol} ` : ''}${truncateSvgLabel(verifier?.displayName ?? 'VERIFIER', 12).toUpperCase()}`}
				</text>
				<text x={817} y={122} textAnchor="middle" fill={theme.colors.textDim} fontSize={9}>
					Optical Loupe
				</text>

				{/* Magnifier Lens & Handle */}
				<circle
					cx={817}
					cy={164}
					r={24}
					fill={isPushbackActive ? errTint : loupeCleared ? okTint : verifierTokens.tint}
					stroke={isPushbackActive ? errColor : loupeCleared ? okColor : verifierTokens.solid}
					strokeWidth={2.2}
					className={
						animate && (isPushbackActive || loupeAuditing) ? 'crew-stage-pulse' : undefined
					}
				/>
				<line
					x1={834}
					y1={181}
					x2={850}
					y2={197}
					stroke={isPushbackActive ? errColor : loupeCleared ? okColor : verifierTokens.solid}
					strokeWidth={4}
					strokeLinecap="round"
				/>
				<text
					x={817}
					y={168}
					textAnchor="middle"
					fill={isPushbackActive ? errTextOnBg : loupeCleared ? okTextOnBg : theme.colors.textMain}
					fontSize={9.5}
					fontWeight={800}
					fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
				>
					{isPushbackActive ? 'BLOCK!' : loupeCleared ? 'PASS' : loupeAuditing ? 'AUDIT' : 'IDLE'}
				</text>
			</g>

			{/* Review Conduit & Animated Red-Ink Pushback Return Arc */}
			{(loupeAuditing || isPushbackActive || loupeCleared) && visibleDesks[0] && (
				<path
					d={`M 708,${pushbackTargetY} C 728,${pushbackTargetY} 728,136 744,136`}
					fill="none"
					stroke={
						getCrewPersonaTokens(
							visibleDesks[0].personaId ?? visibleDesks[0].id,
							theme,
							colorBlindMode
						).solid
					}
					strokeWidth={1.8}
					className={animate && loupeAuditing ? 'crew-stage-dash' : undefined}
				/>
			)}

			{pushbackBeat && (
				<g data-testid="crew-atelier-pushback-arc">
					<path
						d={`M 744,170 C 718,202 664,186 646,${pushbackTargetY + 18}`}
						fill="none"
						stroke={errColor}
						strokeWidth={isPushbackActive ? 2.6 : 1.4}
						strokeOpacity={isPushbackActive ? 1 : 0.45}
						markerEnd="url(#crew-atelier-arr-err)"
						className={animate && isPushbackActive ? 'crew-stage-dash-rev' : undefined}
					/>
					{isPushbackActive && (
						<g className={animate ? 'crew-stage-stamp' : undefined}>
							<rect
								x={654}
								y={146}
								width={116}
								height={22}
								rx={4}
								fill={elevated.background}
								stroke={errColor}
								strokeWidth={1.5}
							/>
							<text
								x={712}
								y={160.5}
								textAnchor="middle"
								fill={errTextOnElevated}
								fontSize={8.5}
								fontWeight={800}
								fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
							>
								RED-INK: PUSHBACK
							</text>
						</g>
					)}
				</g>
			)}

			{/* Verified Routing Lines into Binding Tray */}
			{visibleDesks.map((desk) => {
				const slice = sliceByOwnerId.get(desk.id);
				const verified =
					(slice && (slice.status === 'verified' || slice.status === 'shipped')) ||
					(model.mode === 'solo' && isShipped);
				if (!verified) return null;
				const dy = deskCenters.get(desk.id) ?? 180;
				const dTokens = getCrewPersonaTokens(desk.personaId ?? desk.id, theme, colorBlindMode);
				return (
					<path
						key={`bind-route-${desk.id}`}
						d={`M 708,${dy} C 812,${dy} 868,210 928,196`}
						fill="none"
						stroke={dTokens.solid}
						strokeWidth={1.6}
						strokeOpacity={isDimmed(desk.id) ? 0.16 : 0.65}
					/>
				);
			})}
			{loupeCleared && (
				<path
					d="M 890,152 L 928,152"
					fill="none"
					stroke={okColor}
					strokeWidth={2.2}
					markerEnd="url(#crew-atelier-arr-ok)"
				/>
			)}

			{/* Zone 4: Binding Tray & Embossed SHIPPED Seal */}
			<g
				data-testid="crew-atelier-binding-tray"
				{...bindStationHandlers(coordinator?.id ?? null, {
					title: isShipped ? 'Bound Shipped Volume' : 'Binding Tray',
					subtitle:
						model.slices.length > 0
							? `${verifiedSlices.length}/${model.slices.length} verified signatures`
							: isShipped
								? 'Shipped'
								: 'Collecting verified work',
					detail: model.missionTitle,
					accentColor: isShipped ? okColor : coordTokens.solid,
				})}
			>
				<rect
					x={928}
					y={84}
					width={122}
					height={224}
					rx={10}
					fill={isShipped ? okTint : paper}
					stroke={isShipped ? okColor : paperStroke}
					strokeWidth={isShipped ? 2.2 : 1.3}
				/>
				<text
					x={989}
					y={106}
					textAnchor="middle"
					fill={isShipped ? okTextOnBg : theme.colors.textDim}
					fontSize={9.5}
					fontWeight={800}
					fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
				>
					{isShipped ? 'BOUND VOLUME' : 'BINDING TRAY'}
				</text>

				{/* Stacked Verified Color-Banded Signatures */}
				{verifiedSlices.slice(0, 3).map((sl, idx) => {
					const slTokens = getCrewPersonaTokens(
						sl.ownerPersonaId ?? sl.ownerParticipantId ?? sl.id,
						theme,
						colorBlindMode
					);
					const sy = 120 + idx * 38;
					return (
						<g key={`sig-${sl.id}`}>
							<rect
								x={942}
								y={sy}
								width={94}
								height={32}
								rx={4}
								fill={slTokens.tint}
								stroke={slTokens.solid}
								strokeWidth={1.4}
							/>
							<rect x={942} y={sy} width={5} height={32} rx={2} fill={slTokens.solid} />
							<text
								x={992}
								y={sy + 19.5}
								textAnchor="middle"
								fill={slTokens.text}
								fontSize={9}
								fontWeight={800}
							>
								{truncateSvgLabel(`${sl.id} · ${sl.label}`, 12)}
							</text>
						</g>
					);
				})}

				{isShipped ? (
					<g
						className={animate ? 'crew-stage-stamp' : undefined}
						data-testid="crew-atelier-shipped-seal"
					>
						<circle cx={989} cy={272} r={22} fill={okColor} />
						<circle
							cx={989}
							cy={272}
							r={17}
							fill="none"
							stroke={badgeFillOnOk}
							strokeWidth={1.4}
							strokeDasharray="2 2"
						/>
						<text
							x={989}
							y={270}
							textAnchor="middle"
							fill={badgeFillOnOk}
							fontSize={8.5}
							fontWeight={900}
						>
							SHIPPED
						</text>
						<text
							x={989}
							y={280}
							textAnchor="middle"
							fill={badgeFillOnOk}
							fontSize={7.5}
							fontWeight={800}
						>
							{model.totalVvProduced > 0
								? `+${model.totalVvProduced} VV`
								: `${model.totalActionCount} ACT`}
						</text>
					</g>
				) : (
					<text x={989} y={274} textAnchor="middle" fill={theme.colors.textDim} fontSize={9.5}>
						{model.slices.length > 0
							? `${verifiedSlices.length}/${model.slices.length} signatures`
							: `${model.totalActionCount} actions`}
					</text>
				)}
			</g>
		</svg>
	);
}
