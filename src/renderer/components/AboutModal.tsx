import { useRef, useCallback, useMemo, useState } from 'react';
import { ExternalLink, Github, Trophy, Check, Share2 } from 'lucide-react';
import { GhostIconButton } from './ui/GhostIconButton';
import type { Theme, AutoRunStats, MaestroUsageStats, LeaderboardRegistration } from '../types';
import { MODAL_PRIORITIES } from '../constants/modalPriorities';
import { AchievementCard } from './AchievementCard';
import { theatreTimelineHeight } from './AchievementCard/utils/badgeHistory';
import { TheatreModal } from './ui/TheatreModal';
import { TheatreButton } from './ui/TheatreButton';
import { buildMaestroUrl } from '../utils/buildMaestroUrl';
import { MAESTRO_LINKS } from './ui/MaestroLinks';
import { HoverTooltip } from './ui/HoverTooltip';
import { openUrl } from '../utils/openUrl';
import { useGlobalAgentStats } from '../hooks/stats/useGlobalAgentStats';
import { MaestroFlags } from './ui/MaestroFlags';
import { THEATRE_COLORS } from '../utils/theatrePalette';
import { AboutHero } from './About/AboutHero';
import { AboutStatsTicket } from './About/AboutStatsTicket';
import { ABOUT_WIDTH } from './About/aboutSize';
import { ABOUT_STACK_PADDING } from './About/aboutLayout';
import { useAboutLayout } from './About/useAboutLayout';
import { LeaderboardStandingStrip } from './About/LeaderboardStandingStrip';
import { longestRunRankLabel } from './About/leaderboardStandingCells';
import { useLeaderboardStanding } from './About/useLeaderboardStanding';
import { AchievementSharePreviewModal } from './About/AchievementSharePreviewModal';
import './About/AboutTheatre.css';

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
	const [sharePreviewOpen, setSharePreviewOpen] = useState(false);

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

	// The room under the cap goes to the medallion, then to the timeline.
	const bodyRef = useRef<HTMLDivElement>(null);
	const stackRef = useRef<HTMLDivElement>(null);
	const cardRef = useRef<HTMLDivElement>(null);
	const timelineHeight = useMemo(
		() => theatreTimelineHeight(autoRunStats.badgeHistory, autoRunStats.currentBadgeLevel),
		[autoRunStats.badgeHistory, autoRunStats.currentBadgeLevel]
	);
	const { layout, toggleTimeline } = useAboutLayout(bodyRef, stackRef, cardRef, timelineHeight);
	const { standing, loading: standingLoading } = useLeaderboardStanding(leaderboardRegistration);

	// The velvet bar leads with the Maestro house links, in gilt.
	const houseLinks = MAESTRO_LINKS.map(({ id, title, description, url, Icon }) => (
		<HoverTooltip key={id} label={description} theme={theme}>
			<GhostIconButton
				onClick={() => openUrl(buildMaestroUrl(url))}
				ariaLabel={title}
				color={THEATRE_COLORS.goldBright}
			>
				<Icon className="w-4 h-4" />
			</GhostIconButton>
		</HoverTooltip>
	));

	return (
		<>
			<TheatreModal
				theme={theme}
				title="About Maestro"
				priority={MODAL_PRIORITIES.ABOUT}
				onClose={handleEscape}
				onCloseButton={onClose}
				width={ABOUT_WIDTH}
				barLeading={houseLinks}
				cardRef={cardRef}
				// A new key for the theatre layout: a size saved for the earlier,
				// shorter cards would cut the ticket off behind a scrollbar.
				resizeKey="about-theatre"
				// The scrolling happens in `.about-body`, which the layout measures.
				contentClassName="flex flex-col flex-1 min-h-0"
				// Below these the achievement tiles and the two-column ticket start
				// wrapping into an unreadable mess, so they are the floor.
				minSize={{ width: 480, height: 440 }}
			>
				<div ref={bodyRef} className="about-body">
					<AboutHero medallion={layout.medallion} />

					<div
						ref={stackRef}
						className="about-stack space-y-3"
						style={{ padding: ABOUT_STACK_PADDING }}
					>
						<AchievementCard
							variant="theatre"
							portraitSize={layout.medallion}
							timelineOpen={layout.timelineOpen}
							onToggleTimeline={toggleTimeline}
							theme={theme}
							autoRunStats={autoRunStats}
							globalStats={globalStats}
							usageStats={usageStats}
							handsOnTimeMs={handsOnTimeMs}
							leaderboardRegistration={leaderboardRegistration}
							longestRunNote={longestRunRankLabel(standing?.longestRun)}
							afterStats={
								<LeaderboardStandingStrip
									theme={theme}
									standing={standing}
									loading={standingLoading}
								/>
							}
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

						{/* The house actions. Three abreast at the default width; they wrap
						    rather than squeeze their labels when the card is dragged narrow. */}
						<div
							className="grid gap-2.5"
							style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))' }}
						>
							<TheatreButton
								tone="velvet"
								onClick={() => openUrl('https://github.com/RunMaestro/Maestro')}
								data-testid="about-github"
							>
								<Github className="w-4 h-4" />
								GitHub
								<ExternalLink className="w-3.5 h-3.5 opacity-70" />
							</TheatreButton>

							<TheatreButton
								tone="velvet"
								onClick={() => setSharePreviewOpen(true)}
								data-testid="about-share-card"
							>
								<Share2 className="w-4 h-4" />
								Share Your Card
							</TheatreButton>

							{onOpenLeaderboardRegistration && (
								<TheatreButton
									tone="gold"
									onClick={onOpenLeaderboardRegistration}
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
								</TheatreButton>
							)}
						</div>

						{/* Origin: the line and the flags share one row */}
						<div className="flex items-center justify-center gap-3 pb-0.5">
							<span className="theatre-mono about-footer" style={{ color: theme.colors.textDim }}>
								Born in Austin, TX
							</span>
							<MaestroFlags width={34} />
						</div>
					</div>
				</div>
			</TheatreModal>

			{/* Hung over About as its own framed surface; Escape and the X come back here. */}
			{sharePreviewOpen && (
				<AchievementSharePreviewModal
					theme={theme}
					onClose={() => setSharePreviewOpen(false)}
					autoRunStats={autoRunStats}
					globalStats={globalStats}
					usageStats={usageStats}
					handsOnTimeMs={handsOnTimeMs}
					leaderboardRegistration={leaderboardRegistration}
				/>
			)}
		</>
	);
}
