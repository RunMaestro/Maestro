import { useRef, useCallback } from 'react';
import { X, ExternalLink, Github, Trophy, Globe, Check, BookOpen, ShieldCheck } from 'lucide-react';
import { GhostIconButton } from './ui/GhostIconButton';
import type { Theme, AutoRunStats, MaestroUsageStats, LeaderboardRegistration } from '../types';
import { MODAL_PRIORITIES } from '../constants/modalPriorities';
import { AchievementCard } from './AchievementCard';
import { Modal } from './ui/Modal';
import { buildMaestroUrl, MAESTRO_PRIVACY_URL } from '../utils/buildMaestroUrl';
import { openUrl } from '../utils/openUrl';
import { useGlobalAgentStats } from '../hooks/stats/useGlobalAgentStats';
import { MaestroFlags } from './ui/MaestroFlags';
import { GiltFrameBorder } from './ui/GiltFrame';
import { THEATRE_COLORS } from '../utils/theatrePalette';
import { AboutHero } from './About/AboutHero';
import { AboutStatsTicket } from './About/AboutStatsTicket';
import './About/AboutTheatre.css';

/**
 * The About card's size when nothing is saved: tall enough for every section
 * (the bar, the hero, achievements with the timeline collapsed, the ticket
 * with the cache rows, the buttons, the origin line) with no scrollbar at the
 * default font, and short enough that a 900px-tall window leaves room for the
 * full-weight frame above and below it.
 */
const ABOUT_DEFAULT_SIZE = { width: 680, height: 768 };

/** Top rail of the gold frame at its heaviest, px: the size the pieces are cut
    for (1:1 on a 2x screen). The side rails come out 4/3 of this, and the
    frame thins down on a window too small to hang it at full weight. */
const ABOUT_FRAME_THICKNESS = 48;

interface AboutModalProps {
	theme: Theme;
	autoRunStats: AutoRunStats;
	usageStats?: MaestroUsageStats | null;
	/** Global hands-on time in milliseconds (from settings, persists across sessions) */
	handsOnTimeMs: number;
	onClose: () => void;
	onOpenLeaderboardRegistration?: () => void;
	isLeaderboardRegistered?: boolean;
	leaderboardRegistration?: LeaderboardRegistration | null;
}

export function AboutModal({
	theme,
	autoRunStats,
	usageStats,
	handsOnTimeMs,
	onClose,
	onOpenLeaderboardRegistration,
	isLeaderboardRegistered,
	leaderboardRegistration,
}: AboutModalProps) {
	const { globalStats, loading, isComplete: isStatsComplete } = useGlobalAgentStats();
	const badgeEscapeHandlerRef = useRef<(() => boolean) | null>(null);

	// Use ref to avoid re-registering layer when onClose changes
	const onCloseRef = useRef(onClose);
	onCloseRef.current = onClose;

	// Custom escape handler that checks for badge overlay first
	// Uses refs to avoid dependency changes that would cause infinite loops
	const handleEscape = useCallback(() => {
		// If badge overlay is open, close it first
		if (badgeEscapeHandlerRef.current) {
			badgeEscapeHandlerRef.current();
			return;
		}
		// Otherwise close the modal
		onCloseRef.current();
	}, []);

	const gold = THEATRE_COLORS.goldBright;

	// The velvet bar: the four house links, the title, and the close X, in gilt.
	const customHeader = (
		<div className="about-bar">
			<div className="flex items-center gap-1">
				<GhostIconButton
					onClick={() => openUrl(buildMaestroUrl('https://runmaestro.ai'))}
					title="Visit runmaestro.ai"
					ariaLabel="Visit runmaestro.ai"
					color={gold}
				>
					<Globe className="w-4 h-4" />
				</GhostIconButton>
				<GhostIconButton
					onClick={() => openUrl(buildMaestroUrl('https://runmaestro.ai/discord'))}
					title="Join our Discord"
					ariaLabel="Join our Discord"
					color={gold}
				>
					<svg className="w-4 h-4" viewBox="0 0 24 24" fill="currentColor">
						<path d="M20.317 4.37a19.791 19.791 0 0 0-4.885-1.515.074.074 0 0 0-.079.037c-.21.375-.444.864-.608 1.25a18.27 18.27 0 0 0-5.487 0 12.64 12.64 0 0 0-.617-1.25.077.077 0 0 0-.079-.037A19.736 19.736 0 0 0 3.677 4.37a.07.07 0 0 0-.032.027C.533 9.046-.32 13.58.099 18.057a.082.082 0 0 0 .031.057 19.9 19.9 0 0 0 5.993 3.03.078.078 0 0 0 .084-.028 14.09 14.09 0 0 0 1.226-1.994.076.076 0 0 0-.041-.106 13.107 13.107 0 0 1-1.872-.892.077.077 0 0 1-.008-.128 10.2 10.2 0 0 0 .372-.292.074.074 0 0 1 .077-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 0 1 .078.01c.12.098.246.198.373.292a.077.077 0 0 1-.006.127 12.299 12.299 0 0 1-1.873.892.077.077 0 0 0-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 0 0 .084.028 19.839 19.839 0 0 0 6.002-3.03.077.077 0 0 0 .032-.054c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 0 0-.031-.03zM8.02 15.33c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.956-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.956 2.418-2.157 2.418zm7.975 0c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.955-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.946 2.418-2.157 2.418z" />
					</svg>
				</GhostIconButton>
				<GhostIconButton
					onClick={() => openUrl(buildMaestroUrl('https://docs.runmaestro.ai/'))}
					title="Documentation"
					ariaLabel="Documentation"
					color={gold}
				>
					<BookOpen className="w-4 h-4" />
				</GhostIconButton>
				<GhostIconButton
					onClick={() => openUrl(buildMaestroUrl(MAESTRO_PRIVACY_URL))}
					title="Privacy"
					ariaLabel="Privacy"
					color={gold}
				>
					<ShieldCheck className="w-4 h-4" />
				</GhostIconButton>
			</div>
			<h2 className="about-mono about-bar-title">About Maestro</h2>
			<GhostIconButton onClick={onClose} color={gold} ariaLabel="Close modal">
				<X className="w-4 h-4" />
			</GhostIconButton>
		</div>
	);

	return (
		<Modal
			theme={theme}
			title="About Maestro"
			priority={MODAL_PRIORITIES.ABOUT}
			onClose={handleEscape}
			// 680px keeps the four stat tiles and the two-column ticket on one
			// line each; the default height shows every section at once.
			width={ABOUT_DEFAULT_SIZE.width}
			defaultSize={ABOUT_DEFAULT_SIZE}
			customHeader={customHeader}
			showHeader={true}
			// A new key for the theatre layout: a size saved for the earlier,
			// shorter cards would cut the ticket off behind a scrollbar.
			resizeKey="about-theatre"
			frame={
				<GiltFrameBorder placement="outside" thickness={ABOUT_FRAME_THICKNESS} fitToViewport />
			}
			contentClassName="overflow-y-auto flex-1 min-h-0"
			// Below these the achievement tiles and the two-column ticket start
			// wrapping into an unreadable mess, so they are the floor.
			minSize={{ width: 480, height: 440 }}
		>
			<AboutHero />

			<div className="p-3.5 space-y-3">
				<AchievementCard
					variant="theatre"
					theme={theme}
					autoRunStats={autoRunStats}
					globalStats={globalStats}
					usageStats={usageStats}
					handsOnTimeMs={handsOnTimeMs}
					leaderboardRegistration={leaderboardRegistration}
					onEscapeWithBadgeOpen={(handler) => {
						badgeEscapeHandlerRef.current = handler;
					}}
				/>

				<AboutStatsTicket
					globalStats={globalStats}
					loading={loading}
					isComplete={isStatsComplete}
					handsOnTimeMs={handsOnTimeMs}
				/>

				<div
					className={`grid ${onOpenLeaderboardRegistration ? 'grid-cols-2' : 'grid-cols-1'} gap-2.5`}
				>
					<button
						type="button"
						onClick={() => openUrl('https://github.com/RunMaestro/Maestro')}
						className="about-btn about-btn--velvet"
						data-testid="about-github"
					>
						<Github className="w-4 h-4" />
						GitHub
						<ExternalLink className="w-3.5 h-3.5 opacity-70" />
					</button>

					{onOpenLeaderboardRegistration && (
						<button
							type="button"
							onClick={onOpenLeaderboardRegistration}
							className="about-btn about-btn--gold"
							data-testid="about-leaderboard"
							data-registered={isLeaderboardRegistered ? 'true' : undefined}
						>
							<Trophy className="w-4 h-4" />
							{isLeaderboardRegistered ? 'Leaderboard' : 'Join Leaderboard'}
							{isLeaderboardRegistered ? (
								<Check className="w-4 h-4" aria-label="Registered" />
							) : (
								<ExternalLink className="w-3.5 h-3.5 opacity-70" />
							)}
						</button>
					)}
				</div>

				{/* Origin: the line and the flags share one row */}
				<div className="flex items-center justify-center gap-3 pb-0.5">
					<span className="about-mono about-footer" style={{ color: theme.colors.textDim }}>
						Born in Austin, TX
					</span>
					<MaestroFlags width={34} />
				</div>
			</div>
		</Modal>
	);
}
