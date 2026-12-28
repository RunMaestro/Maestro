/**
 * CrewHeroCharacter - Illustrated declarative SVG studio hero characters, isometric chairs,
 * and cartoonish rejection / reaction FX for `CrewStageDiorama`.
 *
 * Hard invariants:
 * - Declarative React JSX `<svg>` primitives only (zero raw HTML, zero external assets).
 * - Zero hardcoded hex colors: every fill & stroke derives strictly from `theme.colors.*`,
 *   `src/shared/colorContrast.ts`, `getCrewPersonaTokens`, and `getCrewSemanticColor`.
 * - All motion classes are strictly gated on `animate` (`!paused && !reducedMotion`).
 * - Zero em/en dashes (ASCII `-` only); tabs for indentation.
 */

import { useId } from 'react';
import type { Theme } from '../../types';
import {
	AA_CONTRAST,
	blendColors,
	readableTextOn,
	transparentize,
} from '../../../shared/colorContrast';
import { getElevatedSurfaceColors } from '../../utils/elevatedSurface';
import { CREW_BUILTIN_PERSONA_CATALOG } from '../../../shared/crew/constants';
import { getCrewPersonaTokens, getCrewSemanticColor, isRasterPortraitDataUrl } from './crewTheme';

export type CrewHeroPose = 'seated' | 'walking' | 'standing';
export type CrewHeroMood = 'neutral' | 'working' | 'happy' | 'angry' | 'shocked';
export type CrewHeroCarry =
	| 'none'
	| 'packet'
	| 'cube'
	| 'completed_cube'
	| 'reject_stamp'
	| 'check';

export interface CrewHeroCharacterProps {
	personaId: string | null;
	mono: string;
	/** Optional active alter-ego ID (e.g. `'ashy-lari'`) for alter-ego-aware vector fallback. */
	alterEgoId?: string | null;
	/** Optional participant subtitle / alter-ego display name (e.g. `'Ashy Lari'`). */
	subtitle?: string | null;
	/** Optional safe raster hero portrait data URL (`png`/`webp`/`jpeg`) from installed Crew persona repos. */
	avatarDataUrl?: string | null;
	theme: Theme;
	colorBlindMode: boolean;
	/** Anchor point (feet/seat base in SVG coordinates). */
	x: number;
	y: number;
	pose: CrewHeroPose;
	mood: CrewHeroMood;
	facing?: 'left' | 'right';
	carrying?: CrewHeroCarry;
	carryingColor?: string;
	/** Optional slice or sub-slice ID stamped onto a carried work box (e.g. `S1`, `S1.1`). */
	carryingSliceId?: string | null;
	/** Optional comic speech text rendered inside the jagged rejection burst when angry. */
	rejectionBurstLabel?: string;
	animate: boolean;
	scale?: number;
	testId?: string;
}

export interface CrewIsoChairProps {
	x: number;
	y: number;
	theme: Theme;
	accentColor: string;
	empty?: boolean;
	testId?: string;
}

/**
 * Compact 2.5D isometric swivel office chair rendered behind/beside each desk.
 * Stays visibly empty whenever the assigned hero gets up to walk to another desk.
 */
export function CrewIsoChair({
	x,
	y,
	theme,
	accentColor,
	empty = false,
	testId,
}: CrewIsoChairProps) {
	const isLight = theme.mode === 'light';
	const seatTop = blendColors(theme.colors.bgSidebar, accentColor, isLight ? 0.18 : 0.24);
	const seatSide = blendColors(theme.colors.bgMain, theme.colors.textDim, 0.32);
	const stemColor = theme.colors.textDim;

	return (
		<g
			transform={`translate(${x}, ${y})`}
			data-testid={testId}
			data-chair-empty={empty ? 'true' : 'false'}
		>
			{/* Caster base */}
			<ellipse cx={0} cy={4} rx={7} ry={3.2} fill={seatSide} opacity={0.55} />
			<line x1={0} y1={-1} x2={0} y2={4} stroke={stemColor} strokeWidth={1.8} />
			{/* Isometric cushion */}
			<polygon
				points="0,-5 8,-1 0,3 -8,-1"
				fill={seatTop}
				stroke={accentColor}
				strokeWidth={0.9}
				strokeLinejoin="round"
			/>
			{/* Curved chair backrest */}
			<path
				d="M -7,-2 L -7,-11 Q 0,-14 7,-11 L 7,-2 Q 0,-4 -7,-2 Z"
				fill={seatSide}
				stroke={accentColor}
				strokeWidth={0.85}
				opacity={empty ? 0.95 : 0.85}
			/>
		</g>
	);
}

/**
 * Illustrated cartoon studio hero character with persona-specific accessories,
 * animated walking stride / typing hands, and cartoonish displeasure FX on rejection.
 */
export function CrewHeroCharacter({
	personaId,
	mono,
	alterEgoId = null,
	subtitle = null,
	avatarDataUrl = null,
	theme,
	colorBlindMode,
	x,
	y,
	pose,
	mood,
	facing = 'right',
	carrying = 'none',
	carryingColor,
	carryingSliceId = null,
	rejectionBurstLabel = 'NOPE! #!@%',
	animate,
	scale = 1,
	testId,
}: CrewHeroCharacterProps) {
	const rawClipId = useId();
	const portraitClipId = `crew-hero-portrait-${rawClipId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
	const hasRasterPortrait = isRasterPortraitDataUrl(avatarDataUrl);
	const isLight = theme.mode === 'light';
	const bg = theme.colors.bgMain;
	const sidebar = theme.colors.bgSidebar;
	const textMain = theme.colors.textMain;
	const textDim = theme.colors.textDim;
	const elevated = getElevatedSurfaceColors(theme.colors);

	const pTokens = getCrewPersonaTokens(personaId, theme, colorBlindMode);
	const okColor = getCrewSemanticColor('success', theme, colorBlindMode);
	const errColor = getCrewSemanticColor('error', theme, colorBlindMode);
	const warnColor = getCrewSemanticColor('warning', theme, colorBlindMode);
	const accentColor = theme.colors.accent;

	// Theme-pure illustrated palette (zero hardcoded hexes)
	const ink = blendColors(bg, textMain, isLight ? 0.86 : 0.14);
	const faceBase = blendColors(
		blendColors(bg, textMain, isLight ? 0.12 : 0.82),
		warnColor,
		isLight ? 0.22 : 0.28
	);
	const faceFill = mood === 'angry' ? blendColors(faceBase, errColor, 0.28) : faceBase;
	const hairDark = blendColors(bg, textMain, isLight ? 0.78 : 0.24);
	const suitFill = pTokens.solid;
	const suitShade = blendColors(pTokens.solid, bg, 0.28);
	const pantsFill = blendColors(sidebar, textMain, isLight ? 0.62 : 0.28);
	const shoeFill = ink;
	const eyeColor = ink;
	const collarText = readableTextOn(bg, [suitFill], AA_CONTRAST);
	const itemColor = carryingColor ?? pTokens.solid;
	const normId = (personaId ?? '').toLowerCase();
	const normAlterEgoId = (alterEgoId ?? '').trim().toLowerCase();
	const normSubtitle = (subtitle ?? '').trim().toLowerCase();
	const catalogEntry = CREW_BUILTIN_PERSONA_CATALOG.find(
		(entry) => entry.id === normId || normId.includes(entry.id)
	);
	const secondaryAlterEgo = catalogEntry?.alterEgos[1] ?? null;
	const isFemaleAlterEgo = Boolean(
		(secondaryAlterEgo &&
			(normAlterEgoId === secondaryAlterEgo.id.toLowerCase() ||
				normSubtitle === secondaryAlterEgo.name.toLowerCase() ||
				normSubtitle.includes(secondaryAlterEgo.name.toLowerCase()))) ||
		normAlterEgoId.includes('lari') ||
		normAlterEgoId.includes('female') ||
		normSubtitle.includes('ashy lari')
	);

	const dir = facing === 'left' ? -1 : 1;
	const burstFlip = x > 880 ? -1 : 1;
	const isWalking = pose === 'walking';
	const isSeated = pose === 'seated';
	const isAngry = mood === 'angry';
	const isShocked = mood === 'shocked';
	const isWorking = mood === 'working';
	const isHappy = mood === 'happy';

	// Guaranteed high-luminance comic-paper backdrop behind transparent black-ink portraits on BOTH Dark & Light themes
	const comicPaperBase = isLight ? elevated.background : textMain;
	const portraitBackdrop = isAngry
		? blendColors(comicPaperBase, errColor, isLight ? 0.24 : 0.28)
		: isShocked
			? blendColors(comicPaperBase, warnColor, isLight ? 0.14 : 0.16)
			: blendColors(comicPaperBase, pTokens.solid, isLight ? 0.06 : 0.1);

	const bodyAnimClass = !animate
		? undefined
		: isAngry
			? 'crew-diorama-anger-shake'
			: isWalking
				? 'crew-diorama-walk-bob'
				: isWorking && isSeated
					? 'crew-diorama-typing'
					: undefined;

	// Persona-specific hat / hair / glasses / beard illustration
	const renderPersonaAccessory = () => {
		if (normId.includes('headhoncho') || normId.includes('coordinator')) {
			// Executive golden crown / captain crest + tie
			return (
				<g data-accessory="headhoncho">
					<polygon
						points="-5.5,-24.5 -4.2,-29.5 -1.4,-26.5 0,-30.2 1.4,-26.5 4.2,-29.5 5.5,-24.5"
						fill={warnColor}
						stroke={ink}
						strokeWidth={0.75}
						strokeLinejoin="round"
					/>
					<polygon points="0,-13.5 -1.6,-10.5 0,-6.5 1.6,-10.5" fill={warnColor} />
				</g>
			);
		}
		if (normId.includes('propellerhead')) {
			// Classic propeller beanie + round architect glasses
			return (
				<g data-accessory="propellerhead">
					<path
						d="M -6.5,-23.5 Q 0,-30.5 6.5,-23.5 Z"
						fill={suitFill}
						stroke={ink}
						strokeWidth={0.75}
					/>
					<line x1={0} y1={-27.5} x2={0} y2={-30.2} stroke={ink} strokeWidth={1} />
					<g className={animate ? 'crew-diorama-propeller' : undefined}>
						<ellipse
							cx={0}
							cy={-30.5}
							rx={5.5}
							ry={1.3}
							fill={warnColor}
							stroke={ink}
							strokeWidth={0.55}
						/>
					</g>
					<circle cx={-2.5} cy={-19.8} r={2.1} fill="none" stroke={ink} strokeWidth={0.85} />
					<circle cx={2.5} cy={-19.8} r={2.1} fill="none" stroke={ink} strokeWidth={0.85} />
					<line x1={-0.4} y1={-19.8} x2={0.4} y2={-19.8} stroke={ink} strokeWidth={0.8} />
				</g>
			);
		}
		if (normId.includes('neckbeard')) {
			// Over-ear studio headphones + alter-ego-aware facial hair / hair fallback (no male beard on female alter-ego)
			return (
				<g data-accessory="neckbeard">
					{/* Headphone band + earcups */}
					<path d="M -7.4,-20.5 Q 0,-29.5 7.4,-20.5" fill="none" stroke={ink} strokeWidth={1.6} />
					<rect
						x={-8.4}
						y={-22}
						width={2.4}
						height={4.6}
						rx={1.1}
						fill={suitShade}
						stroke={ink}
						strokeWidth={0.6}
					/>
					<rect
						x={6.0}
						y={-22}
						width={2.4}
						height={4.6}
						rx={1.1}
						fill={suitShade}
						stroke={ink}
						strokeWidth={0.6}
					/>
					{isFemaleAlterEgo ? (
						/* Sleek bob hair silhouette for female/secondary alter-ego (no male beard fallback) */
						<path
							d="M -6.6,-22.2 Q 0,-28.2 6.6,-22.2 L 7.1,-16.8 Q 5.2,-17.8 4.4,-20.6 Q 0,-23.6 -4.4,-20.6 Q -5.2,-17.8 -7.1,-16.8 Z"
							fill={hairDark}
							data-accessory-part="alt-hair"
						/>
					) : (
						/* Full beard for primary alter-ego */
						<path
							d="M -5.8,-17.5 Q -5.5,-12.8 0,-12.4 Q 5.5,-12.8 5.8,-17.5 Q 2.6,-15.8 0,-16.2 Q -2.6,-15.8 -5.8,-17.5 Z"
							fill={hairDark}
							data-accessory-part="beard"
						/>
					)}
				</g>
			);
		}
		if (normId.includes('hipster')) {
			// Stylish beret + thick-rimmed designer glasses + scarf
			return (
				<g data-accessory="hipster">
					<ellipse
						cx={-0.8}
						cy={-25.6}
						rx={7.2}
						ry={2.8}
						transform="rotate(-11 -0.8 -25.6)"
						fill={suitFill}
						stroke={ink}
						strokeWidth={0.75}
					/>
					<line
						x1={-1}
						y1={-28.4}
						x2={-0.2}
						y2={-29.8}
						stroke={ink}
						strokeWidth={1.1}
						strokeLinecap="round"
					/>
					<rect
						x={-5.2}
						y={-21.5}
						width={4.3}
						height={3.1}
						rx={0.8}
						fill="none"
						stroke={ink}
						strokeWidth={1}
					/>
					<rect
						x={0.9}
						y={-21.5}
						width={4.3}
						height={3.1}
						rx={0.8}
						fill="none"
						stroke={ink}
						strokeWidth={1}
					/>
					<line x1={-0.9} y1={-20} x2={0.9} y2={-20} stroke={ink} strokeWidth={0.95} />
					{/* Scarf */}
					<path d="M -5,-14 Q 0,-12.2 5,-14 L 5.6,-11.5 Q 0,-10 -5.6,-11.5 Z" fill={accentColor} />
				</g>
			);
		}
		if (normId.includes('edgelord')) {
			// Spiky red-team hair + sharp angular visor shades
			return (
				<g data-accessory="edgelord">
					<polygon
						points="-6.8,-22.5 -7.8,-27.2 -3.6,-25.6 -1.5,-29.5 1.4,-26 4.8,-29 5.6,-25.2 7.6,-26.5 6.8,-22.5"
						fill={hairDark}
						stroke={ink}
						strokeWidth={0.65}
						strokeLinejoin="round"
					/>
					{/* Sharp red-team shades */}
					{!isAngry && (
						<polygon
							points="-5.8,-21.4 5.8,-21.4 4.6,-18.3 0.7,-18.8 0,-19.8 -0.7,-18.8 -4.6,-18.3"
							fill={errColor}
							stroke={ink}
							strokeWidth={0.75}
						/>
					)}
				</g>
			);
		}
		if (normId.includes('rainmaker')) {
			// Sleek swoop hair + diamond lapel bowtie
			return (
				<g data-accessory="rainmaker">
					<path
						d="M -6.4,-22.5 Q -5,-28.8 2,-28.2 Q 7.4,-27.4 6.5,-22.5 Q 1,-25.2 -6.4,-22.5 Z"
						fill={hairDark}
					/>
					<polygon points="-3.4,-13.8 0,-12.3 -3.4,-10.8" fill={warnColor} />
					<polygon points="3.4,-13.8 0,-12.3 3.4,-10.8" fill={warnColor} />
					<circle cx={0} cy={-12.3} r={1.1} fill={ink} />
				</g>
			);
		}
		if (normId.includes('measureup')) {
			// Precision analyst monocle + sleek hair
			return (
				<g data-accessory="measureup">
					<path d="M -6.4,-22.8 Q 0,-28.5 6.4,-22.8 Q 0,-24.6 -6.4,-22.8 Z" fill={hairDark} />
					<circle
						cx={2.7}
						cy={-19.8}
						r={2.3}
						fill={transparentize(okColor, faceFill, 0.22)}
						stroke={okColor}
						strokeWidth={0.95}
					/>
				</g>
			);
		}
		if (normId.includes('infrasmith')) {
			// Construction hard hat
			return (
				<g data-accessory="infrasmith">
					<path
						d="M -7,-23.2 Q 0,-30.8 7,-23.2 Z"
						fill={warnColor}
						stroke={ink}
						strokeWidth={0.8}
					/>
					<line
						x1={-8}
						y1={-23.2}
						x2={8}
						y2={-23.2}
						stroke={ink}
						strokeWidth={1.3}
						strokeLinecap="round"
					/>
				</g>
			);
		}
		if (normId.includes('tinfoil')) {
			// Classic folded tin-foil hat
			return (
				<g data-accessory="tinfoil">
					<polygon
						points="-7,-23.2 0,-31.4 7,-23.2"
						fill={blendColors(textMain, sidebar, 0.35)}
						stroke={ink}
						strokeWidth={0.8}
						strokeLinejoin="round"
					/>
				</g>
			);
		}
		// Default expressive studio hair cap
		return (
			<path
				d="M -6.5,-22.6 Q -2,-28.5 5.2,-26.6 Q 7.2,-25.4 6.5,-22.6 Q 0,-24.8 -6.5,-22.6 Z"
				fill={hairDark}
			/>
		);
	};

	// Facial expression (eyes + brows + mouth)
	const renderFaceExpression = () => {
		if (isAngry) {
			return (
				<g data-mood="angry">
					{/* Flushed angry cheeks */}
					<circle cx={-3.9} cy={-18.1} r={1.5} fill={errColor} opacity={0.55} />
					<circle cx={3.9} cy={-18.1} r={1.5} fill={errColor} opacity={0.55} />
					{/* Sharp eyes */}
					<circle cx={-2.3} cy={-19.5} r={1.15} fill={eyeColor} />
					<circle cx={2.3} cy={-19.5} r={1.15} fill={eyeColor} />
					{/* Deep furrowed V-eyebrows */}
					<line
						x1={-4.6}
						y1={-22.2}
						x2={-0.7}
						y2={-20.4}
						stroke={ink}
						strokeWidth={1.45}
						strokeLinecap="round"
					/>
					<line
						x1={4.6}
						y1={-22.2}
						x2={0.7}
						y2={-20.4}
						stroke={ink}
						strokeWidth={1.45}
						strokeLinecap="round"
					/>
					{/* Zig-zag cartoonish shouting / gritted scowl mouth */}
					<path
						d="M -3.2,-15.8 L -1.8,-17.1 L 0,-15.7 L 1.8,-17.1 L 3.2,-15.8"
						fill="none"
						stroke={ink}
						strokeWidth={1.15}
						strokeLinecap="round"
						strokeLinejoin="round"
					/>
				</g>
			);
		}
		if (isShocked) {
			return (
				<g data-mood="shocked">
					{/* Wide startled O_O eyes */}
					<circle
						cx={-2.4}
						cy={-19.7}
						r={1.7}
						fill={elevated.background}
						stroke={ink}
						strokeWidth={0.85}
					/>
					<circle cx={-2.4} cy={-19.7} r={0.65} fill={eyeColor} />
					<circle
						cx={2.4}
						cy={-19.7}
						r={1.7}
						fill={elevated.background}
						stroke={ink}
						strokeWidth={0.85}
					/>
					<circle cx={2.4} cy={-19.7} r={0.65} fill={eyeColor} />
					{/* Surprised open O-mouth */}
					<ellipse cx={0} cy={-16.1} rx={1.6} ry={1.9} fill={ink} />
					{/* Classic anime/cartoon sweat drop on temple */}
					<path
						d="M 6.8,-23.8 Q 9.2,-20.2 6.8,-18.8 Q 4.4,-20.2 6.8,-23.8 Z"
						fill={pTokens.solid}
						stroke={ink}
						strokeWidth={0.65}
						className={animate ? 'crew-diorama-sweat' : undefined}
						data-testid="crew-diorama-shock-sweat"
					/>
				</g>
			);
		}
		if (isHappy) {
			return (
				<g data-mood="happy">
					<path
						d="M -3.4,-19.6 Q -2.3,-21.2 -1.2,-19.6"
						fill="none"
						stroke={eyeColor}
						strokeWidth={1.15}
						strokeLinecap="round"
					/>
					<path
						d="M 1.2,-19.6 Q 2.3,-21.2 3.4,-19.6"
						fill="none"
						stroke={eyeColor}
						strokeWidth={1.15}
						strokeLinecap="round"
					/>
					<path
						d="M -2.5,-16.8 Q 0,-14.4 2.5,-16.8"
						fill="none"
						stroke={eyeColor}
						strokeWidth={1.1}
						strokeLinecap="round"
					/>
				</g>
			);
		}
		return (
			<g data-mood={mood}>
				<circle cx={-2.3} cy={-19.7} r={1.05} fill={eyeColor} />
				<circle cx={2.3} cy={-19.7} r={1.05} fill={eyeColor} />
				<path
					d={isWorking ? 'M -1.8,-16.4 L 1.8,-16.4' : 'M -2,-16.6 Q 0,-15.2 2,-16.6'}
					fill="none"
					stroke={eyeColor}
					strokeWidth={1}
					strokeLinecap="round"
				/>
			</g>
		);
	};

	// Carried item (packet / work cube / red X rejection stamp / green check)
	const renderCarriedItem = () => {
		if (carrying === 'none') return null;
		const hx = dir * (hasRasterPortrait ? 11.6 : 9.5);
		const hy = hasRasterPortrait ? -11.2 : -10.5;
		if (carrying === 'reject_stamp') {
			return (
				<g transform={`translate(${hx}, ${hy - 1.5})`} data-testid="crew-diorama-reject-stamp">
					<rect
						x={-5.5}
						y={-5.5}
						width={11}
						height={11}
						rx={2.5}
						fill={errColor}
						stroke={ink}
						strokeWidth={0.9}
					/>
					<path
						d="M -2.6,-2.6 L 2.6,2.6 M 2.6,-2.6 L -2.6,2.6"
						stroke={readableTextOn(bg, [errColor], AA_CONTRAST)}
						strokeWidth={1.7}
						strokeLinecap="round"
					/>
				</g>
			);
		}
		if (carrying === 'check') {
			return (
				<g transform={`translate(${hx}, ${hy - 1})`}>
					<circle cx={0} cy={0} r={5.5} fill={okColor} stroke={ink} strokeWidth={0.85} />
					<path
						d="M -2.5,0.2 L -0.6,2.2 L 2.9,-2.1"
						fill="none"
						stroke={readableTextOn(bg, [okColor], AA_CONTRAST)}
						strokeWidth={1.6}
						strokeLinecap="round"
						strokeLinejoin="round"
					/>
				</g>
			);
		}
		if (carrying === 'cube' || carrying === 'completed_cube') {
			const topCol = blendColors(itemColor, textMain, isLight ? 0.08 : 0.16);
			const rightCol = blendColors(itemColor, bg, 0.3);
			const boxLabel = carryingSliceId ? carryingSliceId.slice(0, 5) : null;
			const tagWidth = boxLabel ? Math.max(14, boxLabel.length * 4.4 + 5) : 0;
			return (
				<g
					transform={`translate(${hx}, ${hy})`}
					data-testid={
						carrying === 'completed_cube'
							? 'crew-diorama-completed-cube'
							: 'crew-diorama-carried-cube'
					}
					data-slice-id={carryingSliceId ?? undefined}
				>
					<polygon
						points="0,-6.8 7,-3.3 0,0.2 -7,-3.3"
						fill={topCol}
						stroke={ink}
						strokeWidth={0.7}
					/>
					<polygon
						points="-7,-3.3 0,0.2 0,6.8 -7,3.3"
						fill={itemColor}
						stroke={ink}
						strokeWidth={0.7}
					/>
					<polygon
						points="0,0.2 7,-3.3 7,3.3 0,6.8"
						fill={rightCol}
						stroke={ink}
						strokeWidth={0.7}
					/>
					{boxLabel && (
						<g transform="translate(0, -11.5)" data-testid="crew-diorama-carried-slice-tag">
							<rect
								x={-tagWidth / 2}
								y={-4.6}
								width={tagWidth}
								height={8.8}
								rx={2.5}
								fill={elevated.background}
								stroke={itemColor}
								strokeWidth={0.9}
							/>
							<text
								x={0}
								y={1.8}
								textAnchor="middle"
								fill={readableTextOn(textMain, [elevated.background], AA_CONTRAST)}
								fontSize={5.4}
								fontWeight={800}
								fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
							>
								{boxLabel}
							</text>
						</g>
					)}
					{carrying === 'completed_cube' && (
						<g transform="translate(6.2, -5.8)">
							<circle cx={0} cy={0} r={4.2} fill={okColor} stroke={ink} strokeWidth={0.75} />
							<path
								d="M -1.9,0.2 L -0.4,1.7 L 2.2,-1.6"
								fill="none"
								stroke={readableTextOn(bg, [okColor], AA_CONTRAST)}
								strokeWidth={1.35}
								strokeLinecap="round"
								strokeLinejoin="round"
							/>
						</g>
					)}
				</g>
			);
		}
		// Handoff folder / packet
		return (
			<g transform={`translate(${hx}, ${hy})`}>
				<rect
					x={-5.5}
					y={-4.2}
					width={11}
					height={8.4}
					rx={1.5}
					fill={elevated.background}
					stroke={itemColor}
					strokeWidth={1.2}
				/>
				<line x1={-3} y1={-1} x2={3} y2={-1} stroke={itemColor} strokeWidth={1.1} />
				<line x1={-3} y1={1.6} x2={1.8} y2={1.6} stroke={textDim} strokeWidth={1} />
			</g>
		);
	};

	// Cartoonish Displeasure FX (steam puffs, pulsing anger vein, storm cloud + comic burst!)
	const renderRejectionDispleasureFx = () => {
		if (!isAngry) return null;
		const burstText =
			rejectionBurstLabel.length > 12
				? `${rejectionBurstLabel.slice(0, 11)}!`
				: rejectionBurstLabel;
		const burstTextColor = readableTextOn(bg, [errColor], AA_CONTRAST);
		const steamX1 = hasRasterPortrait ? 14.8 : 11.5;
		const steamX2 = hasRasterPortrait ? 18.8 : 15.5;
		const steamY1 = hasRasterPortrait ? -26.2 : -23;
		const steamY2 = hasRasterPortrait ? -30.2 : -26.5;
		const veinX = hasRasterPortrait ? 9.8 : 8.5;
		const veinY = hasRasterPortrait ? -33.4 : -28.5;
		const cloudX = burstFlip * -14;
		const cloudY = hasRasterPortrait ? -44 : -40;
		const burstX = burstFlip * (hasRasterPortrait ? 20 : 22);
		const burstY = hasRasterPortrait ? -47 : -45;
		const tailPoints = burstFlip === 1 ? '-11,8 -16,14 -6,9' : '11,8 16,14 6,9';

		return (
			<g data-testid="crew-diorama-rejection-fx">
				{/* Billowing cartoon steam puffs from both sides of the hero head */}
				<g className={animate ? 'crew-diorama-steam-l' : undefined}>
					<circle
						cx={-steamX1}
						cy={steamY1}
						r={hasRasterPortrait ? 3.0 : 2.8}
						fill={elevated.background}
						stroke={errColor}
						strokeWidth={0.95}
					/>
					<circle
						cx={-steamX2}
						cy={steamY2}
						r={hasRasterPortrait ? 2.1 : 2.2}
						fill={elevated.background}
						stroke={errColor}
						strokeWidth={0.85}
						opacity={0.9}
					/>
				</g>
				<g className={animate ? 'crew-diorama-steam-r' : undefined}>
					<circle
						cx={steamX1}
						cy={steamY1}
						r={hasRasterPortrait ? 3.0 : 2.8}
						fill={elevated.background}
						stroke={errColor}
						strokeWidth={0.95}
					/>
					<circle
						cx={steamX2}
						cy={steamY2}
						r={hasRasterPortrait ? 2.1 : 2.2}
						fill={elevated.background}
						stroke={errColor}
						strokeWidth={0.85}
						opacity={0.9}
					/>
				</g>

				{/* Classic cartoon anger cross-vein sticker perched on bezel rim / forehead */}
				<g
					transform={`translate(${veinX}, ${veinY})`}
					className={animate ? 'crew-diorama-anger-vein' : undefined}
				>
					{hasRasterPortrait && (
						<circle
							cx={0}
							cy={0}
							r={4.4}
							fill={elevated.background}
							stroke={errColor}
							strokeWidth={1.05}
						/>
					)}
					<path
						d="M -2.6,-2.2 Q -0.5,-0.5 -2.6,1.1 M 2.6,-2.2 Q 0.5,-0.5 2.6,1.1 M -2.1,-3 Q 0,-0.9 2.1,-3 M -2.1,2 Q 0,-0.1 2.1,2"
						fill="none"
						stroke={errColor}
						strokeWidth={1.35}
						strokeLinecap="round"
					/>
				</g>

				{/* Hovering mini cartoon storm cloud + lightning bolt */}
				<g
					transform={`translate(${cloudX}, ${cloudY}) scale(${hasRasterPortrait ? 0.88 : 1})`}
					className={animate ? 'crew-stage-pulse' : undefined}
				>
					<path
						d="M -8,0 A 4.2,4.2 0 0,1 -5.2,-6.8 A 5.2,5.2 0 0,1 4.2,-6.5 A 4,4 0 0,1 8,0 Z"
						fill={hairDark}
						stroke={errColor}
						strokeWidth={0.9}
					/>
					<polyline
						points="0,-1 -2.5,3.8 0.6,3.8 -1.8,8.8"
						fill="none"
						stroke={warnColor}
						strokeWidth={1.6}
						strokeLinecap="round"
						strokeLinejoin="round"
					/>
				</g>

				{/* Compact Jagged Comic Speech Burst ("NOPE! #!@%" / "REJECTED!") */}
				<g
					transform={`translate(${burstX}, ${burstY})`}
					className={animate ? 'crew-stage-stamp' : undefined}
					data-testid="crew-diorama-rejection-burst"
				>
					<polygon
						points="-26,-9 -14,-12 -6,-14 2,-11 11,-14 18,-10 28,-8 24,-1 29,6 18,8 11,11 1,8 -7,12 -14,8 -21,10 -24,5 -29,2 -24,-4"
						fill={errColor}
						stroke={ink}
						strokeWidth={1.05}
						strokeLinejoin="round"
					/>
					{/* Tail pointing cleanly to angry hero */}
					<polygon points={tailPoints} fill={errColor} stroke={ink} strokeWidth={0.85} />
					<text
						x={0}
						y={2.2}
						textAnchor="middle"
						fill={burstTextColor}
						fontSize={6.8}
						fontWeight={900}
						fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
					>
						{burstText}
					</text>
				</g>
			</g>
		);
	};

	// Portrait Medallion Head (real comic-ink hero image) vs fallback illustrated SVG head
	const renderHeroHead = () => {
		if (!hasRasterPortrait || !avatarDataUrl) {
			return (
				<g>
					{/* Fallback Illustrated Vector Head */}
					<circle cx={0} cy={-19.6} r={6.6} fill={faceFill} stroke={ink} strokeWidth={0.95} />
					{renderFaceExpression()}
					{renderPersonaAccessory()}
				</g>
			);
		}

		// Hipster Editorial Comic Portrait Medallion (sleek r=11.6 outer bezel, zero hardcoded hexes)
		const shockAngles = [-165, -135, -105, -75, -45, -15];
		return (
			<g data-testid="crew-hero-portrait-medallion">
				<defs>
					<clipPath id={portraitClipId}>
						<circle cx={0} cy={-24.2} r={10.4} />
					</clipPath>
				</defs>

				{/* Layer 0: Outer mood ring (working pulse or crimson anger aura) */}
				{isAngry && (
					<circle
						cx={0}
						cy={-24.2}
						r={13.8}
						fill={transparentize(errColor, bg, 0.22)}
						stroke={errColor}
						strokeWidth={1.25}
						strokeDasharray="3 2"
						className={animate ? 'crew-stage-pulse' : undefined}
					/>
				)}
				{isWorking && !isAngry && !isShocked && (
					<circle
						cx={0}
						cy={-24.2}
						r={13.3}
						fill="none"
						stroke={pTokens.solid}
						strokeWidth={1.05}
						strokeDasharray="4 3"
						opacity={0.75}
						className={animate ? 'crew-stage-pulse' : undefined}
					/>
				)}

				{/* Layer 1: Subtle 2.5D contact shadow behind medallion (zero SVG blur cost) */}
				<circle cx={0} cy={-23.1} r={12.0} fill={ink} opacity={isLight ? 0.14 : 0.34} />

				{/* Layer 2: Roster-colored outer bezel */}
				<circle
					cx={0}
					cy={-24.2}
					r={11.6}
					fill={isAngry ? errColor : pTokens.solid}
					stroke={ink}
					strokeWidth={0.95}
				/>

				{/* Layer 3: Guaranteed high-luminance comic-paper backdrop disc */}
				<circle cx={0} cy={-24.2} r={10.4} fill={portraitBackdrop} />

				{/* Layer 4: Clipped real Crew hero comic-ink portrait (top-aligned bust crop) */}
				<image
					href={avatarDataUrl}
					x={-11.2}
					y={-35.0}
					width={22.4}
					height={22.4}
					preserveAspectRatio="xMidYMin slice"
					clipPath={`url(#${portraitClipId})`}
					data-testid="crew-hero-portrait-img"
				/>

				{/* Subtle crimson forehead wash when angry (never obscures eyes or ink linework) */}
				{isAngry && (
					<rect
						x={-11.2}
						y={-35.0}
						width={22.4}
						height={9.5}
						fill={errColor}
						opacity={0.22}
						clipPath={`url(#${portraitClipId})`}
					/>
				)}

				{/* Layer 5: Crisp inner rim stroke masking PNG alpha edge cleanly */}
				<circle
					cx={0}
					cy={-24.2}
					r={10.4}
					fill="none"
					stroke={isAngry ? errColor : isHappy ? okColor : pTokens.solid}
					strokeWidth={isHappy ? 1.5 : 1.25}
				/>

				{/* Colorblind secondary glyph badge on lower-right bezel rim */}
				{colorBlindMode && (
					<g>
						<circle
							cx={8.4}
							cy={-15.8}
							r={3.9}
							fill={pTokens.solid}
							stroke={ink}
							strokeWidth={0.75}
						/>
						<text
							x={8.4}
							y={-14.0}
							textAnchor="middle"
							fontSize={5.2}
							fontWeight={800}
							fill={readableTextOn(bg, [pTokens.solid], AA_CONTRAST)}
						>
							{pTokens.glyphSymbol}
						</text>
					</g>
				)}

				{/* Shocked reaction FX around portrait medallion (radial comic spikes + "?!" + sweat drop) */}
				{isShocked && (
					<g data-testid="crew-diorama-shock-halo">
						{shockAngles.map((deg) => {
							const rad = (deg * Math.PI) / 180;
							return (
								<line
									key={deg}
									x1={Math.cos(rad) * 13.2}
									y1={-24.2 + Math.sin(rad) * 13.2}
									x2={Math.cos(rad) * 17.6}
									y2={-24.2 + Math.sin(rad) * 17.6}
									stroke={warnColor}
									strokeWidth={1.45}
									strokeLinecap="round"
								/>
							);
						})}
						<g
							transform="translate(-21.5, -26.5)"
							data-testid="crew-diorama-shock-badge"
							data-badge-x={Math.round((x - 21.5 * scale) * 100) / 100}
							data-badge-y={Math.round((y - 26.5 * scale) * 100) / 100}
						>
							<rect
								x={-8.2}
								y={-5.5}
								width={16.4}
								height={10.5}
								rx={3.2}
								fill={elevated.background}
								stroke={warnColor}
								strokeWidth={1.05}
							/>
							<text
								x={0}
								y={2.0}
								textAnchor="middle"
								fill={readableTextOn(warnColor, [elevated.background], AA_CONTRAST)}
								fontSize={6.8}
								fontWeight={900}
								fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
							>
								?!
							</text>
						</g>
						<g transform="translate(12.4, -27.8)">
							<path
								d="M 0,-3.8 Q 3.2,0.7 0,2.9 Q -3.2,0.7 0,-3.8 Z"
								fill={pTokens.solid}
								stroke={ink}
								strokeWidth={0.75}
								className={animate ? 'crew-diorama-sweat' : undefined}
								data-testid="crew-diorama-shock-sweat"
							/>
						</g>
					</g>
				)}
			</g>
		);
	};

	return (
		<g
			transform={`translate(${x}, ${y}) scale(${scale})`}
			data-testid={testId}
			data-hero-pose={pose}
			data-hero-mood={mood}
			data-hero-portrait={hasRasterPortrait ? 'raster' : 'vector'}
			data-alter-ego-mode={isFemaleAlterEgo ? 'secondary' : 'primary'}
		>
			{/* Ground contact shadow when walking or standing */}
			{!isSeated && <ellipse cx={0} cy={2} rx={9.2} ry={4} fill={ink} opacity={0.22} />}

			{/* Trailing comic speed lines behind actively walking hero */}
			{animate && isWalking && (
				<g opacity={0.55} data-testid="crew-diorama-speed-lines">
					<line
						x1={-dir * 16.5}
						y1={-30}
						x2={-dir * 24.5}
						y2={-30}
						stroke={isAngry ? errColor : pTokens.solid}
						strokeWidth={1.3}
						strokeLinecap="round"
					/>
					<line
						x1={-dir * 15.5}
						y1={-24}
						x2={-dir * 22}
						y2={-24}
						stroke={isAngry ? errColor : pTokens.solid}
						strokeWidth={1.1}
						strokeLinecap="round"
					/>
					<line
						x1={-dir * 13}
						y1={-12}
						x2={-dir * 19.5}
						y2={-12}
						stroke={textDim}
						strokeWidth={1.1}
						strokeLinecap="round"
					/>
				</g>
			)}

			<g
				className={bodyAnimClass}
				transform={animate && isWalking ? `rotate(${dir * 4} 0 -10)` : undefined}
			>
				{/* Legs (seated tucked vs animated walking stride) */}
				{isSeated ? (
					<g>
						<path
							d="M -3.5,-5 L -4.5,0.5"
							stroke={pantsFill}
							strokeWidth={3}
							strokeLinecap="round"
						/>
						<path d="M 3.5,-5 L 4.5,0.5" stroke={pantsFill} strokeWidth={3} strokeLinecap="round" />
					</g>
				) : (
					<g>
						<g className={animate && isWalking ? 'crew-diorama-leg-l' : undefined}>
							<line
								x1={-2.8}
								y1={-5.5}
								x2={-3.6}
								y2={1}
								stroke={pantsFill}
								strokeWidth={3}
								strokeLinecap="round"
							/>
							<ellipse cx={-3.6} cy={1.8} rx={2.4} ry={1.2} fill={shoeFill} />
						</g>
						<g className={animate && isWalking ? 'crew-diorama-leg-r' : undefined}>
							<line
								x1={2.8}
								y1={-5.5}
								x2={3.6}
								y2={1}
								stroke={pantsFill}
								strokeWidth={3}
								strokeLinecap="round"
							/>
							<ellipse cx={3.6} cy={1.8} rx={2.4} ry={1.2} fill={shoeFill} />
						</g>
					</g>
				)}

				{/* Torso / Roster-colored studio jacket */}
				<path
					d="M -6.8,-13.8 Q 0,-15.4 6.8,-13.8 L 5.8,-4.8 Q 0,-3.4 -5.8,-4.8 Z"
					fill={suitFill}
					stroke={ink}
					strokeWidth={0.9}
					strokeLinejoin="round"
				/>
				{/* Crisp side shading panel */}
				<path d="M 1.2,-14.3 L 6.8,-13.8 L 5.8,-4.8 L 1.2,-4.1 Z" fill={suitShade} opacity={0.45} />
				{/* Tiny monogram badge on chest */}
				<text
					x={0}
					y={-7.6}
					textAnchor="middle"
					fill={collarText}
					fontSize={5.4}
					fontWeight={800}
					fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
				>
					{mono}
				</text>

				{/* Arms (typing forward when seated, outstretched carrying or shaking fist when walking/angry) */}
				{isSeated ? (
					<g>
						<path
							d={`M ${-dir * 5.8},-12.2 Q ${dir * 2},-9.2 ${dir * 6.5},-10.8`}
							fill="none"
							stroke={suitFill}
							strokeWidth={2.6}
							strokeLinecap="round"
						/>
						<circle
							cx={dir * 6.8}
							cy={-10.8}
							r={1.6}
							fill={faceFill}
							stroke={ink}
							strokeWidth={0.6}
						/>
					</g>
				) : (
					<g>
						<line
							x1={-dir * 6.2}
							y1={-12.4}
							x2={-dir * 8.4}
							y2={isAngry ? -16.5 : -7.6}
							stroke={suitFill}
							strokeWidth={2.6}
							strokeLinecap="round"
						/>
						<circle
							cx={-dir * 8.6}
							cy={isAngry ? -17 : -7.4}
							r={1.65}
							fill={faceFill}
							stroke={ink}
							strokeWidth={0.65}
						/>
						<line
							x1={dir * 6.2}
							y1={-12.4}
							x2={dir * 8.8}
							y2={isAngry ? -14.5 : -9.8}
							stroke={suitFill}
							strokeWidth={2.6}
							strokeLinecap="round"
						/>
						<circle
							cx={dir * 9.0}
							cy={isAngry ? -14.8 : -9.8}
							r={1.65}
							fill={faceFill}
							stroke={ink}
							strokeWidth={0.65}
						/>
					</g>
				)}

				{/* Hero Portrait Medallion (real character artwork) or Illustrated Vector Fallback */}
				{renderHeroHead()}

				{/* Carried Handoff Packet / Work Cube / Reject Stamp */}
				{renderCarriedItem()}

				{/* Celebratory sparkle(s) when happy on Ship */}
				{isHappy && (
					<g>
						<g
							transform={hasRasterPortrait ? 'translate(12.6, -36.5)' : 'translate(8, -28)'}
							className={animate ? 'crew-stage-pulse' : undefined}
						>
							<polygon points="0,-4 1,-1 4,0 1,1 0,4 -1,1 -4,0 -1,-1" fill={okColor} />
						</g>
						{hasRasterPortrait && (
							<g
								transform="translate(-12.2, -34) scale(0.7)"
								className={animate ? 'crew-stage-pulse' : undefined}
							>
								<polygon points="0,-4 1,-1 4,0 1,1 0,4 -1,1 -4,0 -1,-1" fill={warnColor} />
							</g>
						)}
					</g>
				)}

				{/* Cartoonish Displeasure FX (Steam, Anger Vein, Storm Cloud, Comic Burst!) */}
				{renderRejectionDispleasureFx()}
			</g>
		</g>
	);
}
