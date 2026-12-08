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

import { useState } from 'react';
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
	COLORBLIND_STATUS_COLORS,
	getColorBlindAgentColor,
} from '../../constants/colorblindPalettes';
import type {
	CrewEngagementStatus,
	CrewGateAuditState,
	CrewGateLedgerBadge,
	CrewNodeStatus,
	CrewPersonaProfile,
} from '../../../shared/crew/types';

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

/** Resolve deterministic persona lane/series color with non-optional fallback chain for optional `ansi*` fields. */
export function getCrewPersonaColor(index: number, theme: Theme, colorBlindMode: boolean): string {
	const safeIndex = Number.isFinite(index) && index >= 0 ? Math.floor(index) : 0;
	if (colorBlindMode) {
		return getColorBlindAgentColor(safeIndex);
	}
	const palette: string[] = [
		theme.colors.accent,
		theme.colors.ansiBlue ?? theme.colors.accent,
		theme.colors.ansiCyan ?? theme.colors.success,
		theme.colors.ansiMagenta ?? theme.colors.accentText,
		theme.colors.ansiGreen ?? theme.colors.success,
		theme.colors.ansiYellow ?? theme.colors.warning,
		theme.colors.ansiRed ?? theme.colors.error,
	];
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
				color: getCrewSemanticColor('success', theme, colorBlindMode),
				label: 'Done · Passed',
				tooltip: 'Assigned task slice finished and passed its verification gate',
			};
		case 'working':
		case 'dispatched':
			return {
				tone: 'warning',
				color: getCrewSemanticColor('warning', theme, colorBlindMode),
				label: status === 'dispatched' ? 'Dispatched' : 'Working',
				tooltip: 'Actively executing an assigned task slice',
			};
		case 'in_review':
			return {
				tone: 'accent',
				color: getCrewSemanticColor('accent', theme, colorBlindMode),
				label: 'Reviewing Work',
				tooltip: 'Actively reviewing output or running a verification gate',
			};
		case 'changes_requested':
		case 'blocked':
		case 'failed':
			return {
				tone: 'error',
				color: getCrewSemanticColor('error', theme, colorBlindMode),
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
				color: getCrewSemanticColor('dim', theme, colorBlindMode),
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
				color: getCrewSemanticColor('warning', theme, colorBlindMode),
				label: 'Working',
				tooltip: 'Actively running a task right now',
			};
		case 'verifying':
			return {
				tone: 'accent',
				color: getCrewSemanticColor('accent', theme, colorBlindMode),
				label: 'Reviewing Work',
				tooltip: 'Actively reviewing output or running a verification gate',
			};
		case 'blocked':
			return {
				tone: 'error',
				color: getCrewSemanticColor('error', theme, colorBlindMode),
				label: 'Blocked',
				tooltip: 'Waiting on a blocker or human decision',
			};
		case 'hired':
			return {
				tone: 'success',
				color: getCrewSemanticColor('success', theme, colorBlindMode),
				label: 'Available',
				tooltip: 'On your hired Crew roster and ready for work',
			};
		case 'benched':
			return {
				tone: 'dim',
				color: getCrewSemanticColor('dim', theme, colorBlindMode),
				label: 'Benched',
				tooltip: 'Paused from automatic squad selection',
			};
		case 'idle':
		default:
			return {
				tone: 'dim',
				color: getCrewSemanticColor('dim', theme, colorBlindMode),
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
			<Loader2 className={`${className} animate-spin`} style={{ color }} aria-hidden="true" />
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
			color: getCrewSemanticColor('success', theme, colorBlindMode),
			label: 'Pass',
		};
	}
	if (state === 'fail') {
		return {
			tone: 'error',
			color: getCrewSemanticColor('error', theme, colorBlindMode),
			label: 'Fail',
		};
	}
	return {
		tone: 'dim',
		color: getCrewSemanticColor('dim', theme, colorBlindMode),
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
	const squadColor = getCrewSquadColor(profile.squad, theme, colorBlindMode);
	const safeDataUrl =
		!imgFailed &&
		typeof profile.avatarDataUrl === 'string' &&
		profile.avatarDataUrl.startsWith('data:image/')
			? profile.avatarDataUrl
			: null;

	if (safeDataUrl) {
		return (
			<img
				src={safeDataUrl}
				alt={`${profile.displayName} portrait`}
				width={size}
				height={size}
				onError={() => setImgFailed(true)}
				className={`rounded shrink-0 object-cover border ${className}`}
				style={{
					width: size,
					height: size,
					borderColor: theme.colors.border,
					backgroundColor: theme.colors.bgActivity,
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
				fill={theme.colors.bgActivity}
				stroke={theme.colors.border}
				strokeWidth={1}
			/>
			<rect x={1} y={1} width={size - 2} height={3} rx={1.5} fill={squadColor} />
			<text
				x={size / 2}
				y={size / 2 + fontSize * 0.36}
				textAnchor="middle"
				fill={theme.colors.textMain}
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
	// Replace Markdown image embeds ![alt](url) with plain text notice.
	const withoutImages = withoutControls.replace(/!\[([^\]]*)\]\([^)]*\)/g, (_m, alt: string) =>
		alt ? `[image omitted: ${alt}]` : '[image omitted]'
	);
	// Strip raw HTML tags while keeping plain angle-bracketed text minimal.
	const withoutHtml = withoutImages.replace(/<\/?[a-zA-Z][^>]*>/g, '');
	return withoutHtml.trim();
}

/** Render a compact paused indicator icon for reduced motion / blurred pause states. */
export function CrewPausedIcon({ color }: { color: string }) {
	return <PauseCircle className="w-3 h-3 shrink-0" style={{ color }} aria-hidden="true" />;
}
