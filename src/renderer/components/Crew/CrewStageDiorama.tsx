/**
 * CrewStageDiorama - Stage 4: The Crew Studio Diorama ("Isometric War-Room & Mosaic Build").
 *
 * Editorial 2.5D isometric architectural cutaway rendered purely with mathematical 2:1
 * projection (`crewIsoGeometry.ts`) inside declarative React JSX `<svg viewBox="0 0 1080 380">`:
 * - Layer 1: 3-terrace cutaway studio floor slab with isometric tile grid + Mezzanine Bench (N > 8).
 * - Layer 2: Orthogonal Manhattan isometric floor guide-rails along studio aisles (zero diagonals).
 * - Layer 3: Single painter's-algorithm depth-sorted pass (`sortByIsoDepth`) over Huddle Table
 *   (Task Monolith -> separated slice cubes), Specialist Desks (mini monitor, clipped desk-top lamp
 *   cone, separate avatar badge, active Work Cube, progress chips), Verifier Inspection Bench,
 *   and Assembly Pedestal (flush stacked color-mosaic monument + `SHIPPED` pennant).
 * - Layer 4: Elevated parabolic Pushback Spark arc rising above the desks (`z + 40`) with an
 *   opaque apex revision badge.
 * - Layer 5: Top-most overlay layer for collision-avoided desk/station nameplates (`>= 18px`
 *   clearance), active floating Action Pill, and Huddle Speech Chip.
 *
 * Hard invariants:
 * - Declarative React JSX `<svg>` only (zero raw HTML injection or string-built SVG).
 * - Zero hardcoded hex colors (strictly `theme.colors.*`, `src/shared/colorContrast.ts`,
 *   `getCrewPersonaTokens`, `getCrewSemanticColor`, and `getElevatedSurfaceColors`).
 * - Motion strictly gated on `animate` (`!paused && !reducedMotion`).
 * - Zero em/en dashes (ASCII `-` only); tabs for indentation.
 */

import {
	useId,
	type KeyboardEvent as ReactKeyboardEvent,
	type MouseEvent as ReactMouseEvent,
} from 'react';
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
import {
	computeDioramaFloorPlan,
	computeMosaicStackPositions,
	DIORAMA_ORIGIN,
	DIORAMA_TILE_H,
	DIORAMA_TILE_W,
	DIORAMA_VIEWBOX_H,
	DIORAMA_VIEWBOX_W,
	isoPrismFaces,
	isoProject,
	routeIsoFloorRail,
	sortByIsoDepth,
	type DioramaDeskPlacement,
	type IsoPrismFaces,
} from './crewIsoGeometry';

interface IsometricCubeColors {
	top: string;
	left: string;
	right: string;
	stroke: string;
}

function truncateSvgLabel(raw: string, maxChars: number): string {
	const clean = sanitizeBoardDisplayText(raw);
	if (clean.length <= maxChars) return clean;
	return `${clean.slice(0, Math.max(1, maxChars - 3)).trimEnd()}...`;
}

/** Derive 3-face matte architectural shading strictly from theme tokens (zero hardcoded hexes). */
function getIsoShading(
	baseColor: string,
	bgMain: string,
	textMain: string,
	border: string,
	isLight: boolean
): IsometricCubeColors {
	const top = isLight
		? blendColors(baseColor, bgMain, 0.14)
		: blendColors(baseColor, textMain, 0.14);
	const left = baseColor;
	const right = isLight
		? blendColors(baseColor, textMain, 0.18)
		: blendColors(baseColor, bgMain, 0.34);
	const stroke = transparentize(border, baseColor, 0.45);
	return { top, left, right, stroke };
}

function renderIsoPrism(
	faces: IsoPrismFaces,
	colors: IsometricCubeColors,
	strokeWidth: number = 0.9,
	key?: string
) {
	return (
		<g key={key}>
			<polygon
				points={faces.left}
				fill={colors.left}
				stroke={colors.stroke}
				strokeWidth={strokeWidth}
				strokeLinejoin="round"
			/>
			<polygon
				points={faces.right}
				fill={colors.right}
				stroke={colors.stroke}
				strokeWidth={strokeWidth}
				strokeLinejoin="round"
			/>
			<polygon
				points={faces.top}
				fill={colors.top}
				stroke={colors.stroke}
				strokeWidth={strokeWidth}
				strokeLinejoin="round"
			/>
		</g>
	);
}

interface DepthPropItem {
	id: string;
	u: number;
	v: number;
	z: number;
	kind: 'huddle' | 'desk' | 'verifier' | 'pedestal';
	desk?: DioramaDeskPlacement;
	participant?: CrewChoreographyParticipant;
}

export function CrewStageDiorama({
	theme,
	colorBlindMode,
	model,
	animate,
	selectedParticipantId,
	hoveredParticipantId,
	hoveredBeatId,
	onSelectParticipant,
	onHoverParticipant,
	onShowTooltip,
}: CrewStageCanvasProps) {
	const rawId = useId();
	const svgIdPrefix = `diorama-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`;

	const isLight = theme.mode === 'light';
	const bg = theme.colors.bgMain;
	const sidebar = theme.colors.bgSidebar;
	const border = theme.colors.border;
	const textMain = theme.colors.textMain;
	const textDim = theme.colors.textDim;
	const elevated = getElevatedSurfaceColors(theme.colors);
	const okColor = getCrewSemanticColor('success', theme, colorBlindMode);
	const errColor = getCrewSemanticColor('error', theme, colorBlindMode);
	const warnColor = getCrewSemanticColor('warning', theme, colorBlindMode);

	// Studio floor matte shades derived strictly from theme tokens
	const floorTop = blendColors(bg, sidebar, isLight ? 0.45 : 0.62);
	const floorLeft = blendColors(sidebar, border, isLight ? 0.35 : 0.25);
	const floorRight = blendColors(bg, border, isLight ? 0.48 : 0.42);
	const floorGridStroke = transparentize(border, floorTop, isLight ? 0.55 : 0.45);
	const floorOutline = blendColors(border, textDim, 0.25);

	// Furniture matte neutral shades
	const furnitureBase = blendColors(sidebar, bg, isLight ? 0.22 : 0.16);
	const railBaseColor = transparentize(border, floorTop, isLight ? 0.72 : 0.62);

	const activeBeat = model.activeBeat;
	const hoveredBeat = hoveredBeatId
		? (model.beats.find((b) => b.id === hoveredBeatId) ?? null)
		: null;
	const focusBeat = hoveredBeat ?? activeBeat;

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
		onKeyDown: (e: ReactKeyboardEvent<SVGGElement>) => {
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

	// Identify Coordinator, Verifier, and Desk Specialists cleanly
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

	// Slice lookup by owner participant ID
	const sliceByOwnerId = new Map<string, CrewChoreographySlice>();
	for (const sl of model.slices) {
		if (sl.ownerParticipantId && !sliceByOwnerId.has(sl.ownerParticipantId)) {
			sliceByOwnerId.set(sl.ownerParticipantId, sl);
		}
	}

	// Build specialist desk candidate list preserving active-first ordering
	const allDeskCandidates: CrewChoreographyParticipant[] = [];
	if (model.mode === 'solo') {
		if (model.participants[0]) {
			allDeskCandidates.push(model.participants[0]);
		}
	} else {
		const sliceOwners: CrewChoreographyParticipant[] = [];
		const otherSpecialists: CrewChoreographyParticipant[] = [];
		for (const p of model.allParticipants) {
			if (p.id === coordinator?.id) continue;
			if (p.id === verifier?.id && !sliceByOwnerId.has(p.id)) continue;
			if (sliceByOwnerId.has(p.id)) {
				sliceOwners.push(p);
			} else {
				otherSpecialists.push(p);
			}
		}
		allDeskCandidates.push(...sliceOwners, ...otherSpecialists);
		if (allDeskCandidates.length === 0 && coordinator) {
			allDeskCandidates.push(coordinator);
		}
	}

	const participantById = new Map<string, CrewChoreographyParticipant>();
	for (const p of model.allParticipants) {
		participantById.set(p.id, p);
	}

	const floorPlan = computeDioramaFloorPlan(
		allDeskCandidates.map((p) => ({
			id: p.id,
			isCoordinator: p.isCoordinator,
			isVerifier: p.isVerifier,
			isActive: p.isActive,
		})),
		DIORAMA_ORIGIN,
		DIORAMA_TILE_W,
		DIORAMA_TILE_H
	);

	const deskByParticipantId = new Map<string, DioramaDeskPlacement>();
	for (const desk of floorPlan.desks) {
		deskByParticipantId.set(desk.participantId, desk);
	}

	const mezzanineParticipants = floorPlan.mezzanineParticipantIds
		.map((id) => participantById.get(id))
		.filter((p): p is CrewChoreographyParticipant => Boolean(p));

	const hasSliced =
		model.mode !== 'solo' &&
		model.slices.length > 0 &&
		(model.currentAct >= 3 ||
			model.slices.some((sl) => sl.status !== 'unborn') ||
			model.beats.some((b) => b.phase === 'slice' || b.phase === 'handoff'));

	const verifiedSlices = model.slices.filter(
		(sl) => sl.status === 'verified' || sl.status === 'shipped'
	);
	const inReviewSlices = model.slices.filter((sl) => sl.status === 'in_review');

	const pushbackBeat =
		activeBeat?.phase === 'pushback'
			? activeBeat
			: hoveredBeat?.phase === 'pushback'
				? hoveredBeat
				: ([...model.beats].reverse().find((b) => b.phase === 'pushback') ?? null);
	const pushbackSlice = model.slices.find((sl) => sl.status === 'pushback') ?? null;
	const showPushbackArc =
		activeBeat?.phase === 'pushback' || hoveredBeat?.phase === 'pushback' || pushbackSlice !== null;

	const pushbackTargetParticipantId =
		pushbackBeat?.toParticipantId ??
		pushbackSlice?.ownerParticipantId ??
		floorPlan.desks[0]?.participantId ??
		null;
	const pushbackTargetDesk =
		(pushbackTargetParticipantId ? deskByParticipantId.get(pushbackTargetParticipantId) : null) ??
		floorPlan.desks[0] ??
		null;

	// Compute flush-stacked mosaic cubes on top of Assembly Pedestal
	const mosaicCubes = computeMosaicStackPositions(
		verifiedSlices.map((sl) => ({
			id: sl.id,
			ownerParticipantId: sl.ownerParticipantId,
			ownerPersonaId: sl.ownerPersonaId,
			label: sl.label,
		})),
		floorPlan.pedestal
	);

	// Build isometric floor grid lines strictly along u and v axes for each slab
	const floorGridLines: Array<{ key: string; x1: number; y1: number; x2: number; y2: number }> = [];
	for (const slab of floorPlan.slabs) {
		const uSteps = Math.floor(slab.du);
		for (let i = 1; i < uSteps; i += 1) {
			const p1 = isoProject(
				slab.u + i,
				slab.v,
				0,
				floorPlan.origin,
				floorPlan.tileW,
				floorPlan.tileH
			);
			const p2 = isoProject(
				slab.u + i,
				slab.v + slab.dv,
				0,
				floorPlan.origin,
				floorPlan.tileW,
				floorPlan.tileH
			);
			floorGridLines.push({
				key: `${slab.id}-u-${i}`,
				x1: p1.x,
				y1: p1.y,
				x2: p2.x,
				y2: p2.y,
			});
		}
		const vSteps = Math.floor(slab.dv);
		for (let j = 1; j < vSteps; j += 1) {
			const p1 = isoProject(
				slab.u,
				slab.v + j,
				0,
				floorPlan.origin,
				floorPlan.tileW,
				floorPlan.tileH
			);
			const p2 = isoProject(
				slab.u + slab.du,
				slab.v + j,
				0,
				floorPlan.origin,
				floorPlan.tileW,
				floorPlan.tileH
			);
			floorGridLines.push({
				key: `${slab.id}-v-${j}`,
				x1: p1.x,
				y1: p1.y,
				x2: p2.x,
				y2: p2.y,
			});
		}
	}

	// Build Layer 2 orthogonal Manhattan floor rails
	interface RailDescriptor {
		id: string;
		pathD: string;
		color: string;
		active: boolean;
		participantId: string | null;
	}

	const rails: RailDescriptor[] = [];
	for (const desk of floorPlan.desks) {
		const p = participantById.get(desk.participantId);
		const pTokens = getCrewPersonaTokens(
			p?.personaId ?? p?.id ?? desk.participantId,
			theme,
			colorBlindMode
		);
		const slice = sliceByOwnerId.get(desk.participantId) ?? null;

		const isInboundActive =
			(focusBeat?.toParticipantId === desk.participantId &&
				(focusBeat.phase === 'handoff' || focusBeat.phase === 'slice')) ||
			(focusBeat?.fromParticipantId === desk.participantId &&
				(focusBeat.phase === 'execute' || focusBeat.phase === 'handoff')) ||
			hoveredParticipantId === desk.participantId ||
			selectedParticipantId === desk.participantId ||
			slice?.status === 'in_flight';

		const inbound = routeIsoFloorRail(
			floorPlan.huddle.railPort,
			desk.railEntry,
			floorPlan.corridorV,
			floorPlan.origin,
			floorPlan.tileW,
			floorPlan.tileH
		);
		rails.push({
			id: `rail-in-${desk.participantId}`,
			pathD: inbound.pathD,
			color: pTokens.solid,
			active: Boolean(isInboundActive),
			participantId: desk.participantId,
		});

		const isOutboundActive =
			slice?.status === 'in_review' ||
			slice?.status === 'verified' ||
			slice?.status === 'shipped' ||
			(focusBeat?.fromParticipantId === desk.participantId && focusBeat.phase === 'review') ||
			hoveredParticipantId === desk.participantId;

		const outbound = routeIsoFloorRail(
			desk.railEntry,
			floorPlan.verifier.railPort,
			floorPlan.corridorV,
			floorPlan.origin,
			floorPlan.tileW,
			floorPlan.tileH
		);
		rails.push({
			id: `rail-out-${desk.participantId}`,
			pathD: outbound.pathD,
			color: slice?.status === 'verified' || slice?.status === 'shipped' ? okColor : pTokens.solid,
			active: Boolean(isOutboundActive),
			participantId: desk.participantId,
		});
	}

	// Rail connecting Verifier Bench -> Assembly Pedestal
	const shipRailRoute = routeIsoFloorRail(
		floorPlan.verifier.railPort,
		floorPlan.pedestal.railPort,
		2.5,
		floorPlan.origin,
		floorPlan.tileW,
		floorPlan.tileH
	);
	const shipRailActive = isShipped || verifiedSlices.length > 0 || focusBeat?.phase === 'verified';
	rails.push({
		id: 'rail-verify-to-ship',
		pathD: shipRailRoute.pathD,
		color: okColor,
		active: shipRailActive,
		participantId: null,
	});

	// Build Layer 3 unified painter's-algorithm sorted 3D studio props
	const unsortedProps: DepthPropItem[] = [
		{
			id: 'prop-huddle',
			u: floorPlan.huddle.u + floorPlan.huddle.du / 2,
			v: floorPlan.huddle.v + floorPlan.huddle.dv / 2,
			z: 0,
			kind: 'huddle',
		},
		{
			id: 'prop-verifier',
			u: floorPlan.verifier.u + floorPlan.verifier.du / 2,
			v: floorPlan.verifier.v + floorPlan.verifier.dv / 2,
			z: 0,
			kind: 'verifier',
		},
		{
			id: 'prop-pedestal',
			u: floorPlan.pedestal.u + floorPlan.pedestal.du / 2,
			v: floorPlan.pedestal.v + floorPlan.pedestal.dv / 2,
			z: 0,
			kind: 'pedestal',
		},
		...floorPlan.desks.map((desk) => ({
			id: `prop-desk-${desk.participantId}`,
			u: desk.u + desk.du / 2,
			v: desk.v + desk.dv / 2,
			z: 0,
			kind: 'desk' as const,
			desk,
			participant: participantById.get(desk.participantId),
		})),
	];
	const sortedProps = sortByIsoDepth(unsortedProps);

	// Determine active floating Action Pill target (Layer 5)
	const activeDeskTarget = (() => {
		const preferredId =
			hoveredParticipantId ??
			selectedParticipantId ??
			focusBeat?.fromParticipantId ??
			focusBeat?.toParticipantId ??
			null;
		if (preferredId && deskByParticipantId.has(preferredId)) {
			return deskByParticipantId.get(preferredId) ?? null;
		}
		const workingDesk = floorPlan.desks.find((d) => {
			const p = participantById.get(d.participantId);
			return p?.statusKind === 'working' || p?.isActive;
		});
		return workingDesk ?? floorPlan.desks[0] ?? null;
	})();

	const activeDeskParticipant = activeDeskTarget
		? (participantById.get(activeDeskTarget.participantId) ?? null)
		: null;
	const activePillVerb = activeDeskParticipant
		? sanitizeBoardDisplayText(
				(focusBeat?.fromParticipantId === activeDeskParticipant.id ? focusBeat.verb : null) ??
					activeDeskParticipant.latestVerb ??
					activeDeskParticipant.statusLabel
			)
		: null;

	// Compute Pushback Spark elevated arc coordinates (Layer 4)
	const pushbackArcGeometry = (() => {
		if (!showPushbackArc || !pushbackTargetDesk) return null;
		const startPt = isoProject(
			floorPlan.verifier.u + floorPlan.verifier.du * 0.5,
			floorPlan.verifier.v + floorPlan.verifier.dv * 0.5,
			floorPlan.verifier.dz + 16,
			floorPlan.origin,
			floorPlan.tileW,
			floorPlan.tileH
		);
		const endPt = isoProject(
			pushbackTargetDesk.u + pushbackTargetDesk.du * 0.5,
			pushbackTargetDesk.v + pushbackTargetDesk.dv * 0.5,
			pushbackTargetDesk.dz + 22,
			floorPlan.origin,
			floorPlan.tileW,
			floorPlan.tileH
		);
		const ctrlX = Math.round((startPt.x + endPt.x) / 2);
		const ctrlY = Math.max(24, Math.round(Math.min(startPt.y, endPt.y) - 56));
		const apexX = Math.round(0.25 * startPt.x + 0.5 * ctrlX + 0.25 * endPt.x);
		const apexY = Math.max(24, Math.round(0.25 * startPt.y + 0.5 * ctrlY + 0.25 * endPt.y));
		const roundNum = (pushbackSlice?.reviewRounds ?? 1) + 1;
		return {
			startPt,
			endPt,
			pathD: `M ${startPt.x} ${startPt.y} Q ${ctrlX} ${ctrlY} ${endPt.x} ${endPt.y}`,
			apexX,
			apexY,
			label: `REVISE R${Math.min(roundNum, 9)}`,
		};
	})();

	// Zone label anchors projected cleanly onto the floor margins
	const westZoneLabel = isoProject(
		0.3,
		12.15,
		0,
		floorPlan.origin,
		floorPlan.tileW,
		floorPlan.tileH
	);
	const eastZoneLabel = isoProject(
		11.6,
		4.15,
		0,
		floorPlan.origin,
		floorPlan.tileW,
		floorPlan.tileH
	);

	const safeMissionShort = truncateSvgLabel(model.missionTitle, 26);

	return (
		<svg
			viewBox={`0 0 ${DIORAMA_VIEWBOX_W} ${DIORAMA_VIEWBOX_H}`}
			role="img"
			aria-label={`Crew Studio Diorama - ${sanitizeBoardDisplayText(model.missionTitle)}`}
			className="block w-full h-auto select-none"
			data-testid="crew-stage-svg-diorama"
			data-stage-mode={model.mode}
			data-diorama-preset={floorPlan.preset}
			data-animate={animate ? 'true' : 'false'}
		>
			<defs>
				{/* Per-desk top-plane clip paths so lamp light pools NEVER bleed outside desk edges */}
				{floorPlan.desks.map((desk) => {
					const isElevated =
						selectedParticipantId === desk.participantId ||
						hoveredParticipantId === desk.participantId;
					const deskZ = isElevated ? 2 : 0;
					const faces = isoPrismFaces(
						desk.u,
						desk.v,
						deskZ,
						desk.du,
						desk.dv,
						desk.dz,
						floorPlan.origin,
						floorPlan.tileW,
						floorPlan.tileH
					);
					return (
						<clipPath
							key={`clip-${desk.participantId}`}
							id={`${svgIdPrefix}-desk-clip-${desk.slotIndex}`}
						>
							<polygon points={faces.top} />
						</clipPath>
					);
				})}
			</defs>

			{/* Backdrop */}
			<rect x={0} y={0} width={DIORAMA_VIEWBOX_W} height={DIORAMA_VIEWBOX_H} fill={bg} />

			{/* ================================================================ */}
			{/* LAYER 1: Studio Cutaway Floor, Isometric Tile Grid & Mezzanine   */}
			{/* ================================================================ */}
			<g data-testid="crew-diorama-layer-floor">
				{/* Architectural Studio Floor Cutaway Slabs (drawn back-to-front) */}
				{sortByIsoDepth(
					floorPlan.slabs.map((s) => ({
						...s,
						u: s.u + s.du / 2,
						v: s.v + s.dv / 2,
						raw: s,
					}))
				).map(({ raw }) => {
					const faces = isoPrismFaces(
						raw.u,
						raw.v,
						-raw.dz,
						raw.du,
						raw.dv,
						raw.dz,
						floorPlan.origin,
						floorPlan.tileW,
						floorPlan.tileH
					);
					return (
						<g key={raw.id}>
							<polygon
								points={faces.left}
								fill={floorLeft}
								stroke={floorOutline}
								strokeWidth={0.9}
								strokeLinejoin="round"
							/>
							<polygon
								points={faces.right}
								fill={floorRight}
								stroke={floorOutline}
								strokeWidth={0.9}
								strokeLinejoin="round"
							/>
							<polygon
								points={faces.top}
								fill={floorTop}
								stroke={floorOutline}
								strokeWidth={1}
								strokeLinejoin="round"
							/>
						</g>
					);
				})}

				{/* Crisp 2:1 Isometric Tile Grid Hairlines */}
				<g opacity={0.55}>
					{floorGridLines.map((line) => (
						<line
							key={line.key}
							x1={line.x1}
							y1={line.y1}
							x2={line.x2}
							y2={line.y2}
							stroke={floorGridStroke}
							strokeWidth={0.75}
						/>
					))}
				</g>

				{/* Subtle architectural floor wing etchings */}
				<text
					x={westZoneLabel.x + 12}
					y={westZoneLabel.y + 4}
					fill={textDim}
					fontSize={8.5}
					fontWeight={700}
					letterSpacing="0.08em"
					fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
					opacity={0.72}
				>
					HUDDLE PLAZA
				</text>
				<text
					x={eastZoneLabel.x - 16}
					y={eastZoneLabel.y + 4}
					textAnchor="end"
					fill={textDim}
					fontSize={8.5}
					fontWeight={700}
					letterSpacing="0.08em"
					fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
					opacity={0.72}
				>
					VERIFY &amp; SHIP TERRACE
				</text>

				{/* Upper-Left Architectural Header / Mission Tag (only when Mezzanine is absent) */}
				{mezzanineParticipants.length === 0 && (
					<g>
						<rect
							x={18}
							y={14}
							width={254}
							height={26}
							rx={6}
							fill={sidebar}
							stroke={border}
							strokeWidth={1}
						/>
						<circle cx={31} cy={27} r={4} fill={isShipped ? okColor : coordTokens.solid} />
						<text
							x={42}
							y={30.5}
							fill={textMain}
							fontSize={10}
							fontWeight={600}
							fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
						>
							{safeMissionShort}
						</text>
					</g>
				)}

				{/* Mezzanine Bench Row (N > 8 overflow personas cleanly isolated at top-left) */}
				{mezzanineParticipants.length > 0 && (
					<g data-testid="crew-diorama-mezzanine">
						<rect
							x={18}
							y={12}
							width={Math.min(430, 108 + Math.min(mezzanineParticipants.length, 4) * 76)}
							height={32}
							rx={7}
							fill={elevated.background}
							stroke={elevated.border}
							strokeWidth={1}
						/>
						<text
							x={28}
							y={31}
							fill={textDim}
							fontSize={9}
							fontWeight={700}
							fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
						>
							{`MEZZANINE +${mezzanineParticipants.length}`}
						</text>
						{mezzanineParticipants.slice(0, 4).map((p, idx) => {
							const pTokens = getCrewPersonaTokens(p.personaId ?? p.id, theme, colorBlindMode);
							const chipX = 116 + idx * 74;
							const chipSelected = selectedParticipantId === p.id;
							return (
								<g
									key={p.id}
									data-testid={`crew-diorama-mezzanine-${p.id}`}
									{...bindStationHandlers(p.id, {
										title: p.displayName,
										subtitle: `Mezzanine standby - ${p.actionCount} actions`,
										detail: p.latestVerb ?? p.statusLabel,
										accentColor: pTokens.solid,
									})}
								>
									<rect
										x={chipX}
										y={18}
										width={68}
										height={20}
										rx={4}
										fill={chipSelected ? pTokens.tint : bg}
										stroke={chipSelected ? pTokens.solid : pTokens.border}
										strokeWidth={chipSelected ? 1.4 : 1}
									/>
									<rect x={chipX} y={18} width={3} height={20} rx={1} fill={pTokens.solid} />
									<text
										x={chipX + 8}
										y={31}
										fill={textMain}
										fontSize={8.5}
										fontWeight={600}
										fontFamily="ui-sans-serif, system-ui, sans-serif"
									>
										{truncateSvgLabel(
											colorBlindMode ? `${pTokens.glyphSymbol} ${p.mono}` : p.displayName,
											9
										)}
									</text>
								</g>
							);
						})}
					</g>
				)}
			</g>

			{/* ================================================================ */}
			{/* LAYER 2: Orthogonal Manhattan Isometric Floor Guide-Rails        */}
			{/* ================================================================ */}
			<g data-testid="crew-diorama-layer-rails">
				{/* Inactive recessed rails first */}
				{rails
					.filter((r) => !r.active)
					.map((rail) => (
						<path
							key={rail.id}
							d={rail.pathD}
							fill="none"
							stroke={railBaseColor}
							strokeWidth={2}
							strokeLinecap="round"
							strokeLinejoin="round"
							opacity={0.75}
							data-testid={`crew-diorama-rail-${rail.id}`}
						/>
					))}

				{/* Highlighted active handoff rails on top */}
				{rails
					.filter((r) => r.active)
					.map((rail) => {
						const dimmed = rail.participantId ? isDimmed(rail.participantId) : false;
						return (
							<g key={rail.id} opacity={dimmed ? 0.25 : 1}>
								<path
									d={rail.pathD}
									fill="none"
									stroke={transparentize(rail.color, floorTop, 0.32)}
									strokeWidth={4.2}
									strokeLinecap="round"
									strokeLinejoin="round"
								/>
								<path
									d={rail.pathD}
									fill="none"
									stroke={rail.color}
									strokeWidth={2.2}
									strokeLinecap="round"
									strokeLinejoin="round"
									strokeDasharray={animate ? '6 5' : undefined}
									className={animate ? 'crew-stage-dash' : undefined}
									data-testid={`crew-diorama-rail-${rail.id}`}
									data-rail-active="true"
								/>
							</g>
						);
					})}
			</g>

			{/* ================================================================ */}
			{/* LAYER 3: Single Painter's-Sorted 3D Studio Props                 */}
			{/* ================================================================ */}
			<g data-testid="crew-diorama-layer-props">
				{sortedProps.map((prop) => {
					// --- 3A: Central Huddle Table & Monolith / Slice Cubes ---
					if (prop.kind === 'huddle') {
						const h = floorPlan.huddle;
						const tableFaces = isoPrismFaces(
							h.u,
							h.v,
							0,
							h.du,
							h.dv,
							h.dz,
							floorPlan.origin,
							floorPlan.tileW,
							floorPlan.tileH
						);
						const dimmed = coordinator ? isDimmed(coordinator.id) : false;
						const huddleShading = getIsoShading(
							blendColors(sidebar, coordTokens.solid, isLight ? 0.14 : 0.18),
							bg,
							textMain,
							coordTokens.border,
							isLight
						);

						// Unborn / cut / queued slices shown cleanly floating above table during fracture
						const tableSlices = model.slices.filter(
							(sl) => sl.status === 'unborn' || sl.status === 'cut' || sl.status === 'queued'
						);
						const monolithFaces = isoPrismFaces(
							h.u + 0.34,
							h.v + 0.32,
							h.dz,
							0.82,
							0.78,
							24,
							floorPlan.origin,
							floorPlan.tileW,
							floorPlan.tileH
						);
						const monolithShading = getIsoShading(
							blendColors(coordTokens.solid, sidebar, 0.5),
							bg,
							textMain,
							coordTokens.solid,
							isLight
						);

						return (
							<g
								key={prop.id}
								opacity={dimmed ? 0.35 : 1}
								data-testid="crew-diorama-huddle-table"
								{...bindStationHandlers(coordinator?.id ?? null, {
									title: coordinator?.displayName ?? 'Huddle Table',
									subtitle: `Coordinator - ${model.slices.length} slices`,
									detail: sanitizeBoardDisplayText(model.missionTitle),
									accentColor: coordTokens.solid,
								})}
							>
								{renderIsoPrism(tableFaces, huddleShading, 1.1)}

								{/* Subtle registration diamond inlaid on the Huddle Table top */}
								<polygon
									points={
										isoPrismFaces(
											h.u + 0.18,
											h.v + 0.18,
											h.dz,
											h.du - 0.36,
											h.dv - 0.36,
											0,
											floorPlan.origin,
											floorPlan.tileW,
											floorPlan.tileH
										).top
									}
									fill="none"
									stroke={coordTokens.border}
									strokeWidth={0.9}
									strokeDasharray="3 2"
								/>

								{/* Pre-fracture Raw Task Monolith vs Separated Floating Slice Cubes */}
								{!hasSliced ? (
									<g data-testid="crew-diorama-task-monolith">
										{renderIsoPrism(monolithFaces, monolithShading, 1)}
										{/* Crisp geometric fault-line across top face */}
										<line
											x1={monolithFaces.topPoints[0].x + 6}
											y1={monolithFaces.topPoints[0].y + 4}
											x2={monolithFaces.topPoints[2].x - 6}
											y2={monolithFaces.topPoints[2].y - 4}
											stroke={coordTokens.text}
											strokeWidth={0.9}
											strokeDasharray="3 2"
											opacity={0.65}
										/>
									</g>
								) : tableSlices.length > 0 ? (
									<g data-testid="crew-diorama-fractured-cubes">
										{tableSlices.slice(0, 3).map((sl, sIdx) => {
											const slTokens = getCrewPersonaTokens(
												sl.ownerPersonaId ?? sl.ownerParticipantId ?? 'headhoncho',
												theme,
												colorBlindMode
											);
											const offsetU = sIdx === 0 ? 0.15 : sIdx === 1 ? 0.78 : 0.45;
											const offsetV = sIdx === 0 ? 0.2 : sIdx === 1 ? 0.22 : 0.76;
											const cubeFaces = isoPrismFaces(
												h.u + offsetU,
												h.v + offsetV,
												h.dz + 6,
												0.4,
												0.4,
												13,
												floorPlan.origin,
												floorPlan.tileW,
												floorPlan.tileH
											);
											const cubeShading = getIsoShading(
												slTokens.solid,
												bg,
												textMain,
												border,
												isLight
											);
											return (
												<g key={sl.id}>
													{renderIsoPrism(cubeFaces, cubeShading, 0.8)}
													{colorBlindMode && (
														<text
															x={cubeFaces.topCenter.x}
															y={cubeFaces.topCenter.y + 3}
															textAnchor="middle"
															fill={readableTextOn(textMain, [cubeShading.top], AA_CONTRAST)}
															fontSize={8}
															fontWeight={700}
														>
															{slTokens.glyphSymbol}
														</text>
													)}
												</g>
											);
										})}
									</g>
								) : (
									/* Post-dispatch coordinator badge puck */
									<circle
										cx={tableFaces.topCenter.x}
										cy={tableFaces.topCenter.y}
										r={7}
										fill={coordTokens.tint}
										stroke={coordTokens.solid}
										strokeWidth={1.3}
									/>
								)}
							</g>
						);
					}

					// --- 3B: Verifier Inspection Bench ---
					if (prop.kind === 'verifier') {
						const v = floorPlan.verifier;
						const benchFaces = isoPrismFaces(
							v.u,
							v.v,
							0,
							v.du,
							v.dv,
							v.dz,
							floorPlan.origin,
							floorPlan.tileW,
							floorPlan.tileH
						);
						const dimmed = verifier ? isDimmed(verifier.id) : false;
						const haloColor = showPushbackArc
							? errColor
							: isShipped || (verifiedSlices.length > 0 && inReviewSlices.length === 0)
								? okColor
								: verifierTokens.solid;
						const benchShading = getIsoShading(
							blendColors(sidebar, haloColor, isLight ? 0.14 : 0.2),
							bg,
							textMain,
							haloColor,
							isLight
						);
						const reviewSlice = inReviewSlices[0] ?? null;
						const reviewCubeTokens = reviewSlice
							? getCrewPersonaTokens(
									reviewSlice.ownerPersonaId ?? reviewSlice.ownerParticipantId ?? verifierKey,
									theme,
									colorBlindMode
								)
							: null;
						const reviewCubeFaces = reviewSlice
							? isoPrismFaces(
									v.u + 0.44,
									v.v + 0.4,
									v.dz,
									0.42,
									0.42,
									14,
									floorPlan.origin,
									floorPlan.tileW,
									floorPlan.tileH
								)
							: null;

						return (
							<g
								key={prop.id}
								opacity={dimmed ? 0.35 : 1}
								data-testid="crew-diorama-verifier-bench"
								{...bindStationHandlers(verifier?.id ?? null, {
									title: verifier?.displayName ?? 'Verification Bench',
									subtitle: showPushbackArc
										? 'Pushback - changes requested'
										: inReviewSlices.length > 0
											? `Auditing ${inReviewSlices.length} slice(s)`
											: `${verifiedSlices.length}/${model.slices.length || 1} verified`,
									detail: verifier?.gateStamp ?? 'Fail-closed verification gate',
									accentColor: haloColor,
								})}
							>
								{renderIsoPrism(benchFaces, benchShading, 1.1)}

								{/* Crisp geometric inspection halo on top surface */}
								<ellipse
									cx={benchFaces.topCenter.x}
									cy={benchFaces.topCenter.y}
									rx={17}
									ry={8.5}
									fill={transparentize(haloColor, benchShading.top, 0.2)}
									stroke={haloColor}
									strokeWidth={1.4}
									strokeDasharray={inReviewSlices.length > 0 ? '4 2' : undefined}
									className={
										animate && (inReviewSlices.length > 0 || showPushbackArc)
											? 'crew-stage-pulse'
											: undefined
									}
								/>

								{/* Cube currently under inspection */}
								{reviewCubeFaces && reviewCubeTokens && (
									<g data-testid="crew-diorama-review-cube">
										{renderIsoPrism(
											reviewCubeFaces,
											getIsoShading(reviewCubeTokens.solid, bg, textMain, border, isLight),
											0.85
										)}
									</g>
								)}
							</g>
						);
					}

					// --- 3C: Assembly Pedestal & Flush Color-Mosaic Monument ---
					if (prop.kind === 'pedestal') {
						const ped = floorPlan.pedestal;
						const pedFaces = isoPrismFaces(
							ped.u,
							ped.v,
							0,
							ped.du,
							ped.dv,
							ped.dz,
							floorPlan.origin,
							floorPlan.tileW,
							floorPlan.tileH
						);
						const pedShading = getIsoShading(
							blendColors(sidebar, isShipped ? okColor : border, isLight ? 0.16 : 0.22),
							bg,
							textMain,
							isShipped ? okColor : border,
							isLight
						);
						const highestZ =
							mosaicCubes.length > 0 ? Math.max(...mosaicCubes.map((c) => c.z + c.dz)) : ped.dz;
						const pennantBase = isoProject(
							ped.u + ped.du / 2,
							ped.v + ped.dv / 2,
							highestZ,
							floorPlan.origin,
							floorPlan.tileW,
							floorPlan.tileH
						);

						return (
							<g
								key={prop.id}
								data-testid="crew-diorama-pedestal"
								onMouseMove={(e) =>
									onShowTooltip(
										{
											title: isShipped ? 'Shipped Mosaic Monument' : 'Assembly Pedestal',
											subtitle: `${verifiedSlices.length} of ${Math.max(1, model.slices.length)} verified blocks assembled`,
											detail:
												model.totalVvProduced > 0
													? `Verified velocity: +${model.totalVvProduced} VV`
													: undefined,
											accentColor: okColor,
										},
										{ clientX: e.clientX, clientY: e.clientY }
									)
								}
								onMouseLeave={() => onShowTooltip(null)}
							>
								{renderIsoPrism(pedFaces, pedShading, 1.1)}

								{/* Empty pedestal alignment guide before verified slices arrive */}
								{mosaicCubes.length === 0 && (
									<polygon
										points={
											isoPrismFaces(
												ped.u + 0.3,
												ped.v + 0.3,
												ped.dz,
												ped.du - 0.6,
												ped.dv - 0.6,
												0,
												floorPlan.origin,
												floorPlan.tileW,
												floorPlan.tileH
											).top
										}
										fill="none"
										stroke={border}
										strokeWidth={1}
										strokeDasharray="3 2"
									/>
								)}

								{/* Flush-stacked color-mosaic monument cubes (back-to-front, bottom-to-top) */}
								{mosaicCubes.map((cube) => {
									const cTokens = getCrewPersonaTokens(
										cube.ownerPersonaId ?? cube.ownerParticipantId ?? 'headhoncho',
										theme,
										colorBlindMode
									);
									const cFaces = isoPrismFaces(
										cube.u,
										cube.v,
										cube.z,
										cube.du,
										cube.dv,
										cube.dz,
										floorPlan.origin,
										floorPlan.tileW,
										floorPlan.tileH
									);
									const cShading = getIsoShading(cTokens.solid, bg, textMain, border, isLight);
									return (
										<g
											key={cube.sliceId}
											data-testid={`crew-diorama-mosaic-cube-${cube.sliceId}`}
											data-cube-tier={cube.tier}
										>
											{renderIsoPrism(cFaces, cShading, 0.85)}
											{colorBlindMode && (
												<text
													x={cFaces.topCenter.x}
													y={cFaces.topCenter.y + 3}
													textAnchor="middle"
													fill={readableTextOn(textMain, [cShading.top], AA_CONTRAST)}
													fontSize={8}
													fontWeight={700}
												>
													{cTokens.glyphSymbol}
												</text>
											)}
										</g>
									);
								})}

								{/* SHIPPED Pennant crowning the assembled monument */}
								{isShipped && (
									<g
										className={animate ? 'crew-stage-stamp' : undefined}
										data-testid="crew-diorama-shipped-pennant"
									>
										<line
											x1={pennantBase.x}
											y1={pennantBase.y}
											x2={pennantBase.x}
											y2={Math.max(18, pennantBase.y - 30)}
											stroke={okColor}
											strokeWidth={1.8}
											strokeLinecap="round"
										/>
										<rect
											x={Math.min(DIORAMA_VIEWBOX_W - 86, pennantBase.x - 2)}
											y={Math.max(14, pennantBase.y - 34)}
											width={74}
											height={17}
											rx={4}
											fill={okColor}
										/>
										<text
											x={Math.min(DIORAMA_VIEWBOX_W - 86, pennantBase.x - 2) + 37}
											y={Math.max(14, pennantBase.y - 34) + 11.5}
											textAnchor="middle"
											fill={readableTextOn(bg, [okColor], AA_CONTRAST)}
											fontSize={8.5}
											fontWeight={800}
											fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
										>
											SHIPPED
										</text>
									</g>
								)}
							</g>
						);
					}

					// --- 3D: Specialist Studio Desk ---
					const desk = prop.desk;
					const participant = prop.participant;
					if (!desk || !participant) return null;

					const pTokens = getCrewPersonaTokens(
						participant.personaId ?? participant.id,
						theme,
						colorBlindMode
					);
					const slice = sliceByOwnerId.get(participant.id) ?? null;
					const isSelected = selectedParticipantId === participant.id;
					const isHovered = hoveredParticipantId === participant.id;
					const isSpeaking =
						focusBeat?.fromParticipantId === participant.id ||
						focusBeat?.toParticipantId === participant.id;
					const isLit =
						isSelected ||
						isHovered ||
						isSpeaking ||
						participant.statusKind === 'working' ||
						slice?.status === 'in_flight' ||
						slice?.status === 'revising';
					const dimmed = isDimmed(participant.id);

					const deskZ = isSelected || isHovered ? 2 : 0;
					const deskFaces = isoPrismFaces(
						desk.u,
						desk.v,
						deskZ,
						desk.du,
						desk.dv,
						desk.dz,
						floorPlan.origin,
						floorPlan.tileW,
						floorPlan.tileH
					);
					const deskTint = isLit
						? blendColors(furnitureBase, pTokens.solid, isLight ? 0.14 : 0.2)
						: furnitureBase;
					const deskShading = getIsoShading(
						deskTint,
						bg,
						textMain,
						isSelected || isHovered ? pTokens.solid : border,
						isLight
					);

					// Lamp base & head on North-East desk corner
					const lampBase = isoProject(
						desk.u + desk.du * 0.84,
						desk.v + desk.dv * 0.18,
						deskZ + desk.dz,
						floorPlan.origin,
						floorPlan.tileW,
						floorPlan.tileH
					);
					const lampHead = isoProject(
						desk.u + desk.du * 0.74,
						desk.v + desk.dv * 0.26,
						deskZ + desk.dz + 21,
						floorPlan.origin,
						floorPlan.tileW,
						floorPlan.tileH
					);

					// Miniature isometric monitor on back-left desk corner
					const monitorFaces = isoPrismFaces(
						desk.u + desk.du * 0.12,
						desk.v + desk.dv * 0.12,
						deskZ + desk.dz,
						0.34,
						0.12,
						11,
						floorPlan.origin,
						floorPlan.tileW,
						floorPlan.tileH
					);
					const monitorShading = getIsoShading(
						blendColors(bg, textMain, isLight ? 0.25 : 0.12),
						bg,
						textMain,
						isLit ? pTokens.solid : border,
						isLight
					);

					// Work Cube on desk while active/in_flight/revising/pushback
					const hasDeskCube =
						slice !== null &&
						(slice.status === 'in_flight' ||
							slice.status === 'revising' ||
							slice.status === 'pushback' ||
							slice.status === 'queued');
					const workCubeFaces = hasDeskCube
						? isoPrismFaces(
								desk.u + desk.du * 0.44,
								desk.v + desk.dv * 0.42,
								deskZ + desk.dz,
								0.38,
								0.38,
								13,
								floorPlan.origin,
								floorPlan.tileW,
								floorPlan.tileH
							)
						: null;
					const workCubeColor = slice?.status === 'pushback' ? errColor : pTokens.solid;
					const workCubeShading = getIsoShading(workCubeColor, bg, textMain, border, isLight);

					// Progress mini-chips reflecting actionCount (up to 4 clean stacked pips)
					const chipCount = Math.min(4, Math.max(0, Math.ceil(participant.actionCount / 2)));

					// Avatar badge anchor cleanly offset on West corner away from lamp post
					const avatarPt = isoProject(
						desk.u + desk.du * 0.14,
						desk.v + desk.dv * 0.82,
						deskZ + desk.dz + 12,
						floorPlan.origin,
						floorPlan.tileW,
						floorPlan.tileH
					);

					return (
						<g
							key={prop.id}
							opacity={dimmed ? 0.32 : 1}
							data-testid={`crew-diorama-desk-${participant.id}`}
							data-desk-lit={isLit ? 'true' : 'false'}
							data-desk-wing={desk.wing}
							{...bindStationHandlers(participant.id, {
								title: participant.displayName,
								subtitle: `${participant.statusLabel} - ${participant.actionCount} actions`,
								detail: participant.latestVerb ?? slice?.label ?? participant.roleSummary,
								accentColor: pTokens.solid,
							})}
						>
							{/* Isometric Desk Slab */}
							{renderIsoPrism(deskFaces, deskShading, isSelected || isHovered ? 1.5 : 1)}

							{/* Clipped Desk-Top Lamp Light Cone Polygon (NEVER bleeds outside desk top) */}
							{isLit && (
								<g clipPath={`url(#${svgIdPrefix}-desk-clip-${desk.slotIndex})`}>
									<polygon
										points={`${lampBase.x},${lampBase.y} ${deskFaces.topPoints[3].x},${deskFaces.topPoints[3].y} ${deskFaces.topPoints[2].x},${deskFaces.topPoints[2].y}`}
										fill={pTokens.solid}
										opacity={isSelected || isHovered ? 0.28 : 0.19}
										data-testid={`crew-diorama-lamp-cone-${participant.id}`}
									/>
								</g>
							)}

							{/* Miniature Isometric Monitor */}
							{renderIsoPrism(monitorFaces, monitorShading, 0.75)}

							{/* Progress Mini-Chips beside Monitor */}
							{Array.from({ length: chipCount }, (_, cIdx) => {
								const chipFaces = isoPrismFaces(
									desk.u + desk.du * 0.72,
									desk.v + desk.dv * 0.64,
									deskZ + desk.dz + cIdx * 3.2,
									0.16,
									0.16,
									2.6,
									floorPlan.origin,
									floorPlan.tileW,
									floorPlan.tileH
								);
								return renderIsoPrism(
									chipFaces,
									getIsoShading(pTokens.solid, bg, textMain, border, isLight),
									0.5,
									`chip-${participant.id}-${cIdx}`
								);
							})}

							{/* Active Work Cube on Desk */}
							{workCubeFaces && (
								<g data-testid={`crew-diorama-work-cube-${participant.id}`}>
									{renderIsoPrism(workCubeFaces, workCubeShading, 0.8)}
									{colorBlindMode && (
										<text
											x={workCubeFaces.topCenter.x}
											y={workCubeFaces.topCenter.y + 3}
											textAnchor="middle"
											fill={readableTextOn(textMain, [workCubeShading.top], AA_CONTRAST)}
											fontSize={8}
											fontWeight={700}
										>
											{pTokens.glyphSymbol}
										</text>
									)}
								</g>
							)}

							{/* Architectural Desk Lamp Post + Head (North-East corner) */}
							<g data-testid={`crew-diorama-lamp-${participant.id}`}>
								<path
									d={`M ${lampBase.x} ${lampBase.y} L ${lampBase.x + 2} ${lampHead.y + 2} L ${lampHead.x} ${lampHead.y}`}
									fill="none"
									stroke={isLit ? pTokens.solid : textDim}
									strokeWidth={1.6}
									strokeLinecap="round"
									strokeLinejoin="round"
								/>
								{isLit && (
									<circle
										cx={lampHead.x}
										cy={lampHead.y}
										r={6.5}
										fill={pTokens.solid}
										opacity={0.22}
										className={animate ? 'crew-stage-pulse' : undefined}
									/>
								)}
								<circle
									cx={lampHead.x}
									cy={lampHead.y}
									r={3.5}
									fill={isLit ? pTokens.solid : sidebar}
									stroke={isLit ? textMain : textDim}
									strokeWidth={0.9}
								/>
							</g>

							{/* Clean Circular Avatar Monogram Badge (West corner, clear of lamp post) */}
							<g data-testid={`crew-diorama-avatar-${participant.id}`}>
								<circle
									cx={avatarPt.x}
									cy={avatarPt.y}
									r={10}
									fill={isSelected ? pTokens.solid : elevated.background}
									stroke={pTokens.solid}
									strokeWidth={isSelected || isLit ? 2 : 1.3}
								/>
								<text
									x={avatarPt.x}
									y={avatarPt.y + 3.2}
									textAnchor="middle"
									fill={
										isSelected ? readableTextOn(bg, [pTokens.solid], AA_CONTRAST) : pTokens.text
									}
									fontSize={8}
									fontWeight={700}
									fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
								>
									{participant.mono}
								</text>
							</g>
						</g>
					);
				})}
			</g>

			{/* ================================================================ */}
			{/* LAYER 4: Elevated Pushback Spark Arc (z + 40 above desks)        */}
			{/* ================================================================ */}
			{pushbackArcGeometry && (
				<g data-testid="crew-diorama-pushback-arc">
					<path
						d={pushbackArcGeometry.pathD}
						fill="none"
						stroke={transparentize(errColor, bg, 0.25)}
						strokeWidth={5}
						strokeLinecap="round"
					/>
					<path
						d={pushbackArcGeometry.pathD}
						fill="none"
						stroke={errColor}
						strokeWidth={2.2}
						strokeDasharray="6 4"
						strokeLinecap="round"
						className={animate ? 'crew-stage-dash-rev' : undefined}
					/>
					<circle
						cx={pushbackArcGeometry.endPt.x}
						cy={pushbackArcGeometry.endPt.y}
						r={4}
						fill={errColor}
						className={animate ? 'crew-stage-pulse' : undefined}
					/>
					{/* Opaque Elevated Apex Badge */}
					<rect
						x={pushbackArcGeometry.apexX - 38}
						y={pushbackArcGeometry.apexY - 10}
						width={76}
						height={19}
						rx={5}
						fill={elevated.background}
						stroke={errColor}
						strokeWidth={1.4}
					/>
					<text
						x={pushbackArcGeometry.apexX}
						y={pushbackArcGeometry.apexY + 3}
						textAnchor="middle"
						fill={readableTextOn(errColor, [elevated.background], AA_CONTRAST)}
						fontSize={8.5}
						fontWeight={800}
						fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
					>
						{pushbackArcGeometry.label}
					</text>
				</g>
			)}

			{/* ================================================================ */}
			{/* LAYER 5: Collision-Avoided Nameplates & Floating Action Pills    */}
			{/* ================================================================ */}
			<g data-testid="crew-diorama-layer-overlays">
				{/* Fixed Station Nameplates (Huddle, Verifier, Pedestal) */}
				{[
					{
						id: 'huddle',
						rect: floorPlan.huddle.nameplateRect,
						label: coordinator ? truncateSvgLabel(coordinator.displayName, 11) : 'HUDDLE',
						accent: coordTokens.solid,
						border: coordTokens.border,
						participantId: coordinator?.id ?? null,
					},
					{
						id: 'verifier',
						rect: floorPlan.verifier.nameplateRect,
						label: verifier ? truncateSvgLabel(verifier.displayName, 11) : 'VERIFY',
						accent: showPushbackArc ? errColor : verifierTokens.solid,
						border: showPushbackArc ? errColor : verifierTokens.border,
						participantId: verifier?.id ?? null,
					},
					{
						id: 'pedestal',
						rect: floorPlan.pedestal.nameplateRect,
						label: isShipped
							? `SHIPPED (${verifiedSlices.length})`
							: `MOSAIC (${verifiedSlices.length}/${Math.max(1, model.slices.length)})`,
						accent: okColor,
						border: isShipped ? okColor : border,
						participantId: null,
					},
				].map((st) => {
					const dimmed = st.participantId ? isDimmed(st.participantId) : false;
					return (
						<g
							key={st.id}
							opacity={dimmed ? 0.35 : 1}
							data-testid={`crew-diorama-station-label-${st.id}`}
						>
							<rect
								x={st.rect.x}
								y={st.rect.y}
								width={st.rect.width}
								height={st.rect.height}
								rx={4}
								fill={elevated.background}
								stroke={st.border}
								strokeWidth={1}
							/>
							<rect
								x={st.rect.x}
								y={st.rect.y}
								width={3}
								height={st.rect.height}
								rx={1}
								fill={st.accent}
							/>
							<text
								x={st.rect.x + st.rect.width / 2 + 1.5}
								y={st.rect.y + 12}
								textAnchor="middle"
								fill={readableTextOn(textMain, [elevated.background], AA_CONTRAST)}
								fontSize={8.5}
								fontWeight={700}
								fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
							>
								{st.label}
							</text>
						</g>
					);
				})}

				{/* Specialist Desk Nameplates (verified >= 18px clearance) */}
				{floorPlan.desks.map((desk) => {
					const p = participantById.get(desk.participantId);
					if (!p) return null;
					const pTokens = getCrewPersonaTokens(p.personaId ?? p.id, theme, colorBlindMode);
					const isSelected = selectedParticipantId === p.id;
					const isHovered = hoveredParticipantId === p.id;
					const dimmed = isDimmed(p.id);
					const rect = desk.nameplateRect;
					const labelText = colorBlindMode
						? `${pTokens.glyphSymbol} ${truncateSvgLabel(p.displayName, 9)}`
						: truncateSvgLabel(p.displayName, 11);
					const statusDotColor =
						p.statusKind === 'blocked' || p.statusKind === 'error'
							? errColor
							: p.statusKind === 'working'
								? warnColor
								: p.statusKind === 'recent'
									? okColor
									: pTokens.solid;

					return (
						<g
							key={`label-${p.id}`}
							opacity={dimmed ? 0.35 : 1}
							data-testid={`crew-diorama-nameplate-${p.id}`}
							data-rect-x={rect.x}
							data-rect-y={rect.y}
							data-rect-w={rect.width}
							data-rect-h={rect.height}
							{...bindStationHandlers(p.id, {
								title: p.displayName,
								subtitle: `${p.statusLabel} - ${p.actionCount} actions`,
								detail: p.latestVerb ?? p.roleSummary,
								accentColor: pTokens.solid,
							})}
						>
							<rect
								x={rect.x}
								y={rect.y}
								width={rect.width}
								height={rect.height}
								rx={4}
								fill={isSelected ? pTokens.tint : elevated.background}
								stroke={isSelected || isHovered ? pTokens.solid : pTokens.border}
								strokeWidth={isSelected || isHovered ? 1.4 : 1}
							/>
							<rect
								x={rect.x}
								y={rect.y}
								width={3}
								height={rect.height}
								rx={1}
								fill={pTokens.solid}
							/>
							<circle
								cx={rect.x + rect.width - 7}
								cy={rect.y + rect.height / 2}
								r={2.5}
								fill={statusDotColor}
							/>
							<text
								x={rect.x + 8}
								y={rect.y + 12}
								fill={readableTextOn(
									textMain,
									[isSelected ? pTokens.tint : elevated.background],
									AA_CONTRAST
								)}
								fontSize={8.5}
								fontWeight={700}
								fontFamily="ui-sans-serif, system-ui, sans-serif"
							>
								{labelText}
							</text>
						</g>
					);
				})}

				{/* Active Floating Action Pill (above the active or hovered specialist's desk) */}
				{activeDeskTarget &&
					activeDeskParticipant &&
					activePillVerb &&
					(() => {
						const pTokens = getCrewPersonaTokens(
							activeDeskParticipant.personaId ?? activeDeskParticipant.id,
							theme,
							colorBlindMode
						);
						const pillLabel = truncateSvgLabel(
							`${activeDeskParticipant.mono} · ${activePillVerb}`,
							20
						);
						const pillW = Math.min(148, Math.max(78, pillLabel.length * 6.1 + 18));
						const pillH = 20;
						const rawX = activeDeskTarget.topCenter.x - pillW / 2;
						const rawY = activeDeskTarget.topCenter.y - 54;
						const pillX = Math.max(12, Math.min(DIORAMA_VIEWBOX_W - pillW - 12, Math.round(rawX)));
						const pillY = Math.max(12, Math.min(DIORAMA_VIEWBOX_H - pillH - 12, Math.round(rawY)));

						return (
							<g data-testid="crew-diorama-action-pill">
								<line
									x1={pillX + pillW / 2}
									y1={pillY + pillH}
									x2={activeDeskTarget.topCenter.x}
									y2={activeDeskTarget.topCenter.y - 14}
									stroke={pTokens.border}
									strokeWidth={1}
									strokeDasharray="2 2"
								/>
								<rect
									x={pillX}
									y={pillY}
									width={pillW}
									height={pillH}
									rx={5}
									fill={elevated.background}
									stroke={pTokens.solid}
									strokeWidth={1.2}
								/>
								<text
									x={pillX + pillW / 2}
									y={pillY + 13}
									textAnchor="middle"
									fill={readableTextOn(pTokens.text, [elevated.background], AA_CONTRAST)}
									fontSize={8.5}
									fontWeight={700}
									fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
								>
									{pillLabel}
								</text>
							</g>
						);
					})()}

				{/* Huddle Speech Chip during Acts 1-2 (Intake / Huddle) */}
				{model.currentAct <= 2 &&
					activeBeat &&
					(() => {
						const chipText = truncateSvgLabel(activeBeat.quote ?? activeBeat.verb, 22);
						const chipW = Math.min(164, Math.max(84, chipText.length * 6 + 18));
						const chipH = 20;
						const chipX = Math.max(
							12,
							Math.min(
								DIORAMA_VIEWBOX_W - chipW - 12,
								Math.round(floorPlan.huddle.topCenter.x - chipW / 2)
							)
						);
						const chipY = Math.max(14, Math.round(floorPlan.huddle.topCenter.y - 56));
						return (
							<g data-testid="crew-diorama-huddle-chip">
								<rect
									x={chipX}
									y={chipY}
									width={chipW}
									height={chipH}
									rx={5}
									fill={elevated.background}
									stroke={coordTokens.solid}
									strokeWidth={1.1}
								/>
								<text
									x={chipX + chipW / 2}
									y={chipY + 13}
									textAnchor="middle"
									fill={readableTextOn(textMain, [elevated.background], AA_CONTRAST)}
									fontSize={8.5}
									fontWeight={600}
									fontFamily="ui-sans-serif, system-ui, sans-serif"
								>
									{chipText}
								</text>
							</g>
						);
					})()}
			</g>
		</svg>
	);
}
