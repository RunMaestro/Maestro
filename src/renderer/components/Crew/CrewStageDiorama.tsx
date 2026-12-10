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
	type CSSProperties,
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
import {
	getCrewPersonaTokens,
	getCrewSemanticColor,
	isRasterPortraitDataUrl,
	sanitizeBoardDisplayText,
} from './crewTheme';
import {
	CrewHeroCharacter,
	CrewIsoChair,
	type CrewHeroCarry,
	type CrewHeroMood,
} from './CrewHeroCharacter';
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
	const floorGridStroke = transparentize(border, floorTop, isLight ? 0.28 : 0.22);
	const floorOutline = blendColors(border, textDim, 0.25);

	// Furniture matte neutral shades
	const furnitureBase = blendColors(sidebar, bg, isLight ? 0.22 : 0.16);
	const railBaseColor = transparentize(border, floorTop, 0.25);

	const activeBeat = model.activeBeat;
	const hoveredBeat = hoveredBeatId
		? (model.beats.find((b) => b.id === hoveredBeatId) ?? null)
		: null;
	const focusBeat = hoveredBeat ?? activeBeat;

	const isShipped =
		model.currentPhase === 'verified' ||
		(model.slices.length > 0 && model.slices.every((s) => s.status === 'shipped'));

	// Canonical high-level diorama stage for instant Planning vs. Execution vs. Verification visual clarity
	const activePhase = focusBeat?.phase ?? model.currentPhase;
	const dioramaStage: 'planning' | 'execution' | 'verification' | 'delivered' =
		isShipped || activePhase === 'verified'
			? 'delivered'
			: activePhase === 'intake' || activePhase === 'discuss' || activePhase === 'slice'
				? 'planning'
				: activePhase === 'review' || activePhase === 'pushback'
					? 'verification'
					: 'execution';
	const planningAccent = theme.colors.accent;
	const executionAccent = warnColor;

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

	// Stable canonical participant order (NEVER depends on per-beat dynamic `isActive` rank so
	// every agent keeps their exact same assigned desk for the entire run and replay animation!)
	const stableParticipants = [...model.allParticipants].sort((a, b) => a.id.localeCompare(b.id));

	// Identify Coordinator, Verifier, and Desk Specialists deterministically (immutable across beats)
	const coordinator =
		stableParticipants.find((p) => p.isCoordinator && p.personaId === 'headhoncho') ??
		stableParticipants.find((p) => p.isCoordinator) ??
		stableParticipants.find((p) => p.personaId === 'headhoncho') ??
		stableParticipants.find((p) => !p.isVerifier) ??
		stableParticipants[0] ??
		null;
	const coordKey = coordinator?.personaId ?? coordinator?.id ?? 'headhoncho';
	const coordTokens = getCrewPersonaTokens(coordKey, theme, colorBlindMode);

	// Slice lookup, sub-slice provenance map, and permanent slice ordering by owner participant ID
	const sliceById = new Map<string, CrewChoreographySlice>();
	const sliceByOwnerId = new Map<string, CrewChoreographySlice>();
	const slicesByOwnerId = new Map<string, CrewChoreographySlice[]>();
	const subSlicesByParentId = new Map<string, CrewChoreographySlice[]>();
	const sliceOrderByOwnerId = new Map<string, number>();
	model.slices.forEach((sl, idx) => {
		sliceById.set(sl.id, sl);
		if (sl.ownerParticipantId) {
			if (!sliceByOwnerId.has(sl.ownerParticipantId)) {
				sliceByOwnerId.set(sl.ownerParticipantId, sl);
				sliceOrderByOwnerId.set(sl.ownerParticipantId, idx);
			}
			const arr = slicesByOwnerId.get(sl.ownerParticipantId) ?? [];
			arr.push(sl);
			slicesByOwnerId.set(sl.ownerParticipantId, arr);
		}
		if (sl.parentSliceId) {
			const children = subSlicesByParentId.get(sl.parentSliceId) ?? [];
			children.push(sl);
			subSlicesByParentId.set(sl.parentSliceId, children);
		}
	});

	const verifier =
		stableParticipants.find(
			(p) =>
				p.isVerifier &&
				p.id !== coordinator?.id &&
				!sliceByOwnerId.has(p.id) &&
				p.personaId === 'edgelord'
		) ??
		stableParticipants.find(
			(p) =>
				p.isVerifier &&
				p.id !== coordinator?.id &&
				!sliceByOwnerId.has(p.id) &&
				p.personaId === 'tinfoil'
		) ??
		stableParticipants.find(
			(p) => p.isVerifier && p.id !== coordinator?.id && !sliceByOwnerId.has(p.id)
		) ??
		stableParticipants.find((p) => p.personaId === 'edgelord' && p.id !== coordinator?.id) ??
		stableParticipants.find((p) => p.isVerifier && p.id !== coordinator?.id) ??
		null;
	const verifierKey = verifier?.personaId ?? verifier?.id ?? 'edgelord';
	const verifierTokens = getCrewPersonaTokens(verifierKey, theme, colorBlindMode);

	// Build permanent specialist desk assignment (immutable slice order -> alphabetical ID; NEVER shuffles on replay!)
	const allDeskCandidates: CrewChoreographyParticipant[] = [];
	if (model.mode === 'solo') {
		if (stableParticipants[0]) {
			allDeskCandidates.push(stableParticipants[0]);
		}
	} else {
		const sliceOwners: CrewChoreographyParticipant[] = [];
		const otherSpecialists: CrewChoreographyParticipant[] = [];
		for (const p of stableParticipants) {
			if (p.id === coordinator?.id) continue;
			if (p.id === verifier?.id && !sliceByOwnerId.has(p.id)) continue;
			if (sliceByOwnerId.has(p.id)) {
				sliceOwners.push(p);
			} else {
				otherSpecialists.push(p);
			}
		}
		sliceOwners.sort((a, b) => {
			const orderA = sliceOrderByOwnerId.get(a.id) ?? Number.MAX_SAFE_INTEGER;
			const orderB = sliceOrderByOwnerId.get(b.id) ?? Number.MAX_SAFE_INTEGER;
			if (orderA !== orderB) return orderA - orderB;
			return a.id.localeCompare(b.id);
		});
		otherSpecialists.sort((a, b) => a.id.localeCompare(b.id));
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
			selectedParticipantId === desk.participantId;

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
			(focusBeat?.fromParticipantId === desk.participantId && focusBeat.phase === 'review') ||
			(focusBeat?.toParticipantId === desk.participantId && focusBeat.phase === 'pushback') ||
			hoveredParticipantId === desk.participantId ||
			selectedParticipantId === desk.participantId;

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
	const shipRailActive = focusBeat?.phase === 'verified' || (isShipped && !activeBeat);
	rails.push({
		id: 'rail-verify-to-ship',
		pathD: shipRailRoute.pathD,
		color: okColor,
		active: shipRailActive,
		participantId: null,
	});

	// Build station lookup for every participant (home chair + visitor stand point + aisle rail port)
	interface StationGeo {
		stationId: string;
		seatPt: { x: number; y: number };
		visitorPt: { x: number; y: number };
		railPort: { u: number; v: number };
		seatFacing: 'left' | 'right';
	}

	const stationByParticipantId = new Map<string, StationGeo>();
	if (coordinator) {
		const h = floorPlan.huddle;
		stationByParticipantId.set(coordinator.id, {
			stationId: 'huddle',
			seatPt: isoProject(
				h.u - 0.28,
				h.v + h.dv * 0.44,
				2,
				floorPlan.origin,
				floorPlan.tileW,
				floorPlan.tileH
			),
			visitorPt: isoProject(
				h.u + h.du + 0.22,
				h.v + h.dv * 0.45,
				2,
				floorPlan.origin,
				floorPlan.tileW,
				floorPlan.tileH
			),
			railPort: h.railPort,
			seatFacing: 'right',
		});
	}
	if (verifier) {
		const v = floorPlan.verifier;
		stationByParticipantId.set(verifier.id, {
			stationId: 'verifier',
			seatPt: isoProject(
				v.u + v.du * 0.56,
				v.v - 0.26,
				2,
				floorPlan.origin,
				floorPlan.tileW,
				floorPlan.tileH
			),
			visitorPt: isoProject(
				v.u - 0.26,
				v.v + v.dv * 0.54,
				2,
				floorPlan.origin,
				floorPlan.tileW,
				floorPlan.tileH
			),
			railPort: v.railPort,
			seatFacing: 'left',
		});
	}
	for (const desk of floorPlan.desks) {
		stationByParticipantId.set(desk.participantId, {
			stationId: `desk-${desk.participantId}`,
			seatPt: isoProject(
				desk.u - 0.34,
				desk.v + desk.dv * 0.42,
				2,
				floorPlan.origin,
				floorPlan.tileW,
				floorPlan.tileH
			),
			visitorPt: isoProject(
				desk.u + desk.du + 0.22,
				desk.v + desk.dv * 0.54,
				2,
				floorPlan.origin,
				floorPlan.tileW,
				floorPlan.tileH
			),
			railPort: desk.railEntry,
			seatFacing: 'right',
		});
	}

	const pedestalVisitorPt = isoProject(
		floorPlan.pedestal.u - 0.26,
		floorPlan.pedestal.v + floorPlan.pedestal.dv * 0.56,
		2,
		floorPlan.origin,
		floorPlan.tileW,
		floorPlan.tileH
	);

	// Determine whether an agent is actively walking to another agent's desk for handoff, feedback, or rejection
	const focusVerdict = focusBeat?.sequenceStep?.verdict;
	const isRejectionBeat = Boolean(
		focusBeat &&
		(focusBeat.phase === 'pushback' ||
			focusVerdict === 'reject' ||
			focusVerdict === 'blocked' ||
			focusBeat.status === 'blocked' ||
			focusBeat.status === 'failed')
	);

	interface ActiveHeroWalk {
		beatId: string;
		walker: CrewChoreographyParticipant;
		targetParticipantId: string | null;
		fromStation: StationGeo;
		destPt: { x: number; y: number };
		routePathD: string;
		walkVars: CSSProperties;
		facing: 'left' | 'right';
		mood: CrewHeroMood;
		carrying: CrewHeroCarry;
		carryingColor: string;
		carryingSliceId: string | null;
		isRejection: boolean;
		isReturningToCoordinator: boolean;
		burstLabel: string;
	}

	const activeWalk: ActiveHeroWalk | null = (() => {
		if (!focusBeat || model.mode === 'empty') return null;

		const rawFromId = focusBeat.fromParticipantId;
		const rawToId = focusBeat.toParticipantId;
		const walker =
			(rawFromId ? participantById.get(rawFromId) : null) ??
			(isRejectionBeat && verifier ? verifier : null);
		if (!walker) return null;

		const fromStation = stationByParticipantId.get(walker.id);
		if (!fromStation) return null;

		let destPt: { x: number; y: number } | null = null;
		let toPort: { u: number; v: number } | null = null;
		let targetParticipantId: string | null = null;

		if (
			rawToId &&
			rawToId !== walker.id &&
			stationByParticipantId.has(rawToId) &&
			stationByParticipantId.get(rawToId)!.stationId !== fromStation.stationId
		) {
			const targetStation = stationByParticipantId.get(rawToId)!;
			destPt = targetStation.visitorPt;
			toPort = targetStation.railPort;
			targetParticipantId = rawToId;
		} else if (
			isRejectionBeat &&
			pushbackTargetDesk &&
			pushbackTargetDesk.participantId !== walker.id
		) {
			const targetStation = stationByParticipantId.get(pushbackTargetDesk.participantId);
			if (targetStation) {
				destPt = targetStation.visitorPt;
				toPort = targetStation.railPort;
				targetParticipantId = pushbackTargetDesk.participantId;
			}
		} else if (focusBeat.phase === 'verified' && walker.id === coordinator?.id) {
			destPt = pedestalVisitorPt;
			toPort = floorPlan.pedestal.railPort;
			targetParticipantId = null;
		}

		if (!destPt || !toPort) return null;

		const route = routeIsoFloorRail(
			fromStation.railPort,
			toPort,
			floorPlan.corridorV,
			floorPlan.origin,
			floorPlan.tileW,
			floorPlan.tileH
		);
		const pts = route.screenPoints;
		const p0 = fromStation.seatPt;
		const p1 = pts.length >= 2 ? pts[1] : { x: (p0.x + destPt.x) / 2, y: p0.y };
		const p2 = pts.length >= 3 ? pts[pts.length - 2] : { x: (p0.x + destPt.x) / 2, y: destPt.y };

		const walkVars = {
			'--w0x': `${Math.round(p0.x - destPt.x)}px`,
			'--w0y': `${Math.round(p0.y - destPt.y)}px`,
			'--w1x': `${Math.round(p1.x - destPt.x)}px`,
			'--w1y': `${Math.round(p1.y - destPt.y)}px`,
			'--w2x': `${Math.round(p2.x - destPt.x)}px`,
			'--w2y': `${Math.round(p2.y - destPt.y)}px`,
		} as CSSProperties;

		const walkerTokens = getCrewPersonaTokens(walker.personaId ?? walker.id, theme, colorBlindMode);
		const targetTokens = targetParticipantId
			? getCrewPersonaTokens(
					participantById.get(targetParticipantId)?.personaId ?? targetParticipantId,
					theme,
					colorBlindMode
				)
			: walkerTokens;

		const isPlanningPhase =
			focusBeat.phase === 'intake' || focusBeat.phase === 'discuss' || focusBeat.phase === 'slice';
		const isReturningToCoordinator = Boolean(
			coordinator &&
			targetParticipantId === coordinator.id &&
			walker.id !== coordinator.id &&
			!isRejectionBeat &&
			!isPlanningPhase
		);
		const isCoordinatorHandingOut = Boolean(
			coordinator &&
			walker.id === coordinator.id &&
			targetParticipantId !== null &&
			targetParticipantId !== coordinator.id &&
			!isRejectionBeat &&
			!isPlanningPhase
		);

		const mood: CrewHeroMood = isRejectionBeat
			? 'angry'
			: isReturningToCoordinator ||
				  focusBeat.phase === 'verified' ||
				  focusVerdict === 'pass' ||
				  focusBeat.status === 'verified'
				? 'happy'
				: 'working';
		const carrying: CrewHeroCarry = isRejectionBeat
			? 'reject_stamp'
			: isReturningToCoordinator
				? 'completed_cube'
				: focusBeat.phase === 'verified' ||
					  focusVerdict === 'pass' ||
					  focusBeat.status === 'verified'
					? 'check'
					: isCoordinatorHandingOut ||
						  focusBeat.phase === 'handoff' ||
						  focusBeat.phase === 'execute'
						? 'cube'
						: 'packet';
		let carryingSlice: CrewChoreographySlice | null = null;
		if (focusBeat.sliceId) {
			carryingSlice = sliceById.get(focusBeat.sliceId) ?? null;
		}
		if (!carryingSlice && isCoordinatorHandingOut && targetParticipantId) {
			carryingSlice = sliceByOwnerId.get(targetParticipantId) ?? null;
		}
		if (!carryingSlice) {
			carryingSlice = sliceByOwnerId.get(walker.id) ?? null;
		}
		if (!carryingSlice && targetParticipantId) {
			carryingSlice = sliceByOwnerId.get(targetParticipantId) ?? null;
		}
		const carryingSliceId =
			carrying === 'cube' || carrying === 'completed_cube' ? (carryingSlice?.id ?? null) : null;
		const carryingColor = isRejectionBeat
			? errColor
			: carryingSlice
				? getCrewPersonaTokens(
						carryingSlice.ownerPersonaId ?? carryingSlice.ownerParticipantId ?? walker.id,
						theme,
						colorBlindMode
					).solid
				: isCoordinatorHandingOut || (focusBeat.phase === 'handoff' && !isReturningToCoordinator)
					? targetTokens.solid
					: walkerTokens.solid;
		const burstLabel =
			focusVerdict === 'blocked' || focusBeat.status === 'blocked' ? 'NOPE! #!@%' : 'REJECTED!';

		return {
			beatId: focusBeat.id,
			walker,
			targetParticipantId,
			fromStation,
			destPt,
			routePathD: route.pathD,
			walkVars,
			facing: destPt.x >= fromStation.seatPt.x ? 'left' : 'right',
			mood,
			carrying,
			carryingColor,
			carryingSliceId,
			isRejection: isRejectionBeat,
			isReturningToCoordinator,
			burstLabel,
		};
	})();

	const walkingParticipantId = activeWalk?.walker.id ?? null;
	const inTransitSliceId = activeWalk?.carryingSliceId ?? null;
	const shockedParticipantId = activeWalk?.isRejection ? activeWalk.targetParticipantId : null;
	const coordinatorReceivingReturn = Boolean(activeWalk?.isReturningToCoordinator);
	const seatedHeroScale = floorPlan.desks.length >= 5 ? 0.94 : 1;

	// Spotlight Set: show nameplates & bright desk lighting ONLY for agents active in the current step,
	// hovered, or explicitly selected (eliminates the wall of 9-10 always-on nameplates!)
	const spotlightIds = new Set<string>();
	if (focusBeat?.fromParticipantId) spotlightIds.add(focusBeat.fromParticipantId);
	if (focusBeat?.toParticipantId) spotlightIds.add(focusBeat.toParticipantId);
	if (activeWalk?.walker.id) spotlightIds.add(activeWalk.walker.id);
	if (activeWalk?.targetParticipantId) spotlightIds.add(activeWalk.targetParticipantId);
	if (hoveredParticipantId) spotlightIds.add(hoveredParticipantId);
	if (selectedParticipantId) spotlightIds.add(selectedParticipantId);
	if (spotlightIds.size === 0 && coordinator) spotlightIds.add(coordinator.id);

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

	// Determine active floating Action Pill & studio Work-Follower spotlight (Layer 5 + Floor)
	interface ActiveFocusStation {
		anchor: { x: number; y: number };
		participant: CrewChoreographyParticipant;
		label: string;
		accent: string;
		border: string;
		textColor: string;
		floorHaloPoints: string | null;
	}

	const resolveStationFocusGeo = (
		participantId: string | null
	): { anchor: { x: number; y: number }; haloPoints: string } | null => {
		if (!participantId) return null;
		const desk = deskByParticipantId.get(participantId);
		if (desk) {
			const pad = isoPrismFaces(
				desk.u - 0.14,
				desk.v - 0.14,
				0,
				desk.du + 0.28,
				desk.dv + 0.28,
				0,
				floorPlan.origin,
				floorPlan.tileW,
				floorPlan.tileH
			);
			return { anchor: desk.topCenter, haloPoints: pad.top };
		}
		if (coordinator && participantId === coordinator.id) {
			const h = floorPlan.huddle;
			const pad = isoPrismFaces(
				h.u - 0.16,
				h.v - 0.16,
				0,
				h.du + 0.32,
				h.dv + 0.32,
				0,
				floorPlan.origin,
				floorPlan.tileW,
				floorPlan.tileH
			);
			return { anchor: floorPlan.huddle.topCenter, haloPoints: pad.top };
		}
		if (verifier && participantId === verifier.id) {
			const v = floorPlan.verifier;
			const pad = isoPrismFaces(
				v.u - 0.16,
				v.v - 0.16,
				0,
				v.du + 0.32,
				v.dv + 0.32,
				0,
				floorPlan.origin,
				floorPlan.tileW,
				floorPlan.tileH
			);
			return { anchor: floorPlan.verifier.topCenter, haloPoints: pad.top };
		}
		return null;
	};

	const activeFocusStation: ActiveFocusStation | null = (() => {
		// 1. User-hovered or selected station takes explicit priority
		const explicitId = hoveredParticipantId ?? selectedParticipantId ?? null;
		if (explicitId) {
			const p = participantById.get(explicitId);
			const geo = resolveStationFocusGeo(explicitId);
			if (p && geo) {
				const pTokens = getCrewPersonaTokens(p.personaId ?? p.id, theme, colorBlindMode);
				const verb =
					focusBeat?.fromParticipantId === p.id && focusBeat.phase === 'execute'
						? `${p.displayName} is working`
						: `${p.displayName} · ${sanitizeBoardDisplayText(p.latestVerb ?? p.statusLabel)}`;
				return {
					anchor: geo.anchor,
					participant: p,
					label: truncateSvgLabel(verb, 26),
					accent: pTokens.solid,
					border: pTokens.border,
					textColor: pTokens.text,
					floorHaloPoints: geo.haloPoints,
				};
			}
		}

		// 2. Active walk (Coordinator handing out work, Specialist returning completed work to Coordinator, or Rejection)
		if (activeWalk) {
			const destGeo =
				resolveStationFocusGeo(activeWalk.targetParticipantId) ??
				resolveStationFocusGeo(activeWalk.walker.id);
			const targetParticipant = activeWalk.targetParticipantId
				? participantById.get(activeWalk.targetParticipantId)
				: null;
			const walkerTokens = getCrewPersonaTokens(
				activeWalk.walker.personaId ?? activeWalk.walker.id,
				theme,
				colorBlindMode
			);
			const accent = activeWalk.isRejection
				? errColor
				: activeWalk.isReturningToCoordinator
					? okColor
					: walkerTokens.solid;
			const rawLabel = activeWalk.isRejection
				? `${activeWalk.walker.displayName} rejects!`
				: activeWalk.isReturningToCoordinator
					? `${activeWalk.walker.displayName} returns work`
					: targetParticipant
						? `${activeWalk.walker.displayName} -> ${targetParticipant.displayName}`
						: `${activeWalk.walker.displayName} delivers`;
			return {
				anchor: destGeo?.anchor ?? activeWalk.destPt,
				participant: activeWalk.walker,
				label: truncateSvgLabel(rawLabel, 26),
				accent,
				border: activeWalk.isRejection ? errColor : walkerTokens.border,
				textColor: activeWalk.isRejection ? errColor : walkerTokens.text,
				floorHaloPoints: destGeo?.haloPoints ?? null,
			};
		}

		// 3. Follow the active beat's agent doing work at their station ("$AgentName is working")
		const beatActorId = focusBeat?.fromParticipantId ?? focusBeat?.toParticipantId ?? null;
		if (beatActorId) {
			const actor = participantById.get(beatActorId);
			const geo = resolveStationFocusGeo(beatActorId);
			if (actor && geo) {
				const pTokens = getCrewPersonaTokens(actor.personaId ?? actor.id, theme, colorBlindMode);
				const isWorkBeat =
					focusBeat?.phase === 'execute' ||
					focusBeat?.status === 'running' ||
					actor.statusKind === 'working';
				const rawLabel = isWorkBeat
					? `${actor.displayName} is working`
					: `${actor.displayName} · ${sanitizeBoardDisplayText(focusBeat?.verb ?? actor.statusLabel)}`;
				return {
					anchor: geo.anchor,
					participant: actor,
					label: truncateSvgLabel(rawLabel, 26),
					accent: pTokens.solid,
					border: pTokens.border,
					textColor: pTokens.text,
					floorHaloPoints: geo.haloPoints,
				};
			}
		}

		// 4. Fallback to first working specialist desk
		const fallbackDesk =
			floorPlan.desks.find((d) => {
				const p = participantById.get(d.participantId);
				return p?.statusKind === 'working' || p?.isActive;
			}) ?? floorPlan.desks[0];
		if (!fallbackDesk) return null;
		const fp = participantById.get(fallbackDesk.participantId);
		const geo = resolveStationFocusGeo(fallbackDesk.participantId);
		if (!fp || !geo) return null;
		const fpTokens = getCrewPersonaTokens(fp.personaId ?? fp.id, theme, colorBlindMode);
		return {
			anchor: geo.anchor,
			participant: fp,
			label: truncateSvgLabel(
				fp.statusKind === 'working'
					? `${fp.displayName} is working`
					: `${fp.displayName} · ${sanitizeBoardDisplayText(fp.latestVerb ?? fp.statusLabel)}`,
				26
			),
			accent: fpTokens.solid,
			border: fpTokens.border,
			textColor: fpTokens.text,
			floorHaloPoints: geo.haloPoints,
		};
	})();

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

	// Zone label anchors positioned strictly clear of Huddle Table, Desk 6/7 nameplates, and inside slab-east
	const westZoneLabel = isoProject(
		4.0,
		12.5,
		0,
		floorPlan.origin,
		floorPlan.tileW,
		floorPlan.tileH
	);
	const centerZoneLabel = isoProject(
		9.0,
		9.6,
		0,
		floorPlan.origin,
		floorPlan.tileW,
		floorPlan.tileH
	);
	const eastZoneLabel = isoProject(
		9.95,
		4.3,
		0,
		floorPlan.origin,
		floorPlan.tileW,
		floorPlan.tileH
	);
	const eastZoneAngleDeg =
		Math.round(((Math.atan2(floorPlan.tileH, floorPlan.tileW) * 180) / Math.PI) * 1000) / 1000;

	const verificationAccent = showPushbackArc ? errColor : verifierTokens.solid;
	const activeStageColor =
		dioramaStage === 'planning'
			? planningAccent
			: dioramaStage === 'execution'
				? executionAccent
				: dioramaStage === 'verification'
					? verificationAccent
					: okColor;
	const activeGridStroke =
		dioramaStage === 'planning'
			? transparentize(planningAccent, floorTop, isLight ? 0.34 : 0.3)
			: dioramaStage === 'execution'
				? transparentize(executionAccent, floorTop, isLight ? 0.24 : 0.2)
				: floorGridStroke;

	return (
		<svg
			viewBox={`0 0 ${DIORAMA_VIEWBOX_W} ${DIORAMA_VIEWBOX_H}`}
			role="img"
			aria-label={`Crew Studio Diorama (${dioramaStage}) - ${sanitizeBoardDisplayText(model.missionTitle)}`}
			className="block w-full h-auto select-none"
			data-testid="crew-stage-svg-diorama"
			data-stage-mode={model.mode}
			data-diorama-preset={floorPlan.preset}
			data-diorama-stage={dioramaStage}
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

			{/* Backdrop + Subtle Stage Atmosphere Wash (Blueprint for Planning, Warm Workshop for Execution) */}
			<rect x={0} y={0} width={DIORAMA_VIEWBOX_W} height={DIORAMA_VIEWBOX_H} fill={bg} />
			<rect
				x={0}
				y={0}
				width={DIORAMA_VIEWBOX_W}
				height={DIORAMA_VIEWBOX_H}
				fill={activeStageColor}
				opacity={dioramaStage === 'planning' ? (isLight ? 0.05 : 0.07) : isLight ? 0.035 : 0.045}
			/>

			{/* ================================================================ */}
			{/* LAYER 1: Studio Cutaway Floor, Isometric Tile Grid & Mezzanine   */}
			{/* ================================================================ */}
			<g data-testid="crew-diorama-layer-floor">
				{/* Architectural Studio Floor Cutaway Slabs (stage-illuminated active terrace!) */}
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
					const isSlabActive =
						(raw.id === 'slab-west' && dioramaStage === 'planning') ||
						(raw.id === 'slab-center' && dioramaStage === 'execution') ||
						(raw.id === 'slab-east' &&
							(dioramaStage === 'verification' || dioramaStage === 'delivered'));
					const slabAccent =
						raw.id === 'slab-west'
							? planningAccent
							: raw.id === 'slab-center'
								? executionAccent
								: dioramaStage === 'delivered'
									? okColor
									: verificationAccent;
					const slabTopFill = isSlabActive
						? blendColors(floorTop, slabAccent, isLight ? 0.13 : 0.17)
						: floorTop;
					const slabLeftFill = isSlabActive
						? blendColors(floorLeft, slabAccent, isLight ? 0.16 : 0.22)
						: floorLeft;
					const slabRightFill = isSlabActive
						? blendColors(floorRight, slabAccent, isLight ? 0.12 : 0.16)
						: floorRight;
					const slabStroke = isSlabActive ? slabAccent : floorOutline;
					return (
						<g
							key={raw.id}
							data-testid={`crew-diorama-${raw.id}`}
							data-slab-active={isSlabActive ? 'true' : 'false'}
						>
							<polygon
								points={faces.left}
								fill={slabLeftFill}
								stroke={slabStroke}
								strokeWidth={isSlabActive ? 1.15 : 0.9}
								strokeLinejoin="round"
							/>
							<polygon
								points={faces.right}
								fill={slabRightFill}
								stroke={slabStroke}
								strokeWidth={isSlabActive ? 1.15 : 0.9}
								strokeLinejoin="round"
							/>
							<polygon
								points={faces.top}
								fill={slabTopFill}
								stroke={slabStroke}
								strokeWidth={isSlabActive ? 1.65 : 1}
								strokeDasharray={isSlabActive && dioramaStage === 'planning' ? '6 3' : undefined}
								strokeLinejoin="round"
							/>
						</g>
					);
				})}

				{/* Crisp 2:1 Isometric Tile Grid Hairlines (Blueprint dashed grid during Planning, solid in Execution) */}
				<g
					opacity={dioramaStage === 'planning' ? 0.72 : 0.55}
					data-testid="crew-diorama-floor-grid"
					data-grid-style={dioramaStage === 'planning' ? 'blueprint' : 'workshop'}
				>
					{floorGridLines.map((line) => (
						<line
							key={line.key}
							x1={line.x1}
							y1={line.y1}
							x2={line.x2}
							y2={line.y2}
							stroke={activeGridStroke}
							strokeWidth={dioramaStage === 'planning' ? 0.75 : 0.65}
							strokeDasharray={dioramaStage === 'planning' ? '3 3' : undefined}
						/>
					))}
				</g>

				{/* Stage-Aware Architectural Floor Wing Etchings (collision-free margins + isometric east slab etching) */}
				<text
					x={westZoneLabel.x}
					y={westZoneLabel.y + 26}
					textAnchor="middle"
					fill={
						dioramaStage === 'planning'
							? readableTextOn(planningAccent, [bg], AA_CONTRAST)
							: textDim
					}
					fontSize={8.5}
					fontWeight={dioramaStage === 'planning' ? 800 : 700}
					letterSpacing="0.08em"
					fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
					opacity={dioramaStage === 'planning' ? 1 : 0.58}
					data-testid="crew-diorama-zone-label-west"
				>
					{dioramaStage === 'planning' ? 'PLANNING · HUDDLE PLAZA' : 'HUDDLE PLAZA'}
				</text>
				<text
					x={centerZoneLabel.x}
					y={centerZoneLabel.y + 22}
					textAnchor="middle"
					fill={
						dioramaStage === 'execution'
							? readableTextOn(executionAccent, [bg], AA_CONTRAST)
							: textDim
					}
					fontSize={8.5}
					fontWeight={dioramaStage === 'execution' ? 800 : 700}
					letterSpacing="0.08em"
					fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
					opacity={dioramaStage === 'execution' ? 1 : 0.45}
					data-testid="crew-diorama-zone-label-center"
				>
					{dioramaStage === 'execution' ? 'WORKSHOP · EXECUTING' : 'WORKSHOP FLOOR'}
				</text>
				<text
					x={eastZoneLabel.x}
					y={eastZoneLabel.y}
					textAnchor="middle"
					transform={`rotate(${eastZoneAngleDeg} ${eastZoneLabel.x} ${eastZoneLabel.y})`}
					fill={
						dioramaStage === 'verification'
							? readableTextOn(verificationAccent, [floorTop], AA_CONTRAST)
							: dioramaStage === 'delivered'
								? readableTextOn(okColor, [floorTop], AA_CONTRAST)
								: textDim
					}
					fontSize={8}
					fontWeight={dioramaStage === 'verification' || dioramaStage === 'delivered' ? 800 : 700}
					letterSpacing="0.06em"
					fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
					opacity={dioramaStage === 'verification' || dioramaStage === 'delivered' ? 1 : 0.58}
					data-testid="crew-diorama-zone-label-east"
				>
					{dioramaStage === 'delivered'
						? 'DELIVERED · SHIPPED'
						: dioramaStage === 'verification'
							? showPushbackArc
								? 'PUSHBACK · REVISION GATE'
								: 'VERIFYING · GATE CHECK'
							: 'VERIFY & SHIP TERRACE'}
				</text>
			</g>

			{/* ================================================================ */}
			{/* LAYER 2: Orthogonal Manhattan Isometric Floor Guide-Rails        */}
			{/* ================================================================ */}
			<g data-testid="crew-diorama-layer-rails">
				{/* Inactive recessed rails first (whisper-quiet inlays so only active path pops) */}
				{rails
					.filter((r) => !r.active)
					.map((rail) => (
						<path
							key={rail.id}
							d={rail.pathD}
							fill="none"
							stroke={railBaseColor}
							strokeWidth={1.1}
							strokeLinecap="round"
							strokeLinejoin="round"
							opacity={0.32}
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
									stroke={transparentize(rail.color, floorTop, 0.18)}
									strokeWidth={4.8}
									strokeLinecap="round"
									strokeLinejoin="round"
								/>
								<path
									d={rail.pathD}
									fill="none"
									stroke={rail.color}
									strokeWidth={2.4}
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

				{/* Active Footstep / Walking Route Trail when a Hero walks to another desk */}
				{activeWalk && activeWalk.routePathD && (
					<path
						d={activeWalk.routePathD}
						fill="none"
						stroke={
							activeWalk.isRejection
								? errColor
								: activeWalk.isReturningToCoordinator
									? okColor
									: activeWalk.carryingColor
						}
						strokeWidth={activeWalk.isRejection ? 3.2 : 2.8}
						strokeDasharray="2 6"
						strokeLinecap="round"
						opacity={0.95}
						className={animate ? 'crew-stage-dash' : undefined}
						data-testid="crew-diorama-walk-trail"
					/>
				)}

				{/* Work-Follower Floor Focus Halo under the currently active station */}
				{activeFocusStation?.floorHaloPoints && (
					<polygon
						points={activeFocusStation.floorHaloPoints}
						fill={transparentize(activeFocusStation.accent, floorTop, 0.16)}
						stroke={activeFocusStation.accent}
						strokeWidth={1.6}
						strokeDasharray="5 3"
						className={animate ? 'crew-stage-pulse' : undefined}
						data-testid="crew-diorama-focus-halo"
					/>
				)}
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

						// Unborn / cut / queued slices shown cleanly on the Huddle Table while breaking out & handing off
						const tableSlices = model.slices.filter(
							(sl) =>
								sl.id !== inTransitSliceId &&
								(sl.status === 'unborn' ||
									sl.status === 'cut' ||
									sl.status === 'queued' ||
									(coordinator &&
										sl.holderParticipantId === coordinator.id &&
										sl.status !== 'verified' &&
										sl.status !== 'shipped'))
						);
						const isCoordDispatching = Boolean(
							coordinator &&
							activeWalk &&
							activeWalk.walker.id === coordinator.id &&
							!activeWalk.isRejection
						);
						const showIdeaCloud =
							!hasSliced ||
							focusBeat?.phase === 'intake' ||
							focusBeat?.phase === 'discuss' ||
							focusBeat?.phase === 'slice' ||
							tableSlices.length > 0 ||
							isCoordDispatching;
						const cloudState = !hasSliced ? 'thinking' : 'splitting';
						const cloudCx = Math.max(88, tableFaces.topCenter.x + 12);
						const cloudCy = Math.max(36, tableFaces.topCenter.y - 82);
						const cloudPreviewSlices = model.slices.slice(0, 4);
						const visibleTableSlices = tableSlices.slice(0, 6);
						const extraTableSlices = Math.max(0, tableSlices.length - visibleTableSlices.length);
						const tableCubeSlot = (sIdx: number, count: number) => {
							if (count <= 3) {
								const uOff = sIdx === 0 ? 0.14 : sIdx === 1 ? 0.78 : 0.46;
								const vOff = sIdx === 0 ? 0.2 : sIdx === 1 ? 0.22 : 0.74;
								return { uOff, vOff, size: 0.38, height: 12 };
							}
							const col = sIdx % 3;
							const row = Math.floor(sIdx / 3);
							return {
								uOff: 0.1 + col * 0.4,
								vOff: 0.16 + row * 0.52,
								size: 0.31,
								height: 10,
							};
						};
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
								{/* Coordinator Isometric Chair & Seated Hero Character behind Huddle Table (empty while walking!) */}
								{coordinator &&
									stationByParticipantId.has(coordinator.id) &&
									(() => {
										const st = stationByParticipantId.get(coordinator.id)!;
										const away = walkingParticipantId === coordinator.id;
										const coordMood: CrewHeroMood =
											shockedParticipantId === coordinator.id
												? 'shocked'
												: coordinatorReceivingReturn || isShipped
													? 'happy'
													: focusBeat?.fromParticipantId === coordinator.id
														? 'working'
														: 'neutral';
										return (
											<g>
												<CrewIsoChair
													x={st.seatPt.x}
													y={st.seatPt.y}
													theme={theme}
													accentColor={coordTokens.solid}
													empty={away}
													testId={`crew-diorama-chair-${coordinator.id}`}
												/>
												{!away && (
													<CrewHeroCharacter
														personaId={coordinator.personaId ?? coordinator.id}
														mono={coordinator.mono}
														subtitle={coordinator.subtitle}
														avatarDataUrl={coordinator.avatarDataUrl}
														theme={theme}
														colorBlindMode={colorBlindMode}
														x={st.seatPt.x}
														y={st.seatPt.y - 2}
														pose="seated"
														mood={coordMood}
														facing={st.seatFacing}
														animate={animate}
														testId={`crew-diorama-hero-${coordinator.id}`}
													/>
												)}
											</g>
										);
									})()}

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

								{/* Pre-fracture Raw Task Monolith vs Separated Labeled Slice Boxes */}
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
								) : visibleTableSlices.length > 0 ? (
									<g data-testid="crew-diorama-fractured-cubes">
										{/* Dashed fracture drop-rays from Idea Cloud down onto each cut Slice Box */}
										{showIdeaCloud && (
											<g data-testid="crew-diorama-fracture-rays" opacity={0.72}>
												{visibleTableSlices.map((sl, sIdx) => {
													const slot = tableCubeSlot(sIdx, visibleTableSlices.length);
													const targetPt = isoProject(
														h.u + slot.uOff + slot.size / 2,
														h.v + slot.vOff + slot.size / 2,
														h.dz + 6 + slot.height,
														floorPlan.origin,
														floorPlan.tileW,
														floorPlan.tileH
													);
													const slTokens = getCrewPersonaTokens(
														sl.ownerPersonaId ?? sl.ownerParticipantId ?? 'headhoncho',
														theme,
														colorBlindMode
													);
													return (
														<line
															key={`ray-${sl.id}`}
															x1={cloudCx + (sIdx - (visibleTableSlices.length - 1) / 2) * 12}
															y1={cloudCy + 12}
															x2={targetPt.x}
															y2={targetPt.y}
															stroke={slTokens.solid}
															strokeWidth={1.15}
															strokeDasharray="3 3"
															className={animate ? 'crew-stage-dash' : undefined}
														/>
													);
												})}
											</g>
										)}

										{visibleTableSlices.map((sl, sIdx) => {
											const slTokens = getCrewPersonaTokens(
												sl.ownerPersonaId ?? sl.ownerParticipantId ?? 'headhoncho',
												theme,
												colorBlindMode
											);
											const slot = tableCubeSlot(sIdx, visibleTableSlices.length);
											const cubeFaces = isoPrismFaces(
												h.u + slot.uOff,
												h.v + slot.vOff,
												h.dz + 5,
												slot.size,
												slot.size,
												slot.height,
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
											const labelColor = readableTextOn(textMain, [cubeShading.top], AA_CONTRAST);
											const childSubs = subSlicesByParentId.get(sl.id) ?? [];
											return (
												<g
													key={sl.id}
													className={animate ? 'crew-diorama-slice-pop' : undefined}
													data-testid={`crew-diorama-slice-box-${sl.id}`}
													data-slice-location="huddle"
													data-slice-sub={sl.isSubSlice ? 'true' : 'false'}
													onMouseMove={(e) => {
														e.stopPropagation();
														onShowTooltip(
															{
																title: `${sl.id}: ${sanitizeBoardDisplayText(sl.label)}`,
																subtitle: sl.parentSliceId
																	? `Sub-slice of ${sl.parentSliceId} - queued for dispatch`
																	: 'Cut from Idea Cloud - ready to hand out',
																accentColor: slTokens.solid,
															},
															{ clientX: e.clientX, clientY: e.clientY }
														);
													}}
												>
													{renderIsoPrism(cubeFaces, cubeShading, 0.8)}
													<text
														x={cubeFaces.topCenter.x}
														y={cubeFaces.topCenter.y + 2.4}
														textAnchor="middle"
														fill={labelColor}
														fontSize={sl.id.length > 3 ? 5.6 : 6.4}
														fontWeight={800}
														fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
													>
														{colorBlindMode ? slTokens.glyphSymbol : sl.id.slice(0, 5)}
													</text>
													{childSubs.length > 0 && (
														<g data-testid={`crew-diorama-subslice-split-${sl.id}`}>
															{childSubs.slice(0, 3).map((sub, subIdx) => {
																const subTok = getCrewPersonaTokens(
																	sub.ownerPersonaId ?? sub.ownerParticipantId ?? 'headhoncho',
																	theme,
																	colorBlindMode
																);
																const angle = (-40 + subIdx * 40) * (Math.PI / 180);
																const sx = cubeFaces.topCenter.x + Math.cos(angle) * 16;
																const sy = cubeFaces.topCenter.y - 11 + Math.sin(angle) * 7;
																return (
																	<g key={`hsub-${sub.id}`}>
																		<line
																			x1={cubeFaces.topCenter.x}
																			y1={cubeFaces.topCenter.y - 2}
																			x2={sx}
																			y2={sy}
																			stroke={subTok.solid}
																			strokeWidth={0.95}
																			strokeDasharray="2 2"
																		/>
																		<polygon
																			points={`${sx},${sy - 4.2} ${sx + 4.8},${sy - 1.8} ${sx},${sy + 0.6} ${sx - 4.8},${sy - 1.8}`}
																			fill={subTok.solid}
																			stroke={border}
																			strokeWidth={0.6}
																		/>
																	</g>
																);
															})}
														</g>
													)}
												</g>
											);
										})}

										{extraTableSlices > 0 && (
											<g
												transform={`translate(${tableFaces.topCenter.x + 26}, ${tableFaces.topCenter.y + 12})`}
											>
												<rect
													x={-11}
													y={-6}
													width={22}
													height={12}
													rx={3}
													fill={elevated.background}
													stroke={coordTokens.solid}
													strokeWidth={0.9}
												/>
												<text
													x={0}
													y={2.5}
													textAnchor="middle"
													fill={coordTokens.text}
													fontSize={6.5}
													fontWeight={800}
													fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
												>
													+{extraTableSlices}
												</text>
											</g>
										)}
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

								{/* Big Editorial Idea Cloud above Coordinator Huddle Table while processing/fracturing prompt */}
								{showIdeaCloud && (
									<g
										className={animate ? 'crew-diorama-cloud-float' : undefined}
										data-testid="crew-diorama-idea-cloud"
										data-cloud-state={cloudState}
										data-cloud-cx={cloudCx}
										data-cloud-cy={cloudCy}
									>
										{/* Rising thought dots cleanly clear of Task Monolith, S1 box, and Coordinator portrait */}
										<circle
											cx={cloudCx - 24}
											cy={cloudCy + 24}
											r={2.4}
											fill={elevated.background}
											stroke={coordTokens.solid}
											strokeWidth={0.9}
											data-testid="crew-diorama-cloud-dot-1"
										/>
										<circle
											cx={cloudCx - 16}
											cy={cloudCy + 17}
											r={3.3}
											fill={elevated.background}
											stroke={coordTokens.solid}
											strokeWidth={0.95}
											data-testid="crew-diorama-cloud-dot-2"
										/>
										{/* Soft tinted cloud backdrop */}
										<path
											d={`M ${cloudCx - 42},${cloudCy + 11} C ${cloudCx - 52},${cloudCy + 11} ${cloudCx - 54},${cloudCy - 5} ${cloudCx - 41},${cloudCy - 8} C ${cloudCx - 38},${cloudCy - 21} ${cloudCx - 16},${cloudCy - 24} ${cloudCx - 6},${cloudCy - 15} C ${cloudCx + 5},${cloudCy - 26} ${cloudCx + 28},${cloudCy - 22} ${cloudCx + 32},${cloudCy - 9} C ${cloudCx + 48},${cloudCy - 7} ${cloudCx + 50},${cloudCy + 11} ${cloudCx + 36},${cloudCy + 11} Z`}
											fill={elevated.background}
											stroke={coordTokens.solid}
											strokeWidth={1.35}
											strokeDasharray={cloudState === 'splitting' ? '4 2.5' : undefined}
										/>
										{/* Subtle inner highlight wash */}
										<path
											d={`M ${cloudCx - 38},${cloudCy + 8} C ${cloudCx - 46},${cloudCy + 8} ${cloudCx - 47},${cloudCy - 4} ${cloudCx - 37},${cloudCy - 6} C ${cloudCx - 34},${cloudCy - 16} ${cloudCx - 16},${cloudCy - 19} ${cloudCx - 7},${cloudCy - 12} C ${cloudCx + 3},${cloudCy - 21} ${cloudCx + 23},${cloudCy - 17} ${cloudCx + 27},${cloudCy - 7} C ${cloudCx + 41},${cloudCy - 5} ${cloudCx + 43},${cloudCy + 8} ${cloudCx + 32},${cloudCy + 8} Z`}
											fill={coordTokens.tint}
											opacity={0.45}
										/>
										{/* Prompt Idea Header inside Cloud */}
										<text
											x={cloudCx}
											y={cloudCy - 5}
											textAnchor="middle"
											fill={readableTextOn(textMain, [elevated.background], AA_CONTRAST)}
											fontSize={7.2}
											fontWeight={800}
											fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
										>
											{cloudState === 'thinking'
												? truncateSvgLabel(model.missionTitle || 'IDEA', 14)
												: `SLICING ${Math.max(1, model.slices.length)} BOX${model.slices.length === 1 ? '' : 'ES'}`}
										</text>
										{/* Miniature preview boxes crystallizing inside the Idea Cloud */}
										<g transform={`translate(${cloudCx}, ${cloudCy + 3.5})`}>
											{(cloudPreviewSlices.length > 0
												? cloudPreviewSlices
												: [
														{
															id: 'S1',
															ownerPersonaId: coordinator?.personaId ?? 'headhoncho',
															ownerParticipantId: coordinator?.id ?? 'headhoncho',
														},
													]
											).map((preview, pIdx, arr) => {
												const pTok = getCrewPersonaTokens(
													preview.ownerPersonaId ?? preview.ownerParticipantId ?? 'headhoncho',
													theme,
													colorBlindMode
												);
												const px = (pIdx - (arr.length - 1) / 2) * 14;
												return (
													<g key={`cloud-box-${preview.id}`} transform={`translate(${px}, 0)`}>
														<polygon
															points="0,-4.2 4.6,-2 0,0.2 -4.6,-2"
															fill={blendColors(pTok.solid, bg, 0.14)}
															stroke={border}
															strokeWidth={0.5}
														/>
														<polygon
															points="-4.6,-2 0,0.2 0,4.2 -4.6,2"
															fill={pTok.solid}
															stroke={border}
															strokeWidth={0.5}
														/>
														<polygon
															points="0,0.2 4.6,-2 4.6,2 0,4.2"
															fill={blendColors(pTok.solid, bg, 0.34)}
															stroke={border}
															strokeWidth={0.5}
														/>
													</g>
												);
											})}
										</g>
									</g>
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
						const visibleReviewSlices = inReviewSlices
							.filter(
								(sl) =>
									sl.id !== inTransitSliceId &&
									(!coordinator || sl.holderParticipantId !== coordinator.id)
							)
							.slice(0, 3);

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
								{/* Verifier Isometric Chair & Seated Hero Character behind Inspection Bench (empty while walking!) */}
								{verifier &&
									stationByParticipantId.has(verifier.id) &&
									(() => {
										const st = stationByParticipantId.get(verifier.id)!;
										const away = walkingParticipantId === verifier.id;
										const verMood: CrewHeroMood =
											shockedParticipantId === verifier.id
												? 'shocked'
												: showPushbackArc && !away
													? 'angry'
													: isShipped
														? 'happy'
														: inReviewSlices.length > 0
															? 'working'
															: 'neutral';
										return (
											<g>
												<CrewIsoChair
													x={st.seatPt.x}
													y={st.seatPt.y}
													theme={theme}
													accentColor={verifierTokens.solid}
													empty={away}
													testId={`crew-diorama-chair-${verifier.id}`}
												/>
												{!away && (
													<CrewHeroCharacter
														personaId={verifier.personaId ?? verifier.id}
														mono={verifier.mono}
														subtitle={verifier.subtitle}
														avatarDataUrl={verifier.avatarDataUrl}
														theme={theme}
														colorBlindMode={colorBlindMode}
														x={st.seatPt.x}
														y={st.seatPt.y - 2}
														pose="seated"
														mood={verMood}
														facing={st.seatFacing}
														carrying={verMood === 'angry' ? 'reject_stamp' : 'none'}
														animate={animate}
														testId={`crew-diorama-hero-${verifier.id}`}
													/>
												)}
											</g>
										);
									})()}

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

								{/* Tracked Slice Box(es) currently under inspection on Verifier Bench */}
								{visibleReviewSlices.length > 0 && (
									<g data-testid="crew-diorama-review-cube">
										{visibleReviewSlices.map((revSlice, rIdx) => {
											const revTok = getCrewPersonaTokens(
												revSlice.ownerPersonaId ?? revSlice.ownerParticipantId ?? verifierKey,
												theme,
												colorBlindMode
											);
											const offsetU = visibleReviewSlices.length === 1 ? 0.44 : 0.22 + rIdx * 0.34;
											const offsetV =
												visibleReviewSlices.length === 1 ? 0.4 : 0.32 + (rIdx % 2) * 0.28;
											const revFaces = isoPrismFaces(
												v.u + offsetU,
												v.v + offsetV,
												v.dz,
												visibleReviewSlices.length === 1 ? 0.42 : 0.34,
												visibleReviewSlices.length === 1 ? 0.42 : 0.34,
												revSlice.isSubSlice ? 10 : 14,
												floorPlan.origin,
												floorPlan.tileW,
												floorPlan.tileH
											);
											const revShading = getIsoShading(revTok.solid, bg, textMain, border, isLight);
											return (
												<g
													key={`rev-${revSlice.id}`}
													data-testid={`crew-diorama-slice-box-${revSlice.id}`}
													data-slice-location="verifier"
													data-slice-sub={revSlice.isSubSlice ? 'true' : 'false'}
												>
													{renderIsoPrism(revFaces, revShading, 0.85)}
													<text
														x={revFaces.topCenter.x}
														y={revFaces.topCenter.y + 2.4}
														textAnchor="middle"
														fill={readableTextOn(textMain, [revShading.top], AA_CONTRAST)}
														fontSize={revSlice.id.length > 3 ? 5.6 : 6.5}
														fontWeight={800}
														fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
													>
														{colorBlindMode ? revTok.glyphSymbol : revSlice.id.slice(0, 5)}
													</text>
												</g>
											);
										})}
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
									const matchedSlice = sliceById.get(cube.sliceId) ?? null;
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
										matchedSlice?.isSubSlice ? Math.max(8, cube.dz - 2) : cube.dz,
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
											data-slice-location="pedestal"
											data-slice-sub={matchedSlice?.isSubSlice ? 'true' : 'false'}
										>
											{renderIsoPrism(cFaces, cShading, 0.85)}
											<text
												x={cFaces.topCenter.x}
												y={cFaces.topCenter.y + 2.4}
												textAnchor="middle"
												fill={readableTextOn(textMain, [cShading.top], AA_CONTRAST)}
												fontSize={cube.sliceId.length > 3 ? 5.6 : 6.5}
												fontWeight={800}
												fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
											>
												{colorBlindMode ? cTokens.glyphSymbol : cube.sliceId.slice(0, 5)}
											</text>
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
					const isSpotlight = spotlightIds.has(participant.id);
					const isLit = isSpotlight || isSelected || isHovered;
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
						isLit ? pTokens.solid : transparentize(border, floorTop, 0.55),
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

					// Tracked Work Boxes on desk (supports multiple slices & visual sub-slice breakout!)
					const ownedDeskSlices = (slicesByOwnerId.get(participant.id) ?? []).filter(
						(sl) =>
							sl.id !== inTransitSliceId &&
							(sl.status === 'in_flight' ||
								sl.status === 'revising' ||
								sl.status === 'pushback' ||
								(sl.status === 'queued' &&
									(!coordinator || sl.holderParticipantId !== coordinator.id)))
					);
					const visibleDeskSlices = ownedDeskSlices.slice(0, 3);

					// Progress mini-chips reflecting actionCount (up to 4 clean stacked pips)
					const chipCount = Math.min(4, Math.max(0, Math.ceil(participant.actionCount / 2)));

					// Desk-front enamel monogram pin on South-West desk rim (>31px clear of seated portrait head)
					const avatarPt = isoProject(
						desk.u + desk.du * 0.26,
						desk.v + desk.dv * 0.96,
						deskZ + desk.dz - 3,
						floorPlan.origin,
						floorPlan.tileW,
						floorPlan.tileH
					);
					const deskStation = stationByParticipantId.get(participant.id);
					const isHeroAway = walkingParticipantId === participant.id;
					const hasSeatedPortrait =
						!isHeroAway && isRasterPortraitDataUrl(participant.avatarDataUrl);
					const quietMonogramPin = hasSeatedPortrait && !isSelected && !isHovered;
					const heroMood: CrewHeroMood =
						shockedParticipantId === participant.id
							? 'shocked'
							: slice?.status === 'pushback'
								? 'shocked'
								: isShipped || slice?.status === 'verified' || slice?.status === 'shipped'
									? 'happy'
									: isLit
										? 'working'
										: 'neutral';

					return (
						<g
							key={prop.id}
							opacity={dimmed ? 0.3 : isSpotlight ? 1 : 0.72}
							data-testid={`crew-diorama-desk-${participant.id}`}
							data-desk-lit={isLit ? 'true' : 'false'}
							data-desk-spotlight={isSpotlight ? 'true' : 'false'}
							data-desk-wing={desk.wing}
							{...bindStationHandlers(participant.id, {
								title: participant.displayName,
								subtitle: `${participant.statusLabel} - ${participant.actionCount} actions`,
								detail: participant.latestVerb ?? slice?.label ?? participant.roleSummary,
								accentColor: pTokens.solid,
							})}
						>
							{/* Assigned Isometric Desk Chair & Illustrated Hero Character (chair stays visibly empty while walking) */}
							{deskStation && (
								<g>
									<CrewIsoChair
										x={deskStation.seatPt.x}
										y={deskStation.seatPt.y - deskZ}
										theme={theme}
										accentColor={pTokens.solid}
										empty={isHeroAway}
										testId={`crew-diorama-chair-${participant.id}`}
									/>
									{!isHeroAway && (
										<CrewHeroCharacter
											personaId={participant.personaId ?? participant.id}
											mono={participant.mono}
											subtitle={participant.subtitle}
											avatarDataUrl={participant.avatarDataUrl}
											theme={theme}
											colorBlindMode={colorBlindMode}
											x={deskStation.seatPt.x}
											y={deskStation.seatPt.y - deskZ - 2}
											pose="seated"
											mood={heroMood}
											facing={deskStation.seatFacing}
											animate={animate}
											scale={seatedHeroScale}
											testId={`crew-diorama-hero-${participant.id}`}
										/>
									)}
								</g>
							)}

							{/* Isometric Desk Slab */}
							{renderIsoPrism(deskFaces, deskShading, isLit ? 1.5 : 0.85)}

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

							{/* Active Tracked Slice Box(es) & Visual Sub-Slice Breakout on Desk */}
							{visibleDeskSlices.length > 0 && (
								<g data-testid={`crew-diorama-work-cube-${participant.id}`}>
									{visibleDeskSlices.map((dSlice, dIdx) => {
										const count = visibleDeskSlices.length;
										const [uRatio, vRatio] =
											count === 1
												? [0.38, 0.4]
												: count === 2
													? dIdx === 0
														? [0.18, 0.42]
														: [0.48, 0.4]
													: dIdx === 0
														? [0.12, 0.44]
														: dIdx === 1
															? [0.4, 0.34]
															: [0.58, 0.56];
										const uOff = desk.du * uRatio;
										const vOff = desk.dv * vRatio;
										const cubeSize =
											count >= 3 ? 0.23 : count === 2 ? 0.26 : dSlice.isSubSlice ? 0.3 : 0.36;
										const cubeH =
											count >= 3 ? (dSlice.isSubSlice ? 8.5 : 10.5) : dSlice.isSubSlice ? 9.5 : 13;
										const dFaces = isoPrismFaces(
											desk.u + uOff,
											desk.v + vOff,
											deskZ + desk.dz,
											cubeSize,
											cubeSize,
											cubeH,
											floorPlan.origin,
											floorPlan.tileW,
											floorPlan.tileH
										);
										const dColor = dSlice.status === 'pushback' ? errColor : pTokens.solid;
										const dShading = getIsoShading(dColor, bg, textMain, border, isLight);
										const childSubSlices = subSlicesByParentId.get(dSlice.id) ?? [];
										return (
											<g
												key={`desk-slice-${dSlice.id}`}
												className={
													animate && dSlice.isSubSlice ? 'crew-diorama-slice-pop' : undefined
												}
												data-testid={`crew-diorama-slice-box-${dSlice.id}`}
												data-slice-location="desk"
												data-slice-sub={dSlice.isSubSlice ? 'true' : 'false'}
												data-slice-u-min={Math.round(uOff * 1000) / 1000}
												data-slice-u-max={Math.round((uOff + cubeSize) * 1000) / 1000}
												data-slice-v-min={Math.round(vOff * 1000) / 1000}
												data-slice-v-max={Math.round((vOff + cubeSize) * 1000) / 1000}
												data-desk-du={desk.du}
												data-desk-dv={desk.dv}
												onMouseMove={(e) => {
													e.stopPropagation();
													onShowTooltip(
														{
															title: `${dSlice.id}: ${sanitizeBoardDisplayText(dSlice.label)}`,
															subtitle: dSlice.parentSliceId
																? `Sub-slice of ${dSlice.parentSliceId} - ${dSlice.status}`
																: `${participant.displayName} - ${dSlice.status}`,
															accentColor: dColor,
														},
														{ clientX: e.clientX, clientY: e.clientY }
													);
												}}
											>
												{renderIsoPrism(dFaces, dShading, 0.8)}
												<text
													x={dFaces.topCenter.x}
													y={dFaces.topCenter.y + 2.4}
													textAnchor="middle"
													fill={readableTextOn(textMain, [dShading.top], AA_CONTRAST)}
													fontSize={dSlice.id.length > 3 ? 5.5 : 6.4}
													fontWeight={800}
													fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
												>
													{colorBlindMode ? pTokens.glyphSymbol : dSlice.id.slice(0, 5)}
												</text>

												{/* Visual Sub-Slice Breakout fanned North-West clear of the North-East lampHead */}
												{childSubSlices.length > 0 && (
													<g
														className={animate ? 'crew-diorama-slice-pop' : undefined}
														data-testid={`crew-diorama-subslice-split-${dSlice.id}`}
													>
														{childSubSlices.slice(0, 3).map((sub, subIdx, arr) => {
															const subTok = getCrewPersonaTokens(
																sub.ownerPersonaId ?? sub.ownerParticipantId ?? participant.id,
																theme,
																colorBlindMode
															);
															const angleDeg =
																arr.length === 1
																	? -118
																	: arr.length === 2
																		? -138 + subIdx * 40
																		: -150 + subIdx * 32;
															const spreadAngle = (angleDeg * Math.PI) / 180;
															const sx =
																Math.round(
																	(dFaces.topCenter.x + Math.cos(spreadAngle) * 16) * 100
																) / 100;
															const sy =
																Math.round(
																	(dFaces.topCenter.y - 14 + Math.sin(spreadAngle) * 9) * 100
																) / 100;
															return (
																<g
																	key={`dsub-${sub.id}`}
																	data-testid={`crew-diorama-subslice-cube-${sub.id}`}
																	data-sub-x={sx}
																	data-sub-y={sy}
																>
																	<line
																		x1={dFaces.topCenter.x}
																		y1={dFaces.topCenter.y - 3}
																		x2={sx}
																		y2={sy}
																		stroke={subTok.solid}
																		strokeWidth={1.05}
																		strokeDasharray="2.5 2"
																	/>
																	<polygon
																		points={`${sx},${sy - 4.4} ${sx + 5.2},${sy - 1.8} ${sx},${sy + 0.8} ${sx - 5.2},${sy - 1.8}`}
																		fill={blendColors(subTok.solid, bg, 0.12)}
																		stroke={border}
																		strokeWidth={0.6}
																	/>
																	<polygon
																		points={`${sx - 5.2},${sy - 1.8} ${sx},${sy + 0.8} ${sx},${sy + 5.2} ${sx - 5.2},${sy + 2.6}`}
																		fill={subTok.solid}
																		stroke={border}
																		strokeWidth={0.6}
																	/>
																	<polygon
																		points={`${sx},${sy + 0.8} ${sx + 5.2},${sy - 1.8} ${sx + 5.2},${sy + 2.6} ${sx},${sy + 5.2}`}
																		fill={blendColors(subTok.solid, bg, 0.32)}
																		stroke={border}
																		strokeWidth={0.6}
																	/>
																</g>
															);
														})}
													</g>
												)}
											</g>
										);
									})}
								</g>
							)}

							{/* Architectural Desk Lamp Post + Head (North-East corner) */}
							<g
								data-testid={`crew-diorama-lamp-${participant.id}`}
								data-lamp-head-x={lampHead.x}
								data-lamp-head-y={lampHead.y}
							>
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

							{/* Recessed Desk-Front Enamel Monogram Pin (quiet when portrait is seated, bold when empty/selected) */}
							<g
								data-testid={`crew-diorama-avatar-${participant.id}`}
								opacity={quietMonogramPin ? 0.48 : 1}
							>
								<circle
									cx={avatarPt.x}
									cy={avatarPt.y}
									r={quietMonogramPin ? 4.6 : 5.8}
									fill={isSelected ? pTokens.solid : elevated.background}
									stroke={pTokens.solid}
									strokeWidth={quietMonogramPin ? 0.85 : 1.4}
								/>
								<text
									x={avatarPt.x}
									y={avatarPt.y + (quietMonogramPin ? 1.7 : 2.1)}
									textAnchor="middle"
									fill={
										isSelected ? readableTextOn(bg, [pTokens.solid], AA_CONTRAST) : pTokens.text
									}
									fontSize={quietMonogramPin ? 4.5 : 5.4}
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
			{/* LAYER 3B: Animated Walking Hero Character (Handoff / Feedback /  */}
			{/*           Cartoonish Rejection Displeasure at Recipient's Desk)  */}
			{/* ================================================================ */}
			{activeWalk && (
				<g
					key={`walk-${activeWalk.beatId}-${activeWalk.walker.id}-${activeWalk.targetParticipantId ?? 'pedestal'}`}
					className={animate ? 'crew-diorama-walker' : undefined}
					style={animate ? activeWalk.walkVars : undefined}
					data-testid={`crew-diorama-walker-${activeWalk.walker.id}`}
					data-walker-rejection={activeWalk.isRejection ? 'true' : 'false'}
					data-walker-return={activeWalk.isReturningToCoordinator ? 'true' : 'false'}
				>
					<CrewHeroCharacter
						personaId={activeWalk.walker.personaId ?? activeWalk.walker.id}
						mono={activeWalk.walker.mono}
						subtitle={activeWalk.walker.subtitle}
						avatarDataUrl={activeWalk.walker.avatarDataUrl}
						theme={theme}
						colorBlindMode={colorBlindMode}
						x={activeWalk.destPt.x}
						y={activeWalk.destPt.y}
						pose={animate ? 'walking' : 'standing'}
						mood={activeWalk.mood}
						facing={activeWalk.facing}
						carrying={activeWalk.carrying}
						carryingColor={activeWalk.carryingColor}
						carryingSliceId={activeWalk.carryingSliceId}
						rejectionBurstLabel={activeWalk.burstLabel}
						animate={animate}
						scale={1.12}
						testId={`crew-diorama-hero-${activeWalk.walker.id}`}
					/>
				</g>
			)}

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
					{/* Slim Opaque Elevated Apex Badge lifted clear of angry walker */}
					<rect
						x={pushbackArcGeometry.apexX - 27}
						y={pushbackArcGeometry.apexY - 14}
						width={54}
						height={15}
						rx={4}
						fill={elevated.background}
						stroke={errColor}
						strokeWidth={1.25}
					/>
					<text
						x={pushbackArcGeometry.apexX}
						y={pushbackArcGeometry.apexY - 4}
						textAnchor="middle"
						fill={readableTextOn(errColor, [elevated.background], AA_CONTRAST)}
						fontSize={7.5}
						fontWeight={800}
						fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
					>
						{pushbackArcGeometry.label}
					</text>
				</g>
			)}

			{/* ================================================================ */}
			{/* LAYER 5: Top-Most HUD Overlays (Stage Banner, Mezzanine &        */}
			{/*          Spotlight Nameplates - never occluded by active props)  */}
			{/* ================================================================ */}
			<g data-testid="crew-diorama-layer-overlays">
				{/* Top-Right Studio Stage Stepper Banner: Plan -> Work -> Verify/Ship */}
				<g
					data-testid="crew-diorama-stage-banner"
					data-diorama-stage={dioramaStage}
					transform="translate(772, 12)"
				>
					<rect
						x={0}
						y={0}
						width={290}
						height={26}
						rx={7}
						fill={elevated.background}
						stroke={activeStageColor}
						strokeWidth={1.15}
					/>
					{(
						[
							{
								key: 'planning',
								label: '1 PLAN',
								color: planningAccent,
								x: 4,
								w: 88,
								active: dioramaStage === 'planning',
								done: dioramaStage !== 'planning',
							},
							{
								key: 'execution',
								label: '2 WORK',
								color: executionAccent,
								x: 98,
								w: 88,
								active: dioramaStage === 'execution',
								done: dioramaStage === 'verification' || dioramaStage === 'delivered',
							},
							{
								key: 'verification',
								label: dioramaStage === 'delivered' ? '3 SHIPPED' : '3 VERIFY',
								color: dioramaStage === 'delivered' ? okColor : verificationAccent,
								x: 192,
								w: 94,
								active: dioramaStage === 'verification' || dioramaStage === 'delivered',
								done: dioramaStage === 'delivered',
							},
						] as const
					).map((seg, idx) => {
						const segFill = seg.active
							? seg.color
							: seg.done
								? transparentize(seg.color, elevated.background, 0.16)
								: 'transparent';
						const segText = seg.active
							? readableTextOn(bg, [seg.color], AA_CONTRAST)
							: seg.done
								? readableTextOn(seg.color, [elevated.background], AA_CONTRAST)
								: textDim;
						return (
							<g
								key={seg.key}
								data-testid={`crew-diorama-stage-seg-${seg.key}`}
								data-stage-active={seg.active ? 'true' : 'false'}
							>
								<rect
									x={seg.x}
									y={3}
									width={seg.w}
									height={20}
									rx={5}
									fill={segFill}
									stroke={seg.active || seg.done ? seg.color : 'none'}
									strokeWidth={seg.active ? 0 : 0.8}
								/>
								{seg.active && (
									<circle
										cx={seg.x + 11}
										cy={13}
										r={2.6}
										fill={segText}
										className={animate ? 'crew-stage-pulse' : undefined}
									/>
								)}
								<text
									x={seg.x + seg.w / 2 + (seg.active ? 4 : 0)}
									y={16}
									textAnchor="middle"
									fill={segText}
									fontSize={8.2}
									fontWeight={seg.active ? 900 : 700}
									letterSpacing="0.04em"
									fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
								>
									{seg.label}
								</text>
								{idx < 2 && (
									<text
										x={seg.x + seg.w + 3}
										y={15.5}
										textAnchor="middle"
										fill={textDim}
										fontSize={8}
										fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
									>
										&gt;
									</text>
								)}
							</g>
						);
					})}
				</g>

				{/* Mezzanine Bench Row (N > 8 overflow personas cleanly isolated at top-left HUD layer) */}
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

				{/* Fixed Station Spotlight Nameplates (Huddle, Verifier, Pedestal) */}
				{[
					{
						id: 'huddle',
						rect: floorPlan.huddle.nameplateRect,
						label: coordinator ? truncateSvgLabel(coordinator.displayName, 11) : 'HUDDLE',
						accent: coordTokens.solid,
						border: coordTokens.border,
						participantId: coordinator?.id ?? null,
						visible: Boolean(coordinator && spotlightIds.has(coordinator.id)),
					},
					{
						id: 'verifier',
						rect: floorPlan.verifier.nameplateRect,
						label: verifier ? truncateSvgLabel(verifier.displayName, 11) : 'VERIFY',
						accent: showPushbackArc ? errColor : verifierTokens.solid,
						border: showPushbackArc ? errColor : verifierTokens.border,
						participantId: verifier?.id ?? null,
						visible: Boolean(
							verifier &&
							(spotlightIds.has(verifier.id) || showPushbackArc || inReviewSlices.length > 0)
						),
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
						visible: isShipped || focusBeat?.phase === 'verified',
					},
				]
					.filter((st) => st.visible)
					.map((st) => {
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

				{/* Specialist Desk Spotlight Nameplates (ONLY shown for active/interacting/hovered/selected agents!) */}
				{floorPlan.desks.map((desk) => {
					const p = participantById.get(desk.participantId);
					if (!p || !spotlightIds.has(p.id)) return null;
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
			</g>
		</svg>
	);
}
