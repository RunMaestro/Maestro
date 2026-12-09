/**
 * CrewStagePneumatic - Stage 2: The Pneumatic Switchboard ("Grand Central & Split-Flap").
 *
 * Declarative React JSX `<svg>` Braun / Dieter Rams industrial dispatch console (`viewBox="0 0 1080 356"`):
 * - Machined console header with working Solari Split-Flap Display showing current state
 *   (`INTAKE`, `HUDDLE`, `SLICING`, `DISPATCH`, `BUILDING`, `PUSHBACK`, `PATCHING`,
 *   `VERIFIED`, `SHIPPED!`).
 * - Intake chute feeding the circular Rotary Coordinator Huddle Drum with perimeter
 *   persona indicator lamps that physically index when slices branch out.
 * - Double-walled translucent curved glass pneumatic tubes carrying color-banded slice
 *   capsules into a vertical Modular Braun Workbay Rack (auto-compacting inactive bays
 *   into slim rack blades when > 6 personas) with power LED bezels, live verb readouts,
 *   and stepped LED progress meters.
 * - Optical Verification Column with a mechanical Diverter Flap that visibly pivots on
 *   pushback/reject to route the capsule along the lower Return Loop Tube back to the
 *   owning worker's bay, plus right-hand Final Shipping Collector with proportional color core.
 *
 * Hard invariants:
 * - Declarative React JSX `<svg>` only (zero raw HTML injection).
 * - Zero hardcoded hex colors (strictly `theme.colors.*`, `src/shared/colorContrast.ts`,
 *   `getCrewPersonaTokens`, and `getCrewSemanticColor`).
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
import { getCrewPersonaTokens, getCrewSemanticColor, sanitizeBoardDisplayText } from './crewTheme';
import type {
	CrewChoreographyModel,
	CrewChoreographyParticipant,
	CrewChoreographySlice,
} from './crewChoreography';
import type { CrewStageCanvasProps, CrewStageTooltipContent } from './CrewChoreographyStage';

const VIEWBOX_W = 1080;
const VIEWBOX_H = 356;

function truncateLabel(raw: string, maxChars: number): string {
	const clean = sanitizeBoardDisplayText(raw);
	if (clean.length <= maxChars) return clean;
	return `${clean.slice(0, Math.max(1, maxChars - 3)).trimEnd()}...`;
}

function resolveSolariFlapWord(model: CrewChoreographyModel): string {
	const active = model.activeBeat;
	if (model.currentPhase === 'verified') return 'SHIPPED!';
	if (model.currentPhase === 'pushback' || active?.phase === 'pushback') return 'PUSHBACK';
	if (model.currentPhase === 'review' || active?.phase === 'review') return 'VERIFIED';
	if (model.currentPhase === 'execute') {
		if (
			active?.status === 'resolved' ||
			model.slices.some((sl) => sl.status === 'revising') ||
			model.pushbackCount > 0
		) {
			return 'PATCHING';
		}
		return 'BUILDING';
	}
	if (model.currentPhase === 'handoff') return 'DISPATCH';
	if (model.currentPhase === 'slice') return 'SLICING';
	if (model.currentPhase === 'discuss') return 'HUDDLE';
	return 'INTAKE';
}

interface ComputedBayLayout {
	participant: CrewChoreographyParticipant;
	slice: CrewChoreographySlice | null;
	y: number;
	height: number;
	centerY: number;
	slim: boolean;
}

export function CrewStagePneumatic({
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
	const panel = theme.colors.bgSidebar;
	const actBg = theme.colors.bgActivity;
	const border = theme.colors.border;
	const tubeWall = blendColors(theme.colors.border, theme.colors.textDim, 0.35);
	const tubeGlass = transparentize(theme.colors.textDim, bg, theme.mode === 'light' ? 0.2 : 0.16);
	const okColor = getCrewSemanticColor('success', theme, colorBlindMode);
	const errColor = getCrewSemanticColor('error', theme, colorBlindMode);
	const accentColor = getCrewSemanticColor('accent', theme, colorBlindMode);
	const okTint = transparentize(okColor, bg, theme.mode === 'light' ? 0.14 : 0.16);
	const okTextOnBg = readableTextOn(okColor, [bg, actBg, okTint], AA_CONTRAST);
	const errTextOnBg = readableTextOn(errColor, [bg, actBg], AA_CONTRAST);

	const activeBeat = model.activeBeat;
	const isDiverting =
		activeBeat?.phase === 'pushback' || model.slices.some((sl) => sl.status === 'pushback');
	const isShipped =
		model.currentPhase === 'verified' ||
		(model.slices.length > 0 && model.slices.every((sl) => sl.status === 'shipped'));
	const gateCleared =
		isShipped ||
		model.beats.some((b) => b.phase === 'review' && b.status === 'verified') ||
		(model.slices.length > 0 &&
			model.slices.every((sl) => sl.status === 'verified' || sl.status === 'shipped'));

	const flapWord = resolveSolariFlapWord(model);
	const flapColor = isDiverting ? errColor : gateCleared ? okColor : accentColor;
	const flapTextColor = readableTextOn(flapColor, [actBg, bg], AA_CONTRAST);

	const isDimmed = (participantId: string | null): boolean => {
		if (!participantId) return false;
		if (selectedParticipantId && selectedParticipantId !== participantId) return true;
		if (hoveredParticipantId && hoveredParticipantId !== participantId) return true;
		return false;
	};

	const bindHandlers = (participantId: string | null, tip: CrewStageTooltipContent) => ({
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

	const coordinator =
		model.allParticipants.find((p) => p.isCoordinator) ??
		model.allParticipants.find((p) => p.personaId === 'headhoncho') ??
		model.participants[0] ??
		null;
	const coordTokens = getCrewPersonaTokens(
		coordinator?.personaId ?? coordinator?.id ?? 'headhoncho',
		theme,
		colorBlindMode
	);

	const verifier =
		model.allParticipants.find((p) => p.isVerifier && p.id !== coordinator?.id) ??
		model.allParticipants.find((p) => p.personaId === 'edgelord') ??
		null;
	const verifierTokens = getCrewPersonaTokens(
		verifier?.personaId ?? verifier?.id ?? 'edgelord',
		theme,
		colorBlindMode
	);

	const sliceByOwnerId = new Map<string, CrewChoreographySlice>();
	for (const sl of model.slices) {
		if (sl.ownerParticipantId) sliceByOwnerId.set(sl.ownerParticipantId, sl);
	}

	// Select Workbay Rack participants
	let rackCandidates: CrewChoreographyParticipant[];
	if (model.mode === 'solo') {
		rackCandidates = model.participants.slice(0, 1);
	} else {
		const sliceOwners = model.participants.filter((p) => sliceByOwnerId.has(p.id));
		const nonGovernance = model.participants.filter(
			(p) =>
				!sliceByOwnerId.has(p.id) &&
				p.id !== coordinator?.id &&
				p.id !== verifier?.id &&
				p.squad.toLowerCase() !== 'governance'
		);
		rackCandidates = [...sliceOwners, ...nonGovernance];
		if (rackCandidates.length === 0) {
			rackCandidates = model.participants.filter(
				(p) => p.id !== coordinator?.id && p.id !== verifier?.id
			);
		}
		if (rackCandidates.length === 0 && model.participants[0]) {
			rackCandidates = [model.participants[0]];
		}
	}

	const MAX_RACK_BAYS = 8;
	const visibleRack = rackCandidates.slice(0, MAX_RACK_BAYS);
	const benchOverflow =
		model.overflowCount + Math.max(0, rackCandidates.length - visibleRack.length);

	// Auto-compact inactive bays when total participants > 6 (Braun slim rack blades)
	const shouldAutoCompact = model.allParticipants.length > 6 || visibleRack.length > 4;
	const rackTop = 76;
	const rackBottom = benchOverflow > 0 ? 276 : 298;
	const rackAvailH = rackBottom - rackTop;
	const bayGap = visibleRack.length <= 3 ? 14 : visibleRack.length <= 5 ? 7 : 4;

	const rawDesiredHeights = visibleRack.map((p) => {
		const isSpotlight =
			p.isActive ||
			activeBeat?.fromParticipantId === p.id ||
			activeBeat?.toParticipantId === p.id ||
			sliceByOwnerId.get(p.id)?.status === 'pushback';
		if (visibleRack.length === 1) return 72;
		if (!shouldAutoCompact) return 54;
		return isSpotlight ? 42 : 24;
	});
	const desiredTotalH =
		rawDesiredHeights.reduce((sum, h) => sum + h, 0) + Math.max(0, visibleRack.length - 1) * bayGap;
	const scaleFactor = desiredTotalH > rackAvailH ? rackAvailH / desiredTotalH : 1;

	const bayLayouts: ComputedBayLayout[] = [];
	const scaledHeights = rawDesiredHeights.map((h) => Math.max(20, Math.floor(h * scaleFactor)));
	const actualTotalH =
		scaledHeights.reduce((sum, h) => sum + h, 0) + Math.max(0, visibleRack.length - 1) * bayGap;
	let cursorY = rackTop + Math.max(0, Math.floor((rackAvailH - actualTotalH) / 2));

	visibleRack.forEach((participant, idx) => {
		const height = scaledHeights[idx];
		bayLayouts.push({
			participant,
			slice: sliceByOwnerId.get(participant.id) ?? null,
			y: cursorY,
			height,
			centerY: cursorY + height / 2,
			slim: height < 36,
		});
		cursorY += height + bayGap;
	});

	// Rotary Huddle Drum rotation indexes physically as phases progress
	const drumAngle =
		model.currentAct >= 3 || model.slices.length > 0
			? 90
			: model.currentPhase === 'discuss'
				? 35
				: 0;

	// Drum perimeter indicator lamps (up to 6 participants)
	const lampParticipants = model.participants.slice(0, 6);

	// Return loop target bay for pushback diversion
	const pushbackBeat =
		activeBeat?.phase === 'pushback'
			? activeBeat
			: ([...model.beats].reverse().find((b) => b.phase === 'pushback') ?? null);
	const returnTargetBay =
		bayLayouts.find((b) => b.participant.id === pushbackBeat?.toParticipantId) ??
		bayLayouts[0] ??
		null;

	// Verified contributors for Proportional Color Core inside Final Shipping Collector
	const verifiedSlices = model.slices.filter(
		(sl) => sl.status === 'verified' || sl.status === 'shipped'
	);
	const coreSegments: Array<{ id: string; color: string; weight: number }> = [];
	if (verifiedSlices.length > 0) {
		for (const sl of verifiedSlices) {
			const ownerKey = sl.ownerPersonaId ?? sl.ownerParticipantId ?? sl.id;
			const share = model.workloadShares.find((w) => w.participantId === sl.ownerParticipantId);
			coreSegments.push({
				id: sl.id,
				color: getCrewPersonaTokens(ownerKey, theme, colorBlindMode).solid,
				weight: Math.max(1, share?.actionCount ?? 1),
			});
		}
	} else if (isShipped && model.workloadShares.length > 0) {
		for (const share of model.workloadShares.slice(0, 4)) {
			coreSegments.push({
				id: share.participantId,
				color: getCrewPersonaTokens(share.personaId ?? share.participantId, theme, colorBlindMode)
					.solid,
				weight: Math.max(1, share.actionCount),
			});
		}
	}
	const totalCoreWeight = coreSegments.reduce((sum, seg) => sum + seg.weight, 0) || 1;
	const textOnErr = readableTextOn(bg, [errColor], AA_CONTRAST);

	// Solari Split-Flap tile positioning (right-aligned inside top header bar)
	const tileW = 20;
	const tileStep = 23;
	const flapStartX = 1040 - flapWord.length * tileStep;

	return (
		<svg
			viewBox={`0 0 ${VIEWBOX_W} ${VIEWBOX_H}`}
			role="img"
			aria-label="Pneumatic Switchboard choreography visualization"
			className="block w-full h-auto select-none"
			data-testid="crew-stage-svg-pneumatic"
			data-stage-mode={model.mode}
			data-animate={animate ? 'true' : 'false'}
		>
			<title>
				Pneumatic Switchboard - Rotary Huddle Drum, Glass Conduits, Workbay Rack &amp; Split-Flap
			</title>

			{/* Machined Braun Console Housing */}
			<rect x={0} y={0} width={VIEWBOX_W} height={VIEWBOX_H} fill={bg} />
			<rect
				x={14}
				y={14}
				width={1052}
				height={328}
				rx={14}
				fill={panel}
				stroke={border}
				strokeWidth={1.5}
			/>

			{/* Top Instrument Rail + Working Solari Split-Flap Display */}
			<rect x={28} y={24} width={1024} height={38} rx={7} fill={bg} stroke={border} />
			<text
				x={44}
				y={47}
				fill={theme.colors.textDim}
				fontSize={10}
				fontWeight={700}
				fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
				letterSpacing="0.08em"
			>
				{`BRAUN · CREW DISPATCH CONSOLE · ${truncateLabel(model.missionTitle, 30).toUpperCase()}`}
			</text>

			{/* Solari Split-Flap Tiles */}
			<g
				transform={`translate(${flapStartX}, 30)`}
				data-testid="crew-pneumatic-splitflap"
				data-flap-word={flapWord}
			>
				{flapWord.split('').map((ch, idx) => (
					<g key={`${idx}-${ch}`} transform={`translate(${idx * tileStep}, 0)`}>
						<rect x={0} y={0} width={tileW} height={26} rx={3} fill={actBg} stroke={border} />
						<line x1={0} y1={13} x2={tileW} y2={13} stroke={bg} strokeWidth={1.2} />
						<text
							x={tileW / 2}
							y={17.5}
							textAnchor="middle"
							fill={flapTextColor}
							fontSize={12}
							fontWeight={900}
							fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
						>
							{ch}
						</text>
					</g>
				))}
			</g>

			{/* Left Zone: Intake Chute + Circular Rotary Coordinator Huddle Drum */}
			<g
				opacity={isDimmed(coordinator?.id ?? null) ? 0.28 : 1}
				data-testid="crew-pneumatic-huddle-drum"
				data-drum-angle={drumAngle}
				{...bindHandlers(coordinator?.id ?? null, {
					title: `${sanitizeBoardDisplayText(coordinator?.displayName ?? 'Coordinator')} · Rotary Huddle Drum`,
					subtitle: `Drum index ${drumAngle} deg · ${model.slices.length > 0 ? `${model.slices.length}-way manifold` : 'Single chute'}`,
					detail: model.missionTitle,
					accentColor: coordTokens.solid,
				})}
			>
				{/* Intake Tube & Task Canister */}
				<rect
					x={28}
					y={174}
					width={68}
					height={28}
					rx={14}
					fill={tubeGlass}
					stroke={tubeWall}
					strokeWidth={1.6}
				/>
				<rect
					x={34}
					y={180}
					width={42}
					height={16}
					rx={8}
					fill={coordTokens.tint}
					stroke={coordTokens.solid}
					strokeWidth={1.5}
				/>
				<text
					x={55}
					y={191}
					textAnchor="middle"
					fill={coordTokens.text}
					fontSize={8.5}
					fontWeight={800}
					fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
				>
					TASK
				</text>

				{/* Circular Rotary Drum */}
				<circle cx={176} cy={188} r={74} fill={bg} stroke={border} strokeWidth={2} />
				<circle
					cx={176}
					cy={188}
					r={62}
					fill={actBg}
					stroke={coordTokens.solid}
					strokeWidth={2}
					strokeDasharray="14 6"
					transform={`rotate(${drumAngle} 176 188)`}
				/>

				{/* Perimeter Persona Indicator Lamps */}
				{lampParticipants.map((lp, idx) => {
					const angleDeg = -135 + idx * (360 / Math.max(4, lampParticipants.length));
					const rad = (angleDeg * Math.PI) / 180;
					const lx = 176 + Math.cos(rad) * 50;
					const ly = 188 + Math.sin(rad) * 50;
					const lt = getCrewPersonaTokens(lp.personaId ?? lp.id, theme, colorBlindMode);
					const lit = lp.actionCount > 0 || lp.isActive;
					const speaking = activeBeat?.fromParticipantId === lp.id;
					const lampText = readableTextOn(bg, [lt.solid], AA_CONTRAST);
					return (
						<g key={`lamp-${lp.id}`}>
							<circle
								cx={lx}
								cy={ly}
								r={8}
								fill={lit ? lt.solid : bg}
								stroke={lt.solid}
								strokeWidth={1.4}
								className={animate && speaking ? 'crew-stage-pulse' : undefined}
							/>
							<text
								x={lx}
								y={ly + 3}
								textAnchor="middle"
								fill={lit ? lampText : lt.text}
								fontSize={7}
								fontWeight={900}
							>
								{lp.mono}
							</text>
						</g>
					);
				})}

				{/* Center Hub */}
				<circle
					cx={176}
					cy={188}
					r={27}
					fill={coordTokens.tint}
					stroke={coordTokens.solid}
					strokeWidth={2}
				/>
				<text
					x={176}
					y={186}
					textAnchor="middle"
					fill={coordTokens.text}
					fontSize={10}
					fontWeight={900}
				>
					HUDDLE
				</text>
				<text
					x={176}
					y={199}
					textAnchor="middle"
					fill={theme.colors.textDim}
					fontSize={8}
					fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
				>
					{model.slices.length > 0
						? `${model.slices.length}-WAY`
						: model.mode === 'solo'
							? 'SOLO'
							: 'LOCKING'}
				</text>
			</g>

			{/* Curved Double-Walled Translucent Glass Pneumatic Conduits (Drum -> Workbays) */}
			{bayLayouts.map((bay) => {
				const bTokens = getCrewPersonaTokens(
					bay.participant.personaId ?? bay.participant.id,
					theme,
					colorBlindMode
				);
				const activeTube =
					model.mode === 'solo' ||
					bay.participant.actionCount > 0 ||
					bay.participant.isActive ||
					(bay.slice !== null && bay.slice.status !== 'unborn' && bay.slice.status !== 'cut');
				const inFlight =
					(activeBeat?.phase === 'handoff' && activeBeat.toParticipantId === bay.participant.id) ||
					(activeBeat?.phase === 'execute' && activeBeat.fromParticipantId === bay.participant.id);
				const pathD = `M 250,188 C 314,188 316,${bay.centerY} 388,${bay.centerY}`;
				const capsuleTextColor = readableTextOn(bg, [bTokens.solid], AA_CONTRAST);

				return (
					<g key={`tube-${bay.participant.id}`} opacity={isDimmed(bay.participant.id) ? 0.2 : 1}>
						<path
							d={pathD}
							fill="none"
							stroke={tubeWall}
							strokeWidth={bay.slim ? 10 : 15}
							strokeLinecap="round"
							strokeOpacity={0.45}
						/>
						<path
							d={pathD}
							fill="none"
							stroke={bg}
							strokeWidth={bay.slim ? 6 : 10}
							strokeLinecap="round"
						/>
						<path
							d={pathD}
							fill="none"
							stroke={activeTube ? bTokens.solid : tubeGlass}
							strokeWidth={inFlight ? 3.5 : 2}
							strokeOpacity={inFlight ? 1 : 0.68}
							className={animate && inFlight ? 'crew-stage-dash' : undefined}
						/>
						{inFlight && (
							<g transform={`translate(318, ${(188 + bay.centerY) / 2})`}>
								<rect
									x={-21}
									y={-9}
									width={42}
									height={18}
									rx={9}
									fill={bTokens.solid}
									stroke={bg}
									strokeWidth={1.5}
								/>
								<text
									x={0}
									y={3.5}
									textAnchor="middle"
									fill={capsuleTextColor}
									fontSize={8.5}
									fontWeight={900}
									fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
								>
									{colorBlindMode
										? `${bTokens.glyphSymbol}${bay.slice?.id ?? bay.participant.mono}`
										: (bay.slice?.id ?? bay.participant.mono)}
								</text>
							</g>
						)}
					</g>
				);
			})}

			{/* Center Modular Braun Workbay Rack */}
			{bayLayouts.map((bay) => {
				const p = bay.participant;
				const bTokens = getCrewPersonaTokens(p.personaId ?? p.id, theme, colorBlindMode);
				const isSpeaking =
					activeBeat?.fromParticipantId === p.id || activeBeat?.toParticipantId === p.id;
				const isBayPushback =
					bay.slice?.status === 'pushback' || (isDiverting && activeBeat?.toParticipantId === p.id);
				const isBayVerified = bay.slice?.status === 'verified' || bay.slice?.status === 'shipped';
				const meterFilled = Math.min(
					6,
					isBayVerified
						? 6
						: p.actionCount > 0
							? Math.max(2, Math.min(6, p.actionCount * 2))
							: p.isActive
								? 2
								: 0
				);
				const verbLabel = truncateLabel(
					isBayPushback ? 'REVISE' : isBayVerified ? 'VERIFIED' : (p.latestVerb ?? p.statusLabel),
					11
				);
				const safeName = truncateLabel(p.displayName, bay.slim ? 14 : 13);

				return (
					<g
						key={`bay-${p.id}`}
						opacity={isDimmed(p.id) ? 0.25 : 1}
						data-testid={`crew-pneumatic-bay-${p.id}`}
						data-bay-compact={bay.slim ? 'true' : 'false'}
						{...bindHandlers(p.id, {
							title: `${sanitizeBoardDisplayText(p.displayName)} Workbay`,
							subtitle: `${bay.slice ? `${bay.slice.id} · ` : ''}${p.statusLabel} (${p.actionCount} actions)`,
							detail: p.latestVerb ?? p.roleSummary,
							accentColor: isBayPushback ? errColor : bTokens.solid,
						})}
					>
						<rect
							x={392}
							y={bay.y}
							width={256}
							height={bay.height}
							rx={bay.slim ? 5 : 8}
							fill={isSpeaking ? bTokens.tint : bg}
							stroke={isBayPushback ? errColor : isSpeaking ? bTokens.solid : border}
							strokeWidth={isSpeaking || isBayPushback ? 2.1 : 1.25}
						/>
						<rect x={392} y={bay.y} width={6} height={bay.height} rx={2} fill={bTokens.solid} />

						{/* Power LED Bezel */}
						<circle
							cx={412}
							cy={bay.slim ? bay.centerY : bay.y + 17}
							r={bay.slim ? 4 : 5}
							fill={meterFilled > 0 ? bTokens.solid : border}
							className={animate && isSpeaking ? 'crew-stage-pulse' : undefined}
						/>

						{/* Persona Name & Slice Tag */}
						<text
							x={424}
							y={bay.slim ? bay.centerY + 3.5 : bay.y + 21}
							fill={theme.colors.textMain}
							fontSize={bay.slim ? 10 : 11.5}
							fontWeight={700}
						>
							{colorBlindMode ? `${bTokens.glyphSymbol} ${safeName}` : safeName}
						</text>

						{bay.slice && (
							<text
								x={534}
								y={bay.slim ? bay.centerY + 3.5 : bay.y + 21}
								fill={bTokens.text}
								fontSize={9.5}
								fontWeight={700}
								fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
							>
								{truncateLabel(bay.slice.id, 4)}
							</text>
						)}

						{/* Live Verb Readout */}
						<rect
							x={564}
							y={bay.slim ? bay.centerY - 8 : bay.y + 8}
							width={76}
							height={bay.slim ? 16 : 18}
							rx={4}
							fill={actBg}
							stroke={isBayPushback ? errColor : border}
						/>
						<text
							x={602}
							y={bay.slim ? bay.centerY + 3 : bay.y + 20}
							textAnchor="middle"
							fill={
								isBayPushback ? errTextOnBg : isBayVerified ? okTextOnBg : theme.colors.textMain
							}
							fontSize={8.5}
							fontWeight={700}
							fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
						>
							{verbLabel}
						</text>

						{/* Stepped LED Progress Meter (expanded bays) */}
						{!bay.slim && (
							<g transform={`translate(408, ${bay.y + bay.height - 15})`}>
								{[0, 1, 2, 3, 4, 5].map((seg) => (
									<rect
										key={seg}
										x={seg * 37}
										y={0}
										width={31}
										height={6.5}
										rx={2}
										fill={seg < meterFilled ? bTokens.solid : actBg}
										stroke={border}
										strokeWidth={0.6}
									/>
								))}
							</g>
						)}
					</g>
				);
			})}

			{/* Compact +N Bench Strip when 9+ personas */}
			{benchOverflow > 0 && (
				<g
					data-testid="crew-pneumatic-bench-pill"
					{...bindHandlers(null, {
						title: `+${benchOverflow} Standby Rack Blades`,
						subtitle: 'Overflow guardrail active',
						detail: model.overflowParticipants
							.slice(0, 6)
							.map((p) => p.displayName)
							.join(', '),
						accentColor: accentColor,
					})}
				>
					<rect x={392} y={282} width={256} height={20} rx={5} fill={actBg} stroke={border} />
					<text
						x={520}
						y={295}
						textAnchor="middle"
						fill={theme.colors.textDim}
						fontSize={9}
						fontWeight={700}
						fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
					>
						{`+${benchOverflow} STANDBY BLADES`}
					</text>
				</g>
			)}

			{/* Exhaust Tubes (Workbays -> Optical Verification Column) */}
			{bayLayouts.map((bay) => {
				const bTokens = getCrewPersonaTokens(
					bay.participant.personaId ?? bay.participant.id,
					theme,
					colorBlindMode
				);
				const sent =
					bay.slice?.status === 'in_review' ||
					bay.slice?.status === 'verified' ||
					bay.slice?.status === 'shipped' ||
					bay.slice?.status === 'pushback' ||
					(model.mode === 'solo' && bay.participant.actionCount > 0);
				const pathD = `M 648,${bay.centerY} L 724,${bay.centerY}`;
				return (
					<g key={`exhaust-${bay.participant.id}`} opacity={isDimmed(bay.participant.id) ? 0.2 : 1}>
						<path d={pathD} fill="none" stroke={tubeWall} strokeWidth={11} strokeOpacity={0.38} />
						<path
							d={pathD}
							fill="none"
							stroke={sent ? bTokens.solid : tubeGlass}
							strokeWidth={sent ? 2.4 : 1.4}
							className={
								animate && activeBeat?.fromParticipantId === bay.participant.id
									? 'crew-stage-dash'
									: undefined
							}
						/>
					</g>
				);
			})}

			{/* Right-Center: Optical Verification Column + Pivoting Mechanical Diverter Flap */}
			<g
				opacity={isDimmed(verifier?.id ?? null) ? 0.28 : 1}
				data-testid="crew-pneumatic-verify-column"
				data-diverter-state={isDiverting ? 'divert' : 'pass'}
				{...bindHandlers(verifier?.id ?? null, {
					title: `${sanitizeBoardDisplayText(verifier?.displayName ?? 'Verifier')} · Optical Verification Gate`,
					subtitle: isDiverting
						? 'Diverter Flap engaged - routing to Return Loop'
						: gateCleared
							? 'All verified gates clear'
							: 'Scanning incoming capsules',
					detail: verifier?.gateStamp ?? 'Fail-closed optical verification',
					accentColor: isDiverting ? errColor : gateCleared ? okColor : verifierTokens.solid,
				})}
			>
				<rect
					x={726}
					y={76}
					width={120}
					height={212}
					rx={10}
					fill={bg}
					stroke={isDiverting ? errColor : gateCleared ? okColor : verifierTokens.solid}
					strokeWidth={isDiverting || activeBeat?.phase === 'review' ? 2.2 : 1.35}
				/>
				<rect x={726} y={76} width={120} height={24} rx={9} fill={verifierTokens.tint} />
				<text
					x={786}
					y={92}
					textAnchor="middle"
					fill={verifierTokens.text}
					fontSize={9.5}
					fontWeight={800}
					fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
				>
					VERIFY GATE
				</text>

				{/* Mechanical Diverter Flap */}
				<line
					x1={786}
					y1={126}
					x2={isDiverting ? 752 : 822}
					y2={isDiverting ? 160 : 126}
					stroke={isDiverting ? errColor : okColor}
					strokeWidth={5}
					strokeLinecap="round"
					data-testid="crew-pneumatic-diverter-flap"
				/>
				<circle cx={786} cy={126} r={5} fill={theme.colors.textMain} />

				<text
					x={786}
					y={180}
					textAnchor="middle"
					fill={isDiverting ? errTextOnBg : gateCleared ? okTextOnBg : theme.colors.textDim}
					fontSize={9.5}
					fontWeight={800}
					fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
				>
					{isDiverting ? 'DIVERT -> R2' : gateCleared ? 'ALL PASS' : 'SCANNING'}
				</text>

				{/* Per-slice verification status readout */}
				{model.slices.slice(0, 4).map((sl, idx) => (
					<text
						key={`vstat-${sl.id}`}
						x={786}
						y={198 + idx * 17}
						textAnchor="middle"
						fill={
							sl.status === 'pushback'
								? errTextOnBg
								: sl.status === 'verified' || sl.status === 'shipped'
									? okTextOnBg
									: theme.colors.textDim
						}
						fontSize={8.5}
						fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
					>
						{`${sl.id}: ${
							sl.status === 'pushback'
								? 'BLOCKED'
								: sl.status === 'verified' || sl.status === 'shipped'
									? 'VERIFIED'
									: sl.status === 'in_review'
										? 'AUDIT'
										: sl.status === 'revising'
											? 'PATCHING'
											: '--'
						}`}
					</text>
				))}
			</g>

			{/* Lower Return Loop Tube (Diverter -> Owning Worker Bay on Pushback!) */}
			{pushbackBeat && returnTargetBay && (
				<g opacity={isDiverting ? 1 : 0.4} data-testid="crew-pneumatic-return-loop">
					<path
						d={`M 756,288 C 756,330 452,330 452,296 L 452,${returnTargetBay.y + returnTargetBay.height}`}
						fill="none"
						stroke={errColor}
						strokeWidth={isDiverting ? 3 : 1.5}
						className={animate && isDiverting ? 'crew-stage-dash-rev' : undefined}
					/>
					{isDiverting && (
						<g transform="translate(604, 314)">
							<rect x={-64} y={-11} width={128} height={22} rx={11} fill={errColor} />
							<text
								x={0}
								y={3.5}
								textAnchor="middle"
								fill={textOnErr}
								fontSize={8.5}
								fontWeight={900}
								fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
							>
								RETURN LOOP: PUSHBACK
							</text>
						</g>
					)}
				</g>
			)}

			{/* Final Shipping Collector + Proportional Color Core (Far Right) */}
			<path
				d="M 846,184 L 908,184"
				fill="none"
				stroke={tubeWall}
				strokeWidth={14}
				strokeOpacity={0.45}
			/>
			<path
				d="M 846,184 L 908,184"
				fill="none"
				stroke={isShipped ? okColor : tubeGlass}
				strokeWidth={isShipped ? 3.2 : 2}
				className={
					animate && (isShipped || activeBeat?.phase === 'review') ? 'crew-stage-dash' : undefined
				}
			/>

			<g
				data-testid="crew-pneumatic-collector"
				{...bindHandlers(coordinator?.id ?? null, {
					title: 'Final Shipping Collector',
					subtitle: isShipped
						? 'Shipped - Proportional Color Core sealed'
						: `${verifiedSlices.length}/${model.slices.length || 1} verified capsules collected`,
					detail:
						model.totalVvProduced > 0
							? `+${model.totalVvProduced} VV produced`
							: `${model.totalActionCount} actions`,
					accentColor: isShipped ? okColor : coordTokens.solid,
				})}
			>
				<rect
					x={910}
					y={96}
					width={132}
					height={176}
					rx={12}
					fill={isShipped ? okTint : bg}
					stroke={isShipped ? okColor : border}
					strokeWidth={isShipped ? 2.2 : 1.4}
				/>
				<text
					x={976}
					y={118}
					textAnchor="middle"
					fill={isShipped ? okTextOnBg : theme.colors.textDim}
					fontSize={9.5}
					fontWeight={800}
					fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
				>
					COLLECTOR
				</text>

				{/* Recessed Proportional Color Core Cylinder */}
				<rect x={936} y={132} width={80} height={92} rx={10} fill={actBg} stroke={border} />
				{(() => {
					const innerTop = 138;
					const innerH = 80;
					const gap = 3;
					const availH = innerH - Math.max(0, coreSegments.length - 1) * gap;
					let segY = innerTop;
					return coreSegments.map((seg) => {
						const h = Math.max(10, Math.round((seg.weight / totalCoreWeight) * availH));
						const clampedH = Math.min(h, innerTop + innerH - segY);
						const y = segY;
						segY += clampedH + gap;
						if (clampedH <= 0) return null;
						return (
							<rect
								key={`core-${seg.id}`}
								x={942}
								y={y}
								width={68}
								height={clampedH}
								rx={4}
								fill={seg.color}
							/>
						);
					});
				})()}

				<text
					x={976}
					y={250}
					textAnchor="middle"
					fill={isShipped ? okTextOnBg : theme.colors.textDim}
					fontSize={10}
					fontWeight={900}
					fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
				>
					{isShipped
						? model.totalVvProduced > 0
							? `SHIPPED · +${model.totalVvProduced} VV`
							: 'SHIPPED'
						: 'COLLECTING'}
				</text>
			</g>
		</svg>
	);
}
