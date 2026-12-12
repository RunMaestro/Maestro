/**
 * Shared theme helpers, deterministic SVG monogram avatars, and board text
 * sanitization for Maestro Crew UI components.
 *
 * Hard invariants:
 * - Zero hardcoded hex colors: every color resolves through `theme.colors.*`
 *   (with non-optional fallbacks for optional `ansi*` tokens and `getElevatedSurfaceColors`)
 *   or Maestro's canonical `COLORBLIND_AGENT_PALETTE` / `COLORBLIND_STATUS_COLORS`.
 * - Strictly declarative plain React text nodes: board text strips bidi/control chars, raw HTML,
 *   and external Markdown image URLs before rendering.
 */

import { useEffect, useState } from 'react';
import {
	AlertOctagon,
	CheckCircle2,
	Circle,
	Clock,
	Eye,
	Loader2,
	PauseCircle,
	ShieldAlert,
	ShieldCheck,
	ShieldQuestion,
} from 'lucide-react';
import type { Theme } from '../../types';
import {
	COLORBLIND_AGENT_PALETTE,
	COLORBLIND_STATUS_COLORS,
} from '../../constants/colorblindPalettes';
import {
	AA_CONTRAST,
	blendColors,
	readableTextOn,
	transparentize,
} from '../../../shared/colorContrast';
import type {
	CrewEngagementStatus,
	CrewGateAuditState,
	CrewGateLedgerBadge,
	CrewNodeStatus,
	CrewPersonaProfile,
} from '../../../shared/crew/types';
import {
	stripHtmlTagsLinear,
	stripMarkdownImagesAndDangerousLinksLinear,
} from '../../../shared/crew/textSanitize';

export interface CrewStatusVisual {
	color: string;
	label: string;
	tone: 'success' | 'warning' | 'error' | 'accent' | 'dim';
	tooltip?: string;
}

/** Resolve semantic status color with colorblind fallback (always paired with icon + text). */
export function getCrewSemanticColor(
	tone: 'success' | 'warning' | 'error' | 'accent' | 'dim',
	theme: Theme,
	colorBlindMode: boolean
): string {
	if (colorBlindMode) {
		switch (tone) {
			case 'success':
				return COLORBLIND_STATUS_COLORS.success;
			case 'warning':
				return COLORBLIND_STATUS_COLORS.warning;
			case 'error':
				return COLORBLIND_STATUS_COLORS.error;
			case 'accent':
				return COLORBLIND_STATUS_COLORS.connecting;
			case 'dim':
				return theme.colors.textDim;
		}
	}
	switch (tone) {
		case 'success':
			return theme.colors.success;
		case 'warning':
			return theme.colors.warning;
		case 'error':
			return theme.colors.error;
		case 'accent':
			return theme.colors.accent;
		case 'dim':
			return theme.colors.textDim;
	}
}

/**
 * Resolve a WCAG AA (`>= 4.5:1`) readable foreground text color for a semantic tone
 * across all Maestro dark/light themes and colorblind mode.
 */
export function getCrewSemanticTextColor(
	tone: 'success' | 'warning' | 'error' | 'accent' | 'dim',
	theme: Theme,
	colorBlindMode: boolean,
	surfaces?: readonly string[]
): string {
	const raw = getCrewSemanticColor(tone, theme, colorBlindMode);
	const defaultSurfaces = [
		theme.colors.bgMain,
		theme.colors.bgSidebar,
		theme.colors.bgActivity,
		...(tone === 'dim' ? [] : [transparentize(raw, theme.colors.bgMain, 0.18)]),
		...(tone === 'accent' ? [transparentize(theme.colors.accent, theme.colors.bgMain, 0.18)] : []),
	];
	const targetSurfaces = surfaces && surfaces.length > 0 ? [...surfaces] : defaultSurfaces;
	return readableTextOn(raw, targetSurfaces, AA_CONTRAST);
}

export type CrewPersonaGlyphKind =
	| 'star'
	| 'diamond'
	| 'hex'
	| 'square'
	| 'triangle'
	| 'spark'
	| 'circle'
	| 'ring'
	| 'plus'
	| 'bar';

export interface CrewPersonaColorTokens {
	slot: number;
	solid: string;
	tint: string;
	border: string;
	text: string;
	glyphKind: CrewPersonaGlyphKind;
	glyphSymbol: string;
}

/**
 * Chromatic-only indices from COLORBLIND_AGENT_PALETTE (Wong / Okabe-Ito).
 * Explicitly skips neutral gray (index 6) and pure black (index 7), which fail
 * WCAG AA contrast across light/dark Maestro themes.
 */
const COLORBLIND_CHROMATIC_INDICES: readonly number[] = [0, 1, 2, 3, 4, 5, 8, 9];

/**
 * Stable built-in persona slot anchors spreading the Founding 5 + headhoncho
 * across the 6 maximally distinct chromatic slots, followed by all remaining
 * public personas. Unknown/custom open-string IDs hash deterministically via FNV-1a.
 */
const BUILTIN_PERSONA_SLOTS: Readonly<Record<string, number>> = {
	rainmaker: 0,
	propellerhead: 1,
	neckbeard: 2,
	hipster: 3,
	edgelord: 4,
	headhoncho: 5,
	infrasmith: 6,
	userchamp: 7,
	redline: 8,
	storyteller: 9,
	cloutchaser: 10,
	measureup: 11,
	dealmaker: 12,
	pacemaker: 13,
	tinfoil: 14,
};

const PERSONA_GLYPHS: ReadonlyArray<{ kind: CrewPersonaGlyphKind; symbol: string }> = [
	{ kind: 'star', symbol: '★' },
	{ kind: 'diamond', symbol: '◆' },
	{ kind: 'hex', symbol: '⬡' },
	{ kind: 'square', symbol: '■' },
	{ kind: 'triangle', symbol: '▲' },
	{ kind: 'spark', symbol: '✦' },
	{ kind: 'circle', symbol: '●' },
	{ kind: 'ring', symbol: '◎' },
	{ kind: 'plus', symbol: '✚' },
	{ kind: 'bar', symbol: '▬' },
];

/** Deterministic 32-bit FNV-1a hash for open-string persona IDs. */
function fnv1a32(input: string): number {
	let hash = 0x811c9dc5;
	for (let i = 0; i < input.length; i += 1) {
		hash ^= input.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash >>> 0;
}

/**
 * Resolve a deterministic, ordering-independent slot number for any open-string persona ID.
 * Built-in public personas map to fixed chromatic anchors; custom DomainCraft, plugin,
 * session, `node:*`, and `tab:*` IDs fall back to 32-bit FNV-1a hashing.
 */
export function resolvePersonaColorSlot(personaId: string | null): number {
	const key = (personaId ?? '').trim().toLowerCase();
	if (!key) return 0;
	if (Object.prototype.hasOwnProperty.call(BUILTIN_PERSONA_SLOTS, key)) {
		return BUILTIN_PERSONA_SLOTS[key];
	}
	// Modulo 120 (LCM of 8 colorblind colors, 10 glyphs, and 12 theme slots) keeps uniform distribution.
	return fnv1a32(key) % 120;
}

function resolveBrightPaletteSlot(
	bright: string | undefined,
	base: string,
	textMain: string
): string {
	if (bright && bright.trim().toLowerCase() !== base.trim().toLowerCase()) {
		return bright;
	}
	return blendColors(base, textMain, 0.22);
}

function getCrewChromaticPalette(theme: Theme, colorBlindMode: boolean): string[] {
	if (colorBlindMode) {
		return COLORBLIND_CHROMATIC_INDICES.map((i) => COLORBLIND_AGENT_PALETTE[i]);
	}
	const baseCyan = theme.colors.ansiCyan ?? theme.colors.accent;
	const baseGreen = theme.colors.ansiGreen ?? theme.colors.success;
	const baseMagenta = theme.colors.ansiMagenta ?? theme.colors.accentText;
	const baseRed = theme.colors.ansiRed ?? theme.colors.error;
	const baseYellow = theme.colors.ansiYellow ?? theme.colors.warning;
	const baseBlue = theme.colors.ansiBlue ?? theme.colors.accent;

	return [
		theme.colors.accent,
		baseCyan,
		baseGreen,
		baseMagenta,
		baseRed,
		baseYellow,
		baseBlue,
		resolveBrightPaletteSlot(theme.colors.ansiBrightCyan, baseCyan, theme.colors.textMain),
		resolveBrightPaletteSlot(theme.colors.ansiBrightMagenta, baseMagenta, theme.colors.textMain),
		resolveBrightPaletteSlot(theme.colors.ansiBrightGreen, baseGreen, theme.colors.textMain),
		resolveBrightPaletteSlot(theme.colors.ansiBrightYellow, baseYellow, theme.colors.textMain),
		resolveBrightPaletteSlot(theme.colors.ansiBrightBlue, baseBlue, theme.colors.textMain),
	];
}

/**
 * Resolve deterministic per-persona WCAG AA color and glyph tokens from Maestro's active theme
 * or the chromatic-only Wong/Okabe-Ito colorblind palette.
 */
export function getCrewPersonaTokens(
	personaId: string | null,
	theme: Theme,
	colorBlindMode: boolean
): CrewPersonaColorTokens {
	const rawSlot = resolvePersonaColorSlot(personaId);
	const palette = getCrewChromaticPalette(theme, colorBlindMode);
	const slot = rawSlot % palette.length;
	const solid = palette[slot];
	const tintAlpha = theme.mode === 'light' ? 0.12 : 0.16;
	const tint = transparentize(solid, theme.colors.bgMain, tintAlpha);
	const border = transparentize(solid, theme.colors.border, 0.55);
	const text = readableTextOn(
		solid,
		[theme.colors.bgMain, theme.colors.bgSidebar, theme.colors.bgActivity, tint],
		AA_CONTRAST
	);
	const glyph = PERSONA_GLYPHS[rawSlot % PERSONA_GLYPHS.length];

	return {
		slot,
		solid,
		tint,
		border,
		text,
		glyphKind: glyph.kind,
		glyphSymbol: glyph.symbol,
	};
}

/** Resolve deterministic persona lane/series color with non-optional fallback chain for optional `ansi*` fields. */
export function getCrewPersonaColor(index: number, theme: Theme, colorBlindMode: boolean): string {
	const safeIndex = Number.isFinite(index) && index >= 0 ? Math.floor(index) : 0;
	const palette = getCrewChromaticPalette(theme, colorBlindMode);
	return palette[safeIndex % palette.length];
}

/** Resolve squad accent token via theme colors or colorblind palette. */
export function getCrewSquadColor(squad: string, theme: Theme, colorBlindMode: boolean): string {
	switch (squad.toLowerCase()) {
		case 'governance':
			return getCrewPersonaColor(0, theme, colorBlindMode);
		case 'build':
			return getCrewPersonaColor(2, theme, colorBlindMode);
		case 'ops':
			return getCrewPersonaColor(5, theme, colorBlindMode);
		case 'growth':
			return getCrewPersonaColor(4, theme, colorBlindMode);
		default:
			return getCrewPersonaColor(3, theme, colorBlindMode);
	}
}

/** Map a graph node status to semantic tone, color, and accessible text label. */
export function getCrewNodeStatusVisual(
	status: CrewNodeStatus,
	theme: Theme,
	colorBlindMode: boolean
): CrewStatusVisual {
	switch (status) {
		case 'verified':
			return {
				tone: 'success',
				color: getCrewSemanticTextColor('success', theme, colorBlindMode),
				label: 'Done · Passed',
				tooltip: 'Assigned task slice finished and passed its verification gate',
			};
		case 'working':
		case 'dispatched':
			return {
				tone: 'warning',
				color: getCrewSemanticTextColor('warning', theme, colorBlindMode),
				label: status === 'dispatched' ? 'Dispatched' : 'Working',
				tooltip: 'Actively executing an assigned task slice',
			};
		case 'in_review':
			return {
				tone: 'accent',
				color: getCrewSemanticTextColor('accent', theme, colorBlindMode),
				label: 'Reviewing Work',
				tooltip: 'Actively reviewing output or running a verification gate',
			};
		case 'changes_requested':
		case 'blocked':
		case 'failed':
			return {
				tone: 'error',
				color: getCrewSemanticTextColor('error', theme, colorBlindMode),
				label:
					status === 'changes_requested' ? 'Revising' : status === 'blocked' ? 'Blocked' : 'Failed',
				tooltip:
					status === 'changes_requested'
						? 'Addressing review feedback from a verification round'
						: status === 'blocked'
							? 'Waiting on a blocker or human decision'
							: 'Encountered an error during execution',
			};
		case 'queued':
		default:
			return {
				tone: 'dim',
				color: getCrewSemanticTextColor('dim', theme, colorBlindMode),
				label: 'Queued',
				tooltip: 'Waiting for upstream dependencies before starting',
			};
	}
}

/** Map a persona engagement status to semantic tone, color, and accessible text label. */
export function getCrewEngagementVisual(
	status: CrewEngagementStatus,
	theme: Theme,
	colorBlindMode: boolean
): CrewStatusVisual {
	switch (status) {
		case 'engaged':
			return {
				tone: 'warning',
				color: getCrewSemanticTextColor('warning', theme, colorBlindMode),
				label: 'Working',
				tooltip: 'Actively running a task right now',
			};
		case 'verifying':
			return {
				tone: 'accent',
				color: getCrewSemanticTextColor('accent', theme, colorBlindMode),
				label: 'Reviewing Work',
				tooltip: 'Actively reviewing output or running a verification gate',
			};
		case 'blocked':
			return {
				tone: 'error',
				color: getCrewSemanticTextColor('error', theme, colorBlindMode),
				label: 'Blocked',
				tooltip: 'Waiting on a blocker or human decision',
			};
		case 'hired':
			return {
				tone: 'success',
				color: getCrewSemanticTextColor('success', theme, colorBlindMode),
				label: 'Available',
				tooltip: 'On your hired Crew roster and ready for work',
			};
		case 'benched':
			return {
				tone: 'dim',
				color: getCrewSemanticTextColor('dim', theme, colorBlindMode),
				label: 'Benched',
				tooltip: 'Paused from automatic squad selection',
			};
		case 'idle':
		default:
			return {
				tone: 'dim',
				color: getCrewSemanticTextColor('dim', theme, colorBlindMode),
				label: 'Available',
				tooltip: 'On your Crew roster and ready, not currently running a task',
			};
	}
}

/** Render an accessible icon matching a node or engagement status (never color alone). */
export function CrewStatusIcon({
	tone,
	spinning = false,
	className = 'w-3 h-3 shrink-0',
	color,
}: {
	tone: CrewStatusVisual['tone'];
	spinning?: boolean;
	className?: string;
	color: string;
}) {
	if (tone === 'success')
		return <CheckCircle2 className={className} style={{ color }} aria-hidden="true" />;
	if (tone === 'warning') {
		return spinning ? (
			<Loader2
				className={`${className} motion-safe:animate-spin`}
				style={{ color }}
				aria-hidden="true"
			/>
		) : (
			<Clock className={className} style={{ color }} aria-hidden="true" />
		);
	}
	if (tone === 'accent') return <Eye className={className} style={{ color }} aria-hidden="true" />;
	if (tone === 'error')
		return <AlertOctagon className={className} style={{ color }} aria-hidden="true" />;
	return <Circle className={className} style={{ color }} aria-hidden="true" />;
}

/** Render a Breach & Gate Ledger seal icon. */
export function CrewGateLedgerIcon({
	badge,
	theme,
	colorBlindMode,
	className = 'w-3.5 h-3.5 shrink-0',
}: {
	badge: CrewGateLedgerBadge;
	theme: Theme;
	colorBlindMode: boolean;
	className?: string;
}) {
	if (badge === 'BULLETPROOF') {
		return (
			<ShieldCheck
				className={className}
				style={{ color: getCrewSemanticColor('success', theme, colorBlindMode) }}
				aria-hidden="true"
			/>
		);
	}
	if (badge === 'FAULT') {
		return (
			<ShieldAlert
				className={className}
				style={{ color: getCrewSemanticColor('error', theme, colorBlindMode) }}
				aria-hidden="true"
			/>
		);
	}
	return (
		<ShieldQuestion
			className={className}
			style={{ color: getCrewSemanticColor('dim', theme, colorBlindMode) }}
			aria-hidden="true"
		/>
	);
}

/** Map a 3-gate board audit state to color + label. */
export function getGateAuditVisual(
	state: CrewGateAuditState,
	theme: Theme,
	colorBlindMode: boolean
): CrewStatusVisual {
	if (state === 'pass') {
		return {
			tone: 'success',
			color: getCrewSemanticTextColor('success', theme, colorBlindMode),
			label: 'Pass',
		};
	}
	if (state === 'fail') {
		return {
			tone: 'error',
			color: getCrewSemanticTextColor('error', theme, colorBlindMode),
			label: 'Fail',
		};
	}
	return {
		tone: 'dim',
		color: getCrewSemanticTextColor('dim', theme, colorBlindMode),
		label: 'Unknown',
	};
}

/** Compute deterministic 2-character initials for a persona handle/display name. */
export function getPersonaInitials(displayName: string): string {
	const cleaned = displayName.trim();
	if (!cleaned) return 'CR';
	const camelParts = cleaned
		.replace(/([a-z])([A-Z])/g, '$1 $2')
		.split(/[\s_-]+/)
		.filter(Boolean);
	if (camelParts.length >= 2) {
		return `${camelParts[0][0]}${camelParts[1][0]}`.toUpperCase();
	}
	return cleaned.slice(0, 2).toUpperCase();
}

/** Get the active alter-ego label for a persona profile, honoring nickname overrides. */
export function getPersonaSubtitle(profile: CrewPersonaProfile): string {
	if (profile.nickname) return profile.nickname;
	const active = profile.alterEgos.find((a) => a.id === profile.activeAlterEgoId);
	return active?.name ?? profile.alterEgos[0]?.name ?? profile.handle;
}

/**
 * Crisp geometric SVG glyph primitive paired with persona color tokens so colorblind users
 * and high-density views can distinguish personas by shape in addition to color.
 */
export function CrewPersonaGlyph({
	kind,
	color,
	size = 10,
	className = 'shrink-0',
}: {
	kind: CrewPersonaGlyphKind;
	color: string;
	size?: number;
	className?: string;
}) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 12 12"
			aria-hidden="true"
			className={className}
			data-glyph={kind}
		>
			{kind === 'star' && (
				<polygon
					points="6,1 7.5,4.2 11,4.6 8.4,7 9.1,10.5 6,8.7 2.9,10.5 3.6,7 1,4.6 4.5,4.2"
					fill={color}
				/>
			)}
			{kind === 'diamond' && <polygon points="6,1 11,6 6,11 1,6" fill={color} />}
			{kind === 'hex' && (
				<polygon
					points="6,1.2 10.4,3.6 10.4,8.4 6,10.8 1.6,8.4 1.6,3.6"
					fill="none"
					stroke={color}
					strokeWidth={1.6}
				/>
			)}
			{kind === 'square' && <rect x={2} y={2} width={8} height={8} rx={1.2} fill={color} />}
			{kind === 'triangle' && <polygon points="6,1.5 10.8,10.2 1.2,10.2" fill={color} />}
			{kind === 'spark' && (
				<path d="M6 1 L7.4 4.6 L11 6 L7.4 7.4 L6 11 L4.6 7.4 L1 6 L4.6 4.6 Z" fill={color} />
			)}
			{kind === 'circle' && <circle cx={6} cy={6} r={4.2} fill={color} />}
			{kind === 'ring' && (
				<circle cx={6} cy={6} r={3.8} fill="none" stroke={color} strokeWidth={1.8} />
			)}
			{kind === 'plus' && (
				<path
					d="M4.8 1.5 H7.2 V4.8 H10.5 V7.2 H7.2 V10.5 H4.8 V7.2 H1.5 V4.8 H4.8 Z"
					fill={color}
				/>
			)}
			{kind === 'bar' && <rect x={1.2} y={4.1} width={9.6} height={3.8} rx={1.4} fill={color} />}
		</svg>
	);
}

/**
 * Reusable persona identity pill carrying deterministic monogram/glyph + display name
 * styled exclusively with WCAG AA persona tokens.
 */
const SAFE_RASTER_DATA_URL_RE = /^data:image\/(png|webp|jpeg);base64,[A-Za-z0-9+/=]+$/i;
const SAFE_BASE64_SVG_DATA_URL_RE = /^data:image\/svg\+xml;base64,([A-Za-z0-9+/=]+)$/;
const MAX_RENDERER_RASTER_DATA_URL_BYTES = 512 * 1024;
const MAX_RENDERER_MONOGRAM_SVG_BYTES = 16 * 1024;
const UNSAFE_MONOGRAM_SVG_RE =
	/<(?:script|foreignObject|iframe|object|embed|use|image|animate|set|feImage|a)\b|<!(?:ENTITY|DOCTYPE)|\bon[a-z]+\s*=|javascript:|https?:\/\/|data:/i;

/**
 * Return true strictly for safe raster hero portrait data URLs (`png`, `webp`, `jpeg`),
 * distinguishing real character illustrations from deterministic SVG monograms or `null`.
 */
export function isRasterPortraitDataUrl(url?: string | null): url is string {
	if (typeof url !== 'string' || url.length > MAX_RENDERER_RASTER_DATA_URL_BYTES) return false;
	return SAFE_RASTER_DATA_URL_RE.test(url);
}

/**
 * Return true ONLY for strictly validated raster data URLs (`png`/`webp`/`jpeg` base64)
 * or host-generated base64 SVG monograms/pack badges (`<svg xmlns="http://www.w3.org/2000/svg"
 * width="64" height="64" ...>...</svg>` with zero active/external SVG constructs) (SEC-07).
 */
export function isSafeAvatarDataUrl(url?: string | null): url is string {
	if (typeof url !== 'string') return false;
	const candidate: string = url;
	if (
		candidate.length <= MAX_RENDERER_RASTER_DATA_URL_BYTES &&
		SAFE_RASTER_DATA_URL_RE.test(candidate)
	) {
		return true;
	}
	if (candidate.length > MAX_RENDERER_MONOGRAM_SVG_BYTES) return false;
	const svgMatch = SAFE_BASE64_SVG_DATA_URL_RE.exec(candidate);
	if (!svgMatch) return false;
	try {
		const decoded = atob(svgMatch[1]);
		const svgPrefix = '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="';
		if (!decoded.startsWith(svgPrefix) || !decoded.endsWith('</svg>')) {
			return false;
		}
		if (UNSAFE_MONOGRAM_SVG_RE.test(decoded.slice(svgPrefix.length))) {
			return false;
		}
		return true;
	} catch {
		return false;
	}
}

export function CrewPersonaBadge({
	personaId,
	displayName,
	avatarDataUrl = null,
	theme,
	colorBlindMode,
	showGlyph = false,
	compact = false,
	className = '',
}: {
	personaId: string | null;
	displayName: string;
	avatarDataUrl?: string | null;
	theme: Theme;
	colorBlindMode: boolean;
	showGlyph?: boolean;
	compact?: boolean;
	className?: string;
}) {
	const [imgFailed, setImgFailed] = useState(false);
	useEffect(() => {
		setImgFailed(false);
	}, [avatarDataUrl]);
	const tokens = getCrewPersonaTokens(personaId, theme, colorBlindMode);
	const safeName = sanitizeBoardDisplayText(displayName) || 'Crew';
	const initials = getPersonaInitials(safeName);
	const renderGlyph = colorBlindMode || showGlyph;
	const iconSize = compact ? 15 : 18;
	const safeAvatarUrl = !imgFailed && isSafeAvatarDataUrl(avatarDataUrl) ? avatarDataUrl : null;
	const portraitBackdrop = isRasterPortraitDataUrl(safeAvatarUrl)
		? blendColors(
				theme.mode === 'light' ? theme.colors.bgMain : theme.colors.textMain,
				tokens.solid,
				0.08
			)
		: undefined;

	return (
		<span
			className={`inline-flex items-center gap-1 rounded border font-medium leading-none ${
				compact ? 'px-1.5 py-0.5 text-2xs' : 'px-2 py-0.5 text-xs'
			} ${className}`}
			style={{
				backgroundColor: tokens.tint,
				borderColor: tokens.border,
				color: tokens.text,
			}}
			data-testid={`crew-persona-badge-${(personaId ?? 'shared').toLowerCase()}`}
		>
			{renderGlyph && (
				<CrewPersonaGlyph kind={tokens.glyphKind} color={tokens.solid} size={compact ? 9 : 10} />
			)}
			{safeAvatarUrl ? (
				<img
					src={safeAvatarUrl}
					alt=""
					aria-hidden="true"
					width={iconSize}
					height={iconSize}
					onError={() => setImgFailed(true)}
					className="rounded-sm shrink-0 object-cover object-top"
					style={{
						width: iconSize,
						height: iconSize,
						backgroundColor: portraitBackdrop,
					}}
				/>
			) : !renderGlyph ? (
				<span
					className="inline-flex items-center justify-center rounded-sm font-bold shrink-0"
					style={{
						width: iconSize,
						height: iconSize,
						fontSize: compact ? 8 : 9,
						backgroundColor: tokens.solid,
						color: readableTextOn(theme.colors.bgMain, [tokens.solid], AA_CONTRAST),
					}}
					aria-hidden="true"
				>
					{initials}
				</span>
			) : null}
			<span className="truncate">{safeName}</span>
		</span>
	);
}

/**
 * Dual-polarity portrait with instant geometric SVG monogram fallback.
 * Never displays a broken image icon and only allows safe `data:image/` URLs.
 */
export function CrewAvatar({
	profile,
	theme,
	colorBlindMode,
	size = 32,
	className = '',
}: {
	profile: Pick<CrewPersonaProfile, 'id' | 'displayName' | 'squad' | 'avatarDataUrl'>;
	theme: Theme;
	colorBlindMode: boolean;
	size?: number;
	className?: string;
}) {
	const [imgFailed, setImgFailed] = useState(false);
	useEffect(() => {
		setImgFailed(false);
	}, [profile.avatarDataUrl]);
	const tokens = getCrewPersonaTokens(profile.id, theme, colorBlindMode);
	const safeDataUrl =
		!imgFailed && isSafeAvatarDataUrl(profile.avatarDataUrl) ? profile.avatarDataUrl : null;

	const portraitBackdrop = isRasterPortraitDataUrl(safeDataUrl)
		? blendColors(
				theme.mode === 'light' ? theme.colors.bgMain : theme.colors.textMain,
				tokens.solid,
				0.08
			)
		: tokens.tint;

	if (safeDataUrl) {
		return (
			<img
				src={safeDataUrl}
				alt={`${profile.displayName} portrait`}
				width={size}
				height={size}
				onError={() => setImgFailed(true)}
				className={`rounded shrink-0 object-cover object-top border ${className}`}
				style={{
					width: size,
					height: size,
					borderColor: tokens.border,
					backgroundColor: portraitBackdrop,
				}}
			/>
		);
	}

	const initials = getPersonaInitials(profile.displayName);
	const fontSize = Math.max(9, Math.round(size * 0.36));

	return (
		<svg
			width={size}
			height={size}
			viewBox={`0 0 ${size} ${size}`}
			role="img"
			aria-label={`${profile.displayName} monogram`}
			className={`rounded shrink-0 ${className}`}
			data-testid={`crew-monogram-${profile.id}`}
		>
			<rect
				x={0.5}
				y={0.5}
				width={size - 1}
				height={size - 1}
				rx={6}
				fill={tokens.tint}
				stroke={tokens.border}
				strokeWidth={1}
			/>
			<rect x={1} y={1} width={size - 2} height={3} rx={1.5} fill={tokens.solid} />
			<text
				x={size / 2}
				y={size / 2 + fontSize * 0.36}
				textAnchor="middle"
				fill={tokens.text}
				fontSize={fontSize}
				fontWeight={700}
				fontFamily="ui-sans-serif, system-ui, sans-serif"
			>
				{initials}
			</text>
		</svg>
	);
}

/**
 * Strip bidi override characters, control bytes, raw HTML tags, and external
 * Markdown image links from untrusted board.md / sidecar text before display
 * (EdgeLord Floor #2).
 */
export function sanitizeBoardDisplayText(input: string): string {
	// Strip ASCII control chars (except newline/tab) and Unicode bidi formatting chars.
	const withoutControls = input
		.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
		.replace(/[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/g, '');
	// Strictly O(N) Markdown image/dangerous link stripping (zero regex backtracking).
	const withoutImages = stripMarkdownImagesAndDangerousLinksLinear(withoutControls, {
		mode: 'display',
	}).text;
	// Strictly O(N) HTML tag stripping (handles >512-char tags and nested tag reconstruction).
	const withoutHtml = stripHtmlTagsLinear(withoutImages).text;
	return withoutHtml.trim();
}

/**
 * Sanitize and truncate untrusted board/telemetry text for fixed-width SVG labels.
 */
export function truncateSvgLabel(raw: string, maxChars: number): string {
	const clean = sanitizeBoardDisplayText(raw);
	if (clean.length <= maxChars) return clean;
	return `${clean.slice(0, Math.max(1, maxChars - 3)).trimEnd()}...`;
}

/** Render a compact paused indicator icon for reduced motion / blurred pause states. */
export function CrewPausedIcon({ color }: { color: string }) {
	return <PauseCircle className="w-3 h-3 shrink-0" style={{ color }} aria-hidden="true" />;
}
