import type { Theme } from '../../types';
import {
	needsPerson,
	STUDIO_STATUS_ORDER,
	STUDIO_TONE_WORDS,
	type StudioStatus,
	type StudioTone,
} from '../../utils/studioStatus';

/** Clean open orbital ring for 15px working/retrying glyphs: unmistakable live motion at small size. */
export const WORKING_RING_PATH = 'M12 3.5a8.5 8.5 0 1 1-6.01 2.49';

const GLYPH_PATHS: Record<StudioTone, string> = {
	working: WORKING_RING_PATH,
	retrying: WORKING_RING_PATH,
	// Fermata (arc over a held note): musical symbol for "hold for the conductor".
	waiting: 'M3.5 15.5a8.5 8.5 0 0 1 17 0M12 15.5v.2',
	done: 'M5 12.5l4.5 4.5L19 7',
	failed: 'M6.5 6.5l11 11M17.5 6.5l-11 11',
	unread: 'M12 12v.2',
	ready: 'M12 7a5 5 0 1 0 0 10a5 5 0 1 0 0-10',
};

/** Semantic color for every lifecycle tone so working, waiting, done, and failed scan in 0.2s. */
export function studioStatusColor(status: StudioTone, theme: Theme): string | undefined {
	if (status === 'working') return theme.colors.accent;
	if (status === 'waiting' || status === 'retrying') return theme.colors.warning;
	if (status === 'done') return theme.colors.success;
	if (status === 'failed') return theme.colors.error;
	if (status === 'unread') return theme.colors.accent;
	return undefined;
}

/** Crisp, recognizable icon for every Maestro Studio agent state. */
export function StudioGlyph({ tone }: { tone: StudioTone }) {
	const path = GLYPH_PATHS[tone];
	const isRing = path === WORKING_RING_PATH;
	return (
		<svg viewBox="0 0 24 24" data-studio-glyph={tone} aria-hidden="true">
			{isRing && <circle cx="12" cy="12" r="8.5" data-studio-glyph-track />}
			<path d={path} pathLength={100} data-studio-glyph-ink />
		</svg>
	);
}

/**
 * The Conductor's Stave: a five-line gently arched musical staff with beamed
 * musical notes and a sweeping baton crescendo. Unmistakably Maestro, never a
 * generic spark or line chart.
 */
export function ConductorArc({
	variant = 'hero',
	nodes,
}: {
	variant?: 'hero' | 'compact';
	nodes?: readonly StudioTone[];
}) {
	const activeNodes =
		nodes && nodes.length > 0 ? nodes.slice(0, 4) : (['done', 'working', 'waiting'] as const);
	const notePositions = [
		{ x: 42, y: 40, stemY: 16 },
		{ x: 74, y: 33, stemY: 11 },
		{ x: 106, y: 27, stemY: 7 },
		{ x: 132, y: 22, stemY: 5 },
	];
	return (
		<svg viewBox="0 0 168 66" data-conductor-arc={variant} aria-hidden="true" focusable="false">
			<g data-arc-staff>
				<path d="M6 52 C 52 50, 104 42, 162 24" />
				<path d="M6 45 C 52 43, 104 35, 162 17" />
				<path d="M6 38 C 52 36, 104 28, 162 10" />
				<path d="M6 31 C 52 29, 104 21, 162 3" />
				<path d="M6 24 C 52 22, 104 14, 150 2" />
			</g>
			<path d="M12 56 L 24 53" data-arc-grip />
			<path d="M24 53 C 62 46, 106 32, 156 12" pathLength={100} data-arc-baton />
			{variant === 'hero' && activeNodes.length >= 2 && (
				<path
					d={`M ${notePositions[0].x + 3.8} ${notePositions[0].stemY} L ${notePositions[Math.min(activeNodes.length - 1, 2)].x + 3.8} ${notePositions[Math.min(activeNodes.length - 1, 2)].stemY}`}
					data-arc-beam
				/>
			)}
			{activeNodes.map((tone, idx) => {
				const pt = notePositions[idx % notePositions.length];
				return (
					<g key={`${tone}-${idx}`} data-arc-note data-tone={tone}>
						{variant === 'hero' && (
							<line x1={pt.x + 3.8} y1={pt.y - 1} x2={pt.x + 3.8} y2={pt.stemY} data-arc-stem />
						)}
						<ellipse
							cx={pt.x}
							cy={pt.y}
							rx={variant === 'hero' ? 4.6 : 5.2}
							ry={variant === 'hero' ? 3.3 : 3.8}
							transform={`rotate(-18 ${pt.x} ${pt.y})`}
							data-arc-node
						/>
					</g>
				);
			})}
		</svg>
	);
}

/** The mark in a row's margin. Always paired with readable text or accessible labels. */
export function StudioStatusMark({ status, theme }: { status: StudioTone; theme: Theme }) {
	return (
		<span
			data-studio-mark={status}
			data-tone={status}
			title={STUDIO_TONE_WORDS[status]}
			style={{ color: studioStatusColor(status, theme) }}
			aria-hidden="true"
		>
			<StudioGlyph tone={status} />
		</span>
	);
}

/** The word itself. It never truncates; the title gives way first. */
export function StudioStatusWord({ status }: { status: StudioTone }) {
	return (
		<span data-studio-status-word={status} data-tone={status}>
			{STUDIO_TONE_WORDS[status]}
		</span>
	);
}

/**
 * What a closed project or group is hiding, one entry per state, most urgent
 * first. Draws nothing when every hidden row is at rest.
 */
export function StudioStatusSummary({
	statuses,
	theme,
}: {
	statuses: readonly (StudioStatus | null)[];
	theme: Theme;
}) {
	const present = STUDIO_STATUS_ORDER.map((status) => ({
		status,
		count: statuses.filter((candidate) => candidate === status).length,
	})).filter(({ count }) => count > 0);
	if (present.length === 0) return null;
	return (
		<span data-studio-status-summary>
			{present.map(({ status, count }) => (
				<span key={status}>
					<StudioStatusMark status={status} theme={theme} />
					{count > 1 && <span>{count}</span>}
					{needsPerson(status) ? (
						<StudioStatusWord status={status} />
					) : (
						<span className="sr-only">{STUDIO_TONE_WORDS[status]}</span>
					)}
				</span>
			))}
		</span>
	);
}
