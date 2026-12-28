import type { Theme } from '../../types';
import type { LeaderboardStanding } from '../../../shared/leaderboardStanding';
import { SkeletonBox } from '../ui/SkeletonBox';
import { THEATRE_COLORS, theatreGoldOn } from '../../utils/theatrePalette';
import { leaderboardStandingCells, type StandingCell } from './leaderboardStandingCells';

/** The strip's height while it loads, so the card does not jump when the answer lands. */
const STRIP_PLACEHOLDER_HEIGHT = 62;

interface LeaderboardStandingStripProps {
	theme: Theme;
	standing: LeaderboardStanding | null;
	loading: boolean;
}

interface CellProps {
	theme: Theme;
	cell: StandingCell;
	align: 'text-left' | 'text-center' | 'text-right';
	/** The user's own cell: a gilt figure. */
	own?: boolean;
	testId: string;
}

function Cell({ theme, cell, align, own, testId }: CellProps) {
	const gold = theatreGoldOn(theme.colors.bgMain);
	return (
		<div
			className={`min-w-0 px-2.5 py-1.5 rounded-md ${align}`}
			style={{
				backgroundColor: theme.colors.bgMain,
				borderTop: `2px solid ${own ? THEATRE_COLORS.gold : `${THEATRE_COLORS.gold}55`}`,
			}}
			title={cell.title}
			data-testid={testId}
		>
			<div
				className="text-2xs uppercase tracking-wider truncate"
				style={{ color: own ? gold : theme.colors.textDim }}
			>
				{cell.label}
			</div>
			<div
				className={`text-sm font-bold truncate ${own ? 'font-mono' : ''}`}
				style={{ color: own ? gold : theme.colors.textMain }}
			>
				{cell.primary}
			</div>
			<div className="text-xs truncate" style={{ color: theme.colors.textDim }}>
				{cell.secondary}
			</div>
		</div>
	);
}

/**
 * About Maestro's leaderboard standing: who is directly ahead, the user's rank,
 * and who is directly behind, in rank order left to right. Draws nothing for an
 * install that is not on the leaderboard or when the site cannot be read.
 */
export function LeaderboardStandingStrip({
	theme,
	standing,
	loading,
}: LeaderboardStandingStripProps) {
	if (!standing) {
		return loading ? (
			<SkeletonBox
				theme={theme}
				className="mt-2 rounded-md"
				style={{ height: STRIP_PLACEHOLDER_HEIGHT }}
			/>
		) : null;
	}
	const cells = leaderboardStandingCells(standing);
	return (
		<div
			className="grid grid-cols-3 gap-2 mt-2"
			style={{ minHeight: STRIP_PLACEHOLDER_HEIGHT }}
			data-testid="leaderboard-standing"
		>
			<Cell theme={theme} cell={cells.ahead} align="text-left" testId="standing-ahead" />
			<Cell theme={theme} cell={cells.own} align="text-center" own testId="standing-own" />
			<Cell theme={theme} cell={cells.behind} align="text-right" testId="standing-behind" />
		</div>
	);
}
