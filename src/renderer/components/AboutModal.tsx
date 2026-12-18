import { useRef, useCallback } from 'react';
import { Wordmark } from './ui/Wordmark';
import { X, Wand2, ExternalLink, FileCode, BarChart3, Trophy, Check } from 'lucide-react';
import { Spinner } from './ui/Spinner';
import { GhostIconButton } from './ui/GhostIconButton';
import type { Theme, AutoRunStats, MaestroUsageStats, LeaderboardRegistration } from '../types';
import { MODAL_PRIORITIES } from '../constants/modalPriorities';
import { AchievementCard } from './AchievementCard';
import { formatTokensCompact } from '../utils/formatters';
import { formatDurationHuman } from '../../shared/formatters';
import { Modal } from './ui/Modal';
import { buildMaestroUrl } from '../utils/buildMaestroUrl';
import { MAESTRO_LINKS } from './ui/MaestroLinks';
import { HoverTooltip } from './ui/HoverTooltip';
import { openUrl } from '../utils/openUrl';
import { useGlobalAgentStats } from '../hooks/stats/useGlobalAgentStats';
import { MaestroFlags } from './ui/MaestroFlags';
import { useAppStartedAt } from '../hooks/ui/useAppStartedAt';
import { describeAppUptime } from '../../shared/appUptime';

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
	const appStartedAt = useAppStartedAt();
	const uptime = appStartedAt === undefined ? null : describeAppUptime(appStartedAt);

	// Use ref to avoid re-registering layer when onClose changes
	const onCloseRef = useRef(onClose);
	onCloseRef.current = onClose;

	// formatTokensCompact and formatSize imported from ../utils/formatters

	const formatDuration = formatDurationHuman;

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

	// Custom header with the shared Maestro link buttons (includes close button)
	const customHeader = (
		<div
			className="p-4 border-b flex items-center justify-between shrink-0"
			style={{ borderColor: theme.colors.border }}
		>
			<div className="flex items-center gap-2">
				<h2 className="text-sm font-bold" style={{ color: theme.colors.textMain }}>
					About Maestro
				</h2>
				{MAESTRO_LINKS.map(({ id, title, description, url, Icon }) => (
					<HoverTooltip key={id} label={description} theme={theme}>
						<GhostIconButton
							onClick={() => openUrl(buildMaestroUrl(url))}
							ariaLabel={title}
							color={theme.colors.accent}
						>
							<Icon className="w-4 h-4" />
						</GhostIconButton>
					</HoverTooltip>
				))}
			</div>
			<GhostIconButton onClick={onClose} color={theme.colors.textDim} ariaLabel="Close modal">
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
			// Sized to fit the whole card without scrolling at the default font
			// scale: 640px keeps the four stat tiles and the two-column statistics
			// grid on one line each, and 95vh gives the content every pixel the
			// viewport allows before the scrollbar has to appear.
			width={640}
			maxHeight="95vh"
			customHeader={customHeader}
			showHeader={true}
			resizeKey="about"
			// Below these the achievement tiles and the two-column stats grid start
			// wrapping into an unreadable mess, so they are the floor.
			minSize={{ width: 460, height: 420 }}
		>
			<div className="space-y-4">
				{/* Logo and Title */}
				<div className="flex items-center gap-4">
					<Wand2 className="w-12 h-12" style={{ color: theme.colors.accent }} />
					<div>
						<div className="flex items-baseline gap-2">
							<Wordmark as="h1" className="text-2xl" style={{ color: theme.colors.textMain }} />
							<span className="text-xs font-mono" style={{ color: theme.colors.textDim }}>
								v{__APP_VERSION__}
								{__COMMIT_HASH__ && ` (${__COMMIT_HASH__})`}
							</span>
							{uptime && (
								<span
									className="text-xs font-mono"
									style={{ color: theme.colors.textDim }}
									title={`Running since ${uptime.since}`}
									data-testid="about-uptime"
								>
									up {uptime.duration}
								</span>
							)}
						</div>
						<p className="text-xs opacity-70" style={{ color: theme.colors.textDim }}>
							Agent Orchestration Command Center
						</p>
					</div>
				</div>

				{/* Achievements Section */}
				<AchievementCard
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

				{/* Global Usage Stats - show loading or stats from all Claude projects */}
				<div
					className="p-4 rounded border"
					style={{ borderColor: theme.colors.border, backgroundColor: theme.colors.bgActivity }}
				>
					<div className="flex items-center gap-2 mb-3">
						<BarChart3 className="w-4 h-4" style={{ color: theme.colors.accent }} />
						<span className="text-sm font-bold" style={{ color: theme.colors.textMain }}>
							Global Statistics
						</span>
						{!isStatsComplete && <Spinner size={12} color={theme.colors.textDim} />}
					</div>
					{loading ? (
						<div className="flex items-center justify-center py-4 gap-2">
							<Spinner size={16} color={theme.colors.textDim} />
							<span className="text-xs" style={{ color: theme.colors.textDim }}>
								Loading stats...
							</span>
						</div>
					) : globalStats ? (
						<div className="space-y-3 text-xs">
							{/* Totals Grid */}
							<div className="grid grid-cols-2 gap-3">
								{/* Sessions & Messages */}
								<div className="flex justify-between">
									<span style={{ color: theme.colors.textDim }}>Sessions</span>
									<span className="font-mono font-bold" style={{ color: theme.colors.textMain }}>
										{formatTokensCompact(globalStats.totalSessions)}
									</span>
								</div>
								<div className="flex justify-between">
									<span style={{ color: theme.colors.textDim }}>Messages</span>
									<span className="font-mono font-bold" style={{ color: theme.colors.textMain }}>
										{formatTokensCompact(globalStats.totalMessages)}
									</span>
								</div>

								{/* Tokens */}
								<div className="flex justify-between">
									<span style={{ color: theme.colors.textDim }}>Input Tokens</span>
									<span className="font-mono font-bold" style={{ color: theme.colors.textMain }}>
										{formatTokensCompact(globalStats.totalInputTokens)}
									</span>
								</div>
								<div className="flex justify-between">
									<span style={{ color: theme.colors.textDim }}>Output Tokens</span>
									<span className="font-mono font-bold" style={{ color: theme.colors.textMain }}>
										{formatTokensCompact(globalStats.totalOutputTokens)}
									</span>
								</div>

								{/* Cache Tokens (if any) */}
								{(globalStats.totalCacheReadTokens > 0 ||
									globalStats.totalCacheCreationTokens > 0) && (
									<>
										<div className="flex justify-between">
											<span style={{ color: theme.colors.textDim }}>Cache Read</span>
											<span
												className="font-mono font-bold"
												style={{ color: theme.colors.textMain }}
											>
												{formatTokensCompact(globalStats.totalCacheReadTokens)}
											</span>
										</div>
										<div className="flex justify-between">
											<span style={{ color: theme.colors.textDim }}>Cache Creation</span>
											<span
												className="font-mono font-bold"
												style={{ color: theme.colors.textMain }}
											>
												{formatTokensCompact(globalStats.totalCacheCreationTokens)}
											</span>
										</div>
									</>
								)}

								{/* Active Time & Total Cost - show cost only if we have cost data */}
								{(handsOnTimeMs > 0 || globalStats.hasCostData) && (
									<div
										className="flex justify-between col-span-2 pt-2 border-t"
										style={{ borderColor: theme.colors.border }}
									>
										{handsOnTimeMs > 0 && (
											<span style={{ color: theme.colors.textDim }}>
												Hands-on Time: {formatDuration(handsOnTimeMs)}
											</span>
										)}
										{!handsOnTimeMs && globalStats.hasCostData && (
											<span style={{ color: theme.colors.textDim }}>Total Cost</span>
										)}
										{globalStats.hasCostData && (
											<span
												className={`font-mono font-bold ${!isStatsComplete ? 'animate-pulse' : ''}`}
												style={{ color: theme.colors.success }}
											>
												$
												{(globalStats.totalCostUsd ?? 0).toLocaleString('en-US', {
													minimumFractionDigits: 2,
													maximumFractionDigits: 2,
												})}
											</span>
										)}
									</div>
								)}
							</div>
						</div>
					) : (
						<div className="text-xs text-center py-2" style={{ color: theme.colors.textDim }}>
							No sessions found
						</div>
					)}
				</div>

				{/* Action Links */}
				<div className="flex gap-2">
					{/* Project Link */}
					<button
						onClick={() => openUrl('https://github.com/RunMaestro/Maestro')}
						className="flex-1 flex items-center justify-between p-3 rounded border hover:bg-white/5 transition-colors"
						style={{ borderColor: theme.colors.border }}
					>
						<div className="flex items-center gap-2">
							<FileCode className="w-4 h-4" style={{ color: theme.colors.accent }} />
							<span className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
								GitHub
							</span>
						</div>
						<ExternalLink className="w-4 h-4" style={{ color: theme.colors.textDim }} />
					</button>

					{/* Leaderboard Registration */}
					{onOpenLeaderboardRegistration && (
						<button
							onClick={onOpenLeaderboardRegistration}
							className="flex-1 flex items-center justify-between p-3 rounded border hover:bg-white/5 transition-colors"
							style={{
								borderColor: isLeaderboardRegistered ? theme.colors.success : theme.colors.accent,
								backgroundColor: isLeaderboardRegistered ? `${theme.colors.success}10` : undefined,
							}}
						>
							<div className="flex items-center gap-2">
								<Trophy
									className="w-4 h-4"
									style={{ color: isLeaderboardRegistered ? theme.colors.success : '#FFD700' }}
								/>
								<span className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
									{isLeaderboardRegistered ? 'Leaderboard' : 'Join Leaderboard'}
								</span>
							</div>
							{isLeaderboardRegistered ? (
								<Check className="w-4 h-4" style={{ color: theme.colors.success }} />
							) : (
								<ExternalLink className="w-4 h-4" style={{ color: theme.colors.textDim }} />
							)}
						</button>
					)}
				</div>

				{/* Divider */}
				<div className="border-t" style={{ borderColor: theme.colors.border }} />

				{/* Origin Section - centered */}
				<div className="flex flex-col items-center gap-2 py-1">
					<span className="text-xs" style={{ color: theme.colors.textMain }}>
						Born in Austin, TX
					</span>
					<MaestroFlags width={40} />
				</div>
			</div>
		</Modal>
	);
}
