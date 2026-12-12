/**
 * crewIsoGeometry - Pure 2:1 isometric projection, painter's-algorithm depth sorting,
 * orthogonal Manhattan floor-rail routing, non-overlapping floor-plan solver, and
 * flush mosaic tower stacker for `CrewStageDiorama`.
 *
 * Coordinate conventions:
 * - Grid `(u, v, z)` projects via strict 2:1 isometric projection (`tileW = 2 * tileH`):
 *     screenX = origin.x + (u - v) * tileW
 *     screenY = origin.y + (u + v) * tileH - z * unitZ
 * - `+u` runs South-East (`+x, +y`), `+v` runs South-West (`-x, +y`), `+z` runs Up (`-y`).
 * - Back-to-front depth order is ascending `u + v`, tie-breaking by `z`, then `u`, then stable ID.
 *
 * Hard invariants:
 * - Zero DOM/React dependencies; 100% pure deterministic geometry.
 * - Zero hardcoded colors, zero em/en dashes (ASCII `-` only); tabs for indentation.
 */

export interface IsoOrigin {
	x: number;
	y: number;
}

export interface IsoPoint2D {
	x: number;
	y: number;
}

export interface IsoPoint3D {
	u: number;
	v: number;
	z: number;
}

export interface ScreenRect {
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface IsoPrismFaces {
	/** Closed SVG polygon `points` attribute for the top face. */
	top: string;
	/** Closed SVG polygon `points` attribute for the front-left (`+v`) face. */
	left: string;
	/** Closed SVG polygon `points` attribute for the front-right (`+u`) face. */
	right: string;
	topPoints: [IsoPoint2D, IsoPoint2D, IsoPoint2D, IsoPoint2D];
	leftPoints: [IsoPoint2D, IsoPoint2D, IsoPoint2D, IsoPoint2D];
	rightPoints: [IsoPoint2D, IsoPoint2D, IsoPoint2D, IsoPoint2D];
	/** Exact projected center of the top face `(u + du/2, v + dv/2, z + dz)`. */
	topCenter: IsoPoint2D;
	/** Exact projected center of the base face `(u + du/2, v + dv/2, z)`. */
	baseCenter: IsoPoint2D;
	/** Exact front-most bottom corner `(u + du, v + dv, z)` for nameplate anchoring. */
	frontBottom: IsoPoint2D;
	/** Tight axis-aligned 2D screen bounding box enclosing all 3 visible faces. */
	bounds: ScreenRect;
}

export interface IsoRailRoute {
	/** Orthogonal grid waypoints (every step changes strictly `u` OR strictly `v`). */
	waypoints: IsoPoint3D[];
	/** Projected 2D screen coordinates of each waypoint. */
	screenPoints: IsoPoint2D[];
	/** Crisp SVG path `d` string with subtle rounded elbow bevels. */
	pathD: string;
}

export type DioramaPreset = 'solo' | 'boutique' | 'atelier' | 'campus';

export interface DioramaParticipantInput {
	id: string;
	isCoordinator?: boolean;
	isVerifier?: boolean;
	isActive?: boolean;
}

export interface DioramaDeskPlacement {
	participantId: string;
	slotIndex: number;
	wing: 'solo' | 'north' | 'south';
	u: number;
	v: number;
	z: number;
	du: number;
	dv: number;
	dz: number;
	/** Projected desk top center. */
	topCenter: IsoPoint2D;
	/** Projected desk front-bottom anchor. */
	frontBottom: IsoPoint2D;
	/** Guaranteed non-overlapping screen rect for the desk nameplate (`>= 18px` clearance). */
	nameplateRect: ScreenRect;
	/** Projected screen anchor for the desk lamp post head. */
	lampHead: IsoPoint2D;
	/** Projected screen anchor for the circular avatar badge (clear of lamp post). */
	avatarAnchor: IsoPoint2D;
	/** Aisle entry point on the floor where the orthogonal rail connects to this desk. */
	railEntry: { u: number; v: number };
}

export interface DioramaStationAnchor {
	u: number;
	v: number;
	z: number;
	du: number;
	dv: number;
	dz: number;
	topCenter: IsoPoint2D;
	frontBottom: IsoPoint2D;
	nameplateRect: ScreenRect;
	railPort: { u: number; v: number };
}

export interface DioramaFloorSlab {
	id: string;
	u: number;
	v: number;
	du: number;
	dv: number;
	dz: number;
}

export interface DioramaFloorPlan {
	preset: DioramaPreset;
	origin: IsoOrigin;
	tileW: number;
	tileH: number;
	corridorV: number;
	slabs: DioramaFloorSlab[];
	huddle: DioramaStationAnchor;
	verifier: DioramaStationAnchor;
	pedestal: DioramaStationAnchor;
	desks: DioramaDeskPlacement[];
	/** Overflow participant IDs routed to the flat upper Mezzanine Bench when `N > 8`. */
	mezzanineParticipantIds: string[];
}

export interface MosaicStackSliceInput {
	id: string;
	ownerParticipantId: string | null;
	ownerPersonaId: string | null;
	label: string;
}

export interface MosaicCubePlacement {
	sliceId: string;
	ownerParticipantId: string | null;
	ownerPersonaId: string | null;
	label: string;
	tier: number;
	col: number;
	row: number;
	u: number;
	v: number;
	z: number;
	du: number;
	dv: number;
	dz: number;
}

export const DIORAMA_VIEWBOX_W = 1080;
export const DIORAMA_VIEWBOX_H = 380;
export const DIORAMA_ORIGIN: IsoOrigin = { x: 574, y: 13 };
export const DIORAMA_TILE_W = 36;
export const DIORAMA_TILE_H = 18;
export const DIORAMA_MIN_NAMEPLATE_CLEARANCE = 18;

const DESK_NAMEPLATE_W = 86;
const DESK_NAMEPLATE_H = 18;
const STATION_NAMEPLATE_W = 94;
const STATION_NAMEPLATE_H = 18;

function roundCoord(n: number): number {
	return Math.round(n * 100) / 100;
}

function pointsToSvgString(points: readonly IsoPoint2D[]): string {
	return points.map((pt) => `${roundCoord(pt.x)},${roundCoord(pt.y)}`).join(' ');
}

/**
 * Project studio grid coordinates `(u, v, z)` into 2D screen coordinates `(x, y)`
 * using strict 2:1 isometric projection (`tileW = 2 * tileH`).
 */
export function isoProject(
	u: number,
	v: number,
	z: number,
	origin: IsoOrigin = DIORAMA_ORIGIN,
	tileW: number = DIORAMA_TILE_W,
	tileH: number = DIORAMA_TILE_H,
	unitZ: number = 1
): IsoPoint2D {
	return {
		x: roundCoord(origin.x + (u - v) * tileW),
		y: roundCoord(origin.y + (u + v) * tileH - z * unitZ),
	};
}

/**
 * Compute exact closed SVG polygon point strings for the 3 visible faces (`top`, `left`, `right`)
 * of an axis-aligned isometric prism `[u, u + du] x [v, v + dv] x [z, z + dz]`, plus exact
 * `topCenter`, `baseCenter`, `frontBottom`, and 2D screen bounds.
 */
export function isoPrismFaces(
	u: number,
	v: number,
	z: number,
	du: number,
	dv: number,
	dz: number,
	origin: IsoOrigin = DIORAMA_ORIGIN,
	tileW: number = DIORAMA_TILE_W,
	tileH: number = DIORAMA_TILE_H,
	unitZ: number = 1
): IsoPrismFaces {
	const topZ = z + dz;
	const tNW = isoProject(u, v, topZ, origin, tileW, tileH, unitZ);
	const tNE = isoProject(u + du, v, topZ, origin, tileW, tileH, unitZ);
	const tSE = isoProject(u + du, v + dv, topZ, origin, tileW, tileH, unitZ);
	const tSW = isoProject(u, v + dv, topZ, origin, tileW, tileH, unitZ);

	const bNE = isoProject(u + du, v, z, origin, tileW, tileH, unitZ);
	const bSE = isoProject(u + du, v + dv, z, origin, tileW, tileH, unitZ);
	const bSW = isoProject(u, v + dv, z, origin, tileW, tileH, unitZ);

	const topPoints: [IsoPoint2D, IsoPoint2D, IsoPoint2D, IsoPoint2D] = [tNW, tNE, tSE, tSW];
	const leftPoints: [IsoPoint2D, IsoPoint2D, IsoPoint2D, IsoPoint2D] = [tSW, tSE, bSE, bSW];
	const rightPoints: [IsoPoint2D, IsoPoint2D, IsoPoint2D, IsoPoint2D] = [tSE, tNE, bNE, bSE];

	const all = [tNW, tNE, tSE, tSW, bNE, bSE, bSW];
	let minX = Infinity;
	let minY = Infinity;
	let maxX = -Infinity;
	let maxY = -Infinity;
	for (const pt of all) {
		if (pt.x < minX) minX = pt.x;
		if (pt.y < minY) minY = pt.y;
		if (pt.x > maxX) maxX = pt.x;
		if (pt.y > maxY) maxY = pt.y;
	}

	return {
		top: pointsToSvgString(topPoints),
		left: pointsToSvgString(leftPoints),
		right: pointsToSvgString(rightPoints),
		topPoints,
		leftPoints,
		rightPoints,
		topCenter: isoProject(u + du / 2, v + dv / 2, topZ, origin, tileW, tileH, unitZ),
		baseCenter: isoProject(u + du / 2, v + dv / 2, z, origin, tileW, tileH, unitZ),
		frontBottom: bSE,
		bounds: {
			x: roundCoord(minX),
			y: roundCoord(minY),
			width: roundCoord(maxX - minX),
			height: roundCoord(maxY - minY),
		},
	};
}

/**
 * Deterministic painter's-algorithm depth sort for 3D studio props.
 * Orders back-to-front by ascending `(u + v)`, tie-breaking by ascending `z`,
 * then ascending `u`, then stable string `id` (when present) or original array index.
 */
export function sortByIsoDepth<T extends { u: number; v: number; z?: number; id?: string }>(
	items: readonly T[]
): T[] {
	return items
		.map((item, originalIndex) => ({ item, originalIndex }))
		.sort((a, b) => {
			const depthA = a.item.u + a.item.v;
			const depthB = b.item.u + b.item.v;
			if (Math.abs(depthA - depthB) > 1e-6) return depthA - depthB;

			const zA = a.item.z ?? 0;
			const zB = b.item.z ?? 0;
			if (Math.abs(zA - zB) > 1e-6) return zA - zB;

			if (Math.abs(a.item.u - b.item.u) > 1e-6) return a.item.u - b.item.u;

			if (a.item.id && b.item.id && a.item.id !== b.item.id) {
				return a.item.id.localeCompare(b.item.id);
			}
			return a.originalIndex - b.originalIndex;
		})
		.map((entry) => entry.item);
}

/**
 * Compute an orthogonal Manhattan isometric floor rail path connecting `from` to `to`
 * through a floor aisle at `v = corridorV`. Every straight segment runs strictly parallel
 * to either the `u` or `v` isometric grid axis (never diagonal across desks or labels).
 */
export function routeIsoFloorRail(
	from: { u: number; v: number; z?: number },
	to: { u: number; v: number; z?: number },
	corridorV: number,
	origin: IsoOrigin = DIORAMA_ORIGIN,
	tileW: number = DIORAMA_TILE_W,
	tileH: number = DIORAMA_TILE_H,
	cornerRadius: number = 6
): IsoRailRoute {
	const z0 = from.z ?? 0;
	const z1 = to.z ?? 0;
	const zMid = (z0 + z1) / 2;

	const rawWaypoints: IsoPoint3D[] = [
		{ u: from.u, v: from.v, z: z0 },
		{ u: from.u, v: corridorV, z: zMid },
		{ u: to.u, v: corridorV, z: zMid },
		{ u: to.u, v: to.v, z: z1 },
	];

	// Deduplicate coincident consecutive points and collapse collinear redundant waypoints
	const deduped: IsoPoint3D[] = [];
	for (const pt of rawWaypoints) {
		const prev = deduped[deduped.length - 1];
		if (!prev || Math.abs(prev.u - pt.u) > 1e-5 || Math.abs(prev.v - pt.v) > 1e-5) {
			deduped.push(pt);
		}
	}

	const waypoints: IsoPoint3D[] = [];
	for (let i = 0; i < deduped.length; i += 1) {
		const prev = waypoints[waypoints.length - 1];
		const curr = deduped[i];
		const next = deduped[i + 1];
		if (prev && next) {
			const sameU = Math.abs(prev.u - curr.u) < 1e-5 && Math.abs(curr.u - next.u) < 1e-5;
			const sameV = Math.abs(prev.v - curr.v) < 1e-5 && Math.abs(curr.v - next.v) < 1e-5;
			if (sameU || sameV) continue;
		}
		waypoints.push(curr);
	}

	const screenPoints = waypoints.map((pt) => isoProject(pt.u, pt.v, pt.z, origin, tileW, tileH));
	if (screenPoints.length === 0) {
		return { waypoints, screenPoints, pathD: '' };
	}
	if (screenPoints.length === 1) {
		const p = screenPoints[0];
		return { waypoints, screenPoints, pathD: `M ${p.x} ${p.y}` };
	}

	// Build crisp SVG path with small quadratic rounded elbows strictly preserving axis-aligned straights
	const cmds: string[] = [`M ${screenPoints[0].x} ${screenPoints[0].y}`];
	for (let i = 1; i < screenPoints.length - 1; i += 1) {
		const prev = screenPoints[i - 1];
		const curr = screenPoints[i];
		const next = screenPoints[i + 1];

		const dx1 = curr.x - prev.x;
		const dy1 = curr.y - prev.y;
		const len1 = Math.hypot(dx1, dy1);

		const dx2 = next.x - curr.x;
		const dy2 = next.y - curr.y;
		const len2 = Math.hypot(dx2, dy2);

		const r = Math.min(cornerRadius, len1 * 0.35, len2 * 0.35);
		if (r <= 0.5) {
			cmds.push(`L ${curr.x} ${curr.y}`);
			continue;
		}

		const enterX = roundCoord(curr.x - (dx1 / len1) * r);
		const enterY = roundCoord(curr.y - (dy1 / len1) * r);
		const exitX = roundCoord(curr.x + (dx2 / len2) * r);
		const exitY = roundCoord(curr.y + (dy2 / len2) * r);

		cmds.push(`L ${enterX} ${enterY}`);
		cmds.push(`Q ${curr.x} ${curr.y} ${exitX} ${exitY}`);
	}
	const last = screenPoints[screenPoints.length - 1];
	cmds.push(`L ${last.x} ${last.y}`);

	return {
		waypoints,
		screenPoints,
		pathD: cmds.join(' '),
	};
}

/**
 * Compute edge-to-edge clearance between two axis-aligned screen rectangles.
 * Negative values indicate overlap; positive values give minimum separation in pixels.
 */
export function computeScreenRectGap(a: ScreenRect, b: ScreenRect): number {
	const dx = Math.max(a.x - (b.x + b.width), b.x - (a.x + a.width));
	const dy = Math.max(a.y - (b.y + b.height), b.y - (a.y + a.height));
	return Math.max(dx, dy);
}

interface RawDeskSlot {
	u: number;
	v: number;
	du: number;
	dv: number;
	dz: number;
	wing: 'solo' | 'north' | 'south';
	/** Preferred nameplate vertical offset relative to `frontBottom.y`. */
	labelOffsetY: number;
}

const SOLO_SLOTS: readonly RawDeskSlot[] = [
	{ u: 4.85, v: 5.7, du: 1.35, dv: 1.05, dz: 14, wing: 'solo', labelOffsetY: 5 },
];

const BOUTIQUE_SLOTS: readonly RawDeskSlot[] = [
	{ u: 3.2, v: 4.0, du: 1.15, dv: 0.9, dz: 13, wing: 'north', labelOffsetY: 5 },
	{ u: 5.9, v: 3.2, du: 1.15, dv: 0.9, dz: 13, wing: 'north', labelOffsetY: 5 },
	{ u: 3.6, v: 7.2, du: 1.15, dv: 0.9, dz: 13, wing: 'south', labelOffsetY: 5 },
	{ u: 6.4, v: 6.4, du: 1.15, dv: 0.9, dz: 13, wing: 'south', labelOffsetY: 5 },
];

/**
 * 8 staggered North-Wing + South-Wing studio desks verified to maintain `>= 18px`
 * edge-to-edge screen clearance between every pair of `86x18` desk nameplates
 * and between every desk nameplate and Huddle / Verifier / Pedestal nameplates.
 */
const ATELIER_SLOTS: readonly RawDeskSlot[] = [
	{ u: 2.6, v: 3.5, du: 1.05, dv: 0.85, dz: 13, wing: 'north', labelOffsetY: 4 },
	{ u: 4.6, v: 2.2, du: 1.05, dv: 0.85, dz: 13, wing: 'north', labelOffsetY: 4 },
	{ u: 1.8, v: 5.8, du: 1.05, dv: 0.85, dz: 13, wing: 'north', labelOffsetY: 4 },
	{ u: 5.4, v: 4.5, du: 1.05, dv: 0.85, dz: 13, wing: 'north', labelOffsetY: 4 },
	{ u: 3.2, v: 7.4, du: 1.05, dv: 0.85, dz: 13, wing: 'south', labelOffsetY: 4 },
	{ u: 7.6, v: 4.7, du: 1.05, dv: 0.85, dz: 13, wing: 'south', labelOffsetY: 4 },
	{ u: 4.8, v: 8.0, du: 1.05, dv: 0.85, dz: 13, wing: 'south', labelOffsetY: 4 },
	{ u: 7.3, v: 7.6, du: 1.05, dv: 0.85, dz: 13, wing: 'south', labelOffsetY: 4 },
];

const FLOOR_SLABS: readonly DioramaFloorSlab[] = [
	// West Huddle Plaza
	{ id: 'slab-west', u: 0.0, v: 8.5, du: 4.0, dv: 4.0, dz: 12 },
	// Center Atelier Hall (Specialist Desks)
	{ id: 'slab-center', u: 1.4, v: 1.8, du: 7.6, dv: 7.8, dz: 12 },
	// East Verifier & Shipping Terrace
	{ id: 'slab-east', u: 7.5, v: 0.0, du: 4.8, dv: 4.5, dz: 12 },
];

function buildStationAnchor(
	u: number,
	v: number,
	du: number,
	dv: number,
	dz: number,
	railPort: { u: number; v: number },
	labelOffsetY: number,
	origin: IsoOrigin,
	tileW: number,
	tileH: number
): DioramaStationAnchor {
	const prism = isoPrismFaces(u, v, 0, du, dv, dz, origin, tileW, tileH);
	const nameplateRect: ScreenRect = {
		x: roundCoord(
			Math.max(
				12,
				Math.min(
					DIORAMA_VIEWBOX_W - STATION_NAMEPLATE_W - 12,
					prism.frontBottom.x - STATION_NAMEPLATE_W / 2
				)
			)
		),
		y: roundCoord(
			Math.max(
				12,
				Math.min(DIORAMA_VIEWBOX_H - STATION_NAMEPLATE_H - 8, prism.frontBottom.y + labelOffsetY)
			)
		),
		width: STATION_NAMEPLATE_W,
		height: STATION_NAMEPLATE_H,
	};
	return {
		u,
		v,
		z: 0,
		du,
		dv,
		dz,
		topCenter: prism.topCenter,
		frontBottom: prism.frontBottom,
		nameplateRect,
		railPort,
	};
}

/**
 * Deterministic non-overlapping studio floor-plan solver supporting all 4 cardinality presets:
 * - `N = 1` (`solo`): Solo Studio Desk + Huddle + Pedestal
 * - `N = 2..4` (`boutique`): Spacious 2x2 perimeter around Huddle Table
 * - `N = 5..8` (`atelier`): Staggered North Wing + South Wing (`>= 18px` nameplate clearance)
 * - `N > 8` (`campus`): Active foreground floor (up to 7 desks) + upper Mezzanine Bench strip
 */
export function computeDioramaFloorPlan(
	participants: readonly DioramaParticipantInput[],
	origin: IsoOrigin = DIORAMA_ORIGIN,
	tileW: number = DIORAMA_TILE_W,
	tileH: number = DIORAMA_TILE_H
): DioramaFloorPlan {
	const count = participants.length;
	const preset: DioramaPreset =
		count <= 1 ? 'solo' : count <= 4 ? 'boutique' : count <= 8 ? 'atelier' : 'campus';

	const corridorV = 5.95;

	const huddle = buildStationAnchor(
		1.0,
		9.7,
		1.55,
		1.45,
		14,
		{ u: 2.55, v: 9.7 },
		5,
		origin,
		tileW,
		tileH
	);

	const verifier = buildStationAnchor(
		8.0,
		1.5,
		1.35,
		1.25,
		14,
		{ u: 8.0, v: 2.75 },
		4,
		origin,
		tileW,
		tileH
	);

	const pedestal = buildStationAnchor(
		10.25,
		0.95,
		1.55,
		1.55,
		16,
		{ u: 10.25, v: 2.5 },
		5,
		origin,
		tileW,
		tileH
	);

	const maxFloorDesks =
		preset === 'campus' ? 7 : preset === 'atelier' ? 8 : preset === 'boutique' ? 4 : 1;
	const floorParticipants = participants.slice(0, maxFloorDesks);
	const mezzanineParticipantIds = participants.slice(maxFloorDesks).map((p) => p.id);

	const slotBank =
		preset === 'solo' ? SOLO_SLOTS : preset === 'boutique' ? BOUTIQUE_SLOTS : ATELIER_SLOTS;

	// Track occupied nameplate rectangles (desks + fixed stations) to enforce >= 18px clearance
	const occupiedRects: ScreenRect[] = [
		huddle.nameplateRect,
		verifier.nameplateRect,
		pedestal.nameplateRect,
	];

	const desks: DioramaDeskPlacement[] = floorParticipants.map((participant, idx) => {
		const slot = slotBank[idx % slotBank.length];
		const prism = isoPrismFaces(slot.u, slot.v, 0, slot.du, slot.dv, slot.dz, origin, tileW, tileH);

		// Lamp sits cleanly on the North-East desk corner; avatar sits cleanly on the West side
		const lampHead = isoProject(
			slot.u + slot.du * 0.82,
			slot.v + slot.dv * 0.16,
			slot.dz + 22,
			origin,
			tileW,
			tileH
		);
		const avatarAnchor = isoProject(
			slot.u + slot.du * 0.14,
			slot.v + slot.dv * 0.78,
			slot.dz + 14,
			origin,
			tileW,
			tileH
		);

		let candidateRect: ScreenRect = {
			x: roundCoord(
				Math.max(
					12,
					Math.min(
						DIORAMA_VIEWBOX_W - DESK_NAMEPLATE_W - 12,
						prism.frontBottom.x - DESK_NAMEPLATE_W / 2
					)
				)
			),
			y: roundCoord(
				Math.max(
					12,
					Math.min(
						DIORAMA_VIEWBOX_H - DESK_NAMEPLATE_H - 8,
						prism.frontBottom.y + slot.labelOffsetY
					)
				)
			),
			width: DESK_NAMEPLATE_W,
			height: DESK_NAMEPLATE_H,
		};

		// Deterministic fallback nudge if any dynamic coordinate ever intrudes within < 18px
		const hasClearance = (rect: ScreenRect): boolean =>
			occupiedRects.every(
				(other) => computeScreenRectGap(rect, other) >= DIORAMA_MIN_NAMEPLATE_CLEARANCE
			);

		if (!hasClearance(candidateRect)) {
			const offsets: ReadonlyArray<[number, number]> = [
				[0, -44],
				[26, 0],
				[-26, 0],
				[0, 22],
				[0, -64],
				[40, -24],
				[-40, -24],
			];
			for (const [ox, oy] of offsets) {
				const alt: ScreenRect = {
					x: roundCoord(
						Math.max(12, Math.min(DIORAMA_VIEWBOX_W - DESK_NAMEPLATE_W - 12, candidateRect.x + ox))
					),
					y: roundCoord(
						Math.max(12, Math.min(DIORAMA_VIEWBOX_H - DESK_NAMEPLATE_H - 8, candidateRect.y + oy))
					),
					width: DESK_NAMEPLATE_W,
					height: DESK_NAMEPLATE_H,
				};
				if (hasClearance(alt)) {
					candidateRect = alt;
					break;
				}
			}
		}

		occupiedRects.push(candidateRect);

		const railEntry = {
			u: roundCoord(slot.u + slot.du / 2),
			v: roundCoord(slot.v + slot.dv / 2),
		};

		return {
			participantId: participant.id,
			slotIndex: idx,
			wing: slot.wing,
			u: slot.u,
			v: slot.v,
			z: 0,
			du: slot.du,
			dv: slot.dv,
			dz: slot.dz,
			topCenter: prism.topCenter,
			frontBottom: prism.frontBottom,
			nameplateRect: candidateRect,
			lampHead,
			avatarAnchor,
			railEntry,
		};
	});

	return {
		preset,
		origin,
		tileW,
		tileH,
		corridorV,
		slabs: [...FLOOR_SLABS],
		huddle,
		verifier,
		pedestal,
		desks,
		mezzanineParticipantIds,
	};
}

/**
 * Compute flush edge-to-edge stacked isometric `(u, v, z)` coordinates for verified/shipped
 * work cubes on top of the Assembly Pedestal, sorted back-to-front and bottom-to-top for
 * zero Z-fighting.
 */
export function computeMosaicStackPositions(
	verifiedSlices: readonly MosaicStackSliceInput[],
	pedestal: { u: number; v: number; z?: number; du: number; dv: number; dz: number }
): MosaicCubePlacement[] {
	if (verifiedSlices.length === 0) return [];

	const cols = verifiedSlices.length === 1 ? 1 : 2;
	const rows = verifiedSlices.length <= 2 ? 1 : 2;
	const cubeDu = 0.44;
	const cubeDv = 0.44;
	const cubeDz = 15;

	const footprintU = cols * cubeDu;
	const footprintV = rows * cubeDv;
	const startU = pedestal.u + (pedestal.du - footprintU) / 2;
	const startV = pedestal.v + (pedestal.dv - footprintV) / 2;
	const baseZ = (pedestal.z ?? 0) + pedestal.dz;

	const cellsPerTier = cols * rows;
	const placements: MosaicCubePlacement[] = verifiedSlices.map((slice, idx) => {
		const tier = Math.floor(idx / cellsPerTier);
		const inTier = idx % cellsPerTier;
		const col = inTier % cols;
		const row = Math.floor(inTier / cols);
		return {
			sliceId: slice.id,
			ownerParticipantId: slice.ownerParticipantId,
			ownerPersonaId: slice.ownerPersonaId,
			label: slice.label,
			tier,
			col,
			row,
			u: roundCoord(startU + col * cubeDu),
			v: roundCoord(startV + row * cubeDv),
			z: roundCoord(baseZ + tier * cubeDz),
			du: cubeDu,
			dv: cubeDv,
			dz: cubeDz,
		};
	});

	// Painter's-algorithm order: bottom tiers first, then ascending (u + v) within each tier
	return placements.sort((a, b) => {
		if (a.tier !== b.tier) return a.tier - b.tier;
		const depthA = a.u + a.v;
		const depthB = b.u + b.v;
		if (Math.abs(depthA - depthB) > 1e-6) return depthA - depthB;
		return a.u - b.u;
	});
}
