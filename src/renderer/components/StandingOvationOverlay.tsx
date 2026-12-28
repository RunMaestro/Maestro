import { useState, useCallback, useEffect } from 'react';
import { ExternalLink, Trophy, Share2, Copy, Download, Check } from 'lucide-react';
import type { Theme, ThemeMode } from '../types';
import type { ConductorBadge } from '../constants/conductorBadges';
import { MODAL_PRIORITIES } from '../constants/modalPriorities';
import { ConductorPortrait } from './ConductorPortrait';
import { StandingOvationScene } from './StandingOvation/StandingOvationScene';
import { EscCloseButton } from './ui/EscCloseButton';
import { THEATRE_COLORS, theatreGoldOn } from '../utils/theatrePalette';
import { playLevelUpApplause } from '../services/levelUpApplause';
import {
	CelebrationOverlay,
	CELEBRATION_CONFETTI_COLORS,
	GILT_CARD_SHADOW,
	type ConfettiLauncher,
} from './ui/CelebrationOverlay';
import {
	CONDUCTOR_BADGES,
	formatCumulativeTime,
	formatTimeRemaining,
	getNextBadge,
} from '../constants/conductorBadges';
import { safeClipboardWriteBlob } from '../utils/clipboard';
import { openUrl } from '../utils/openUrl';
import { buildMaestroUrl } from '../utils/buildMaestroUrl';
import { logger } from '../utils/logger';
import { MAESTRO_LINKS } from './ui/MaestroLinks';
import { HoverTooltip } from './ui/HoverTooltip';
import { FittingLabel } from './ui/FittingLabel';

/** The swag shop entry of the shared Maestro links, so icon and copy match the About modal. */
const SWAG_LINK = MAESTRO_LINKS.find((link) => link.id === 'swag')!;

interface StandingOvationOverlayProps {
	theme: Theme;
	themeMode: ThemeMode;
	badge: ConductorBadge;
	isNewRecord?: boolean;
	recordTimeMs?: number;
	cumulativeTimeMs: number;
	onClose: () => void;
	onOpenLeaderboardRegistration?: () => void;
	isLeaderboardRegistered?: boolean;
	/** Whether confetti animations are disabled by user preference */
	disableConfetti?: boolean;
	/** Play the applause recording once as the overlay opens (setting `applauseOnLevelUp`). */
	playApplause?: boolean;
}

/** Portrait edge in px. Sized so the whole card fits a 1440x900 window without scrolling. */
const PORTRAIT_SIZE = 124;
/** Width of the gilt ring around the portrait, px. */
const PORTRAIT_RING = 4;

/** Letterspaced mono small caps, the theatre's label style. */
const MONO_CAPS = 'font-mono uppercase tracking-[0.28em]';

/**
 * Full-screen celebration for badge unlocks and new records: the new level's
 * conductor portrait in a gilt ring on a card, in front of a house on its feet
 * (StandingOvationScene), with confetti and, if the user turned it on,
 * applause.
 */
export function StandingOvationOverlay({
	theme,
	badge,
	isNewRecord = false,
	recordTimeMs,
	cumulativeTimeMs,
	onClose,
	onOpenLeaderboardRegistration,
	isLeaderboardRegistered,
	disableConfetti = false,
	playApplause = false,
}: StandingOvationOverlayProps) {
	// State
	const nextBadge = getNextBadge(badge);
	const [shareMenuOpen, setShareMenuOpen] = useState(false);
	const [copySuccess, setCopySuccess] = useState(false);

	// Accent colors. The gilt is fixed stage dressing; text in gold goes
	// through theatreGoldOn so it stays legible on a light card.
	const goldColor = '#FFD700';
	const purpleAccent = theme.colors.accent;
	const giltText = theatreGoldOn(theme.colors.bgSidebar);

	// The applause plays once from the top, and fades out if the overlay
	// closes before the recording ends.
	useEffect(() => {
		if (!playApplause) return;
		return playLevelUpApplause();
	}, [playApplause]);

	const handleFireConfetti = useCallback((launch: ConfettiLauncher) => {
		const defaults = {
			particleCount: 500,
			angle: 90,
			spread: 91,
			startVelocity: 74,
			gravity: 0.8,
			decay: 0.9,
			drift: 1.5,
			scalar: 1.2,
			ticks: 355,
			flat: false,
			shapes: ['circle', 'star', 'square'] as ('circle' | 'star' | 'square')[],
			colors: CELEBRATION_CONFETTI_COLORS,
		};

		launch({ ...defaults, origin: { x: 0.5, y: 1 } });
		launch({ ...defaults, origin: { x: 0, y: 1 } });
		launch({ ...defaults, origin: { x: 1, y: 1 } });
	}, []);

	// Generate shareable achievement card as canvas using theme colors
	const generateShareImage = useCallback(async (): Promise<HTMLCanvasElement> => {
		const canvas = document.createElement('canvas');
		const ctx = canvas.getContext('2d')!;

		// Card dimensions
		const width = 600;
		const height = 400;
		canvas.width = width;
		canvas.height = height;

		// Helper to ensure solid color (strip alpha if present, default to fallback)
		const ensureSolidColor = (color: string, fallback: string): string => {
			if (!color || color === 'transparent') return fallback;
			// Handle rgba - extract rgb and ignore alpha
			if (color.startsWith('rgba')) {
				const match = color.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
				if (match) {
					return `rgb(${match[1]}, ${match[2]}, ${match[3]})`;
				}
			}
			return color;
		};

		// Theme-aware colors
		const bgColor = ensureSolidColor(theme.colors.bgSidebar, '#1a1a2e');
		const bgSecondary = ensureSolidColor(theme.colors.bgActivity, '#16213e');
		const textMain = ensureSolidColor(theme.colors.textMain, '#FFFFFF');
		const textDim = ensureSolidColor(theme.colors.textDim, '#AAAAAA');
		const borderColor = ensureSolidColor(theme.colors.border, '#333333');

		// Background gradient using theme colors
		const bgGradient = ctx.createLinearGradient(0, 0, width, height);
		bgGradient.addColorStop(0, bgColor);
		bgGradient.addColorStop(1, bgSecondary);
		ctx.fillStyle = bgGradient;
		ctx.roundRect(0, 0, width, height, 16);
		ctx.fill();

		// Border
		ctx.strokeStyle = goldColor;
		ctx.lineWidth = 3;
		ctx.roundRect(0, 0, width, height, 16);
		ctx.stroke();

		// Header accent
		const headerGradient = ctx.createLinearGradient(0, 0, width, 100);
		headerGradient.addColorStop(0, `${purpleAccent}40`);
		headerGradient.addColorStop(1, 'transparent');
		ctx.fillStyle = headerGradient;
		ctx.fillRect(0, 0, width, 100);

		// Trophy icon (simplified circle)
		ctx.beginPath();
		ctx.arc(width / 2, 60, 30, 0, Math.PI * 2);
		const trophyGradient = ctx.createRadialGradient(width / 2, 60, 0, width / 2, 60, 30);
		trophyGradient.addColorStop(0, '#FFA500');
		trophyGradient.addColorStop(1, goldColor);
		ctx.fillStyle = trophyGradient;
		ctx.fill();

		// Trophy text
		ctx.fillStyle = textMain;
		ctx.font = 'bold 28px system-ui';
		ctx.textAlign = 'center';
		ctx.fillText('🏆', width / 2, 70);

		// "Standing Ovation" title
		ctx.font = 'bold 24px system-ui';
		ctx.fillStyle = goldColor;
		ctx.textAlign = 'center';
		ctx.fillText('STANDING OVATION', width / 2, 120);

		// Achievement type
		ctx.font = '16px system-ui';
		ctx.fillStyle = textMain;
		ctx.fillText(isNewRecord ? 'New Personal Record!' : 'Achievement Unlocked!', width / 2, 145);

		// Level badge
		ctx.font = 'bold 18px system-ui';
		ctx.fillStyle = goldColor;
		ctx.fillText(`⭐ Level ${badge.level} ⭐`, width / 2, 180);

		// Badge name
		ctx.font = 'bold 28px system-ui';
		ctx.fillStyle = purpleAccent;
		ctx.fillText(badge.name, width / 2, 215);

		// Flavor text
		ctx.font = 'italic 14px system-ui';
		ctx.fillStyle = textDim;
		const flavorLines = wrapText(ctx, `"${badge.flavorText}"`, width - 80);
		let yOffset = 250;
		flavorLines.forEach((line) => {
			ctx.fillText(line, width / 2, yOffset);
			yOffset += 18;
		});

		// Stats box with theme border
		const statsY = 300;
		ctx.fillStyle = bgSecondary;
		ctx.beginPath();
		ctx.roundRect(50, statsY - 10, width - 100, 50, 8);
		ctx.fill();
		ctx.strokeStyle = borderColor;
		ctx.lineWidth = 1;
		ctx.stroke();

		ctx.font = '14px system-ui';
		ctx.fillStyle = textDim;
		ctx.textAlign = 'left';
		ctx.fillText('Total AutoRun:', 70, statsY + 15);
		ctx.fillStyle = textMain;
		ctx.font = 'bold 14px system-ui';
		ctx.fillText(formatCumulativeTime(cumulativeTimeMs), 180, statsY + 15);

		if (recordTimeMs) {
			ctx.fillStyle = textDim;
			ctx.font = '14px system-ui';
			ctx.textAlign = 'left';
			ctx.fillText('Longest Run:', 350, statsY + 15);
			ctx.fillStyle = isNewRecord ? goldColor : textMain;
			ctx.font = 'bold 14px system-ui';
			ctx.fillText(formatCumulativeTime(recordTimeMs), 450, statsY + 15);
		}

		// Footer branding
		ctx.font = 'bold 12px system-ui';
		ctx.fillStyle = textDim;
		ctx.textAlign = 'center';
		ctx.fillText('MAESTRO • Agent Orchestration Command Center', width / 2, height - 20);

		return canvas;
	}, [badge, cumulativeTimeMs, recordTimeMs, isNewRecord, purpleAccent, theme.colors]);

	// Helper to wrap text
	const wrapText = (ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] => {
		const words = text.split(' ');
		const lines: string[] = [];
		let currentLine = '';

		words.forEach((word) => {
			const testLine = currentLine ? `${currentLine} ${word}` : word;
			const metrics = ctx.measureText(testLine);
			if (metrics.width > maxWidth && currentLine) {
				lines.push(currentLine);
				currentLine = word;
			} else {
				currentLine = testLine;
			}
		});
		if (currentLine) lines.push(currentLine);
		return lines;
	};

	// Copy to clipboard
	const copyToClipboard = useCallback(async () => {
		try {
			const canvas = await generateShareImage();
			const blob = await new Promise<Blob | null>((resolve) => {
				canvas.toBlob((b) => resolve(b), 'image/png');
			});
			if (blob) {
				const ok = await safeClipboardWriteBlob([new ClipboardItem({ 'image/png': blob })]);
				if (ok) {
					setCopySuccess(true);
					setTimeout(() => setCopySuccess(false), 2000);
				}
			}
		} catch (error) {
			// Canvas/image generation errors - not clipboard
			logger.error('Failed to generate share image:', undefined, error);
		}
	}, [generateShareImage]);

	// Download as image
	const downloadImage = useCallback(async () => {
		try {
			const canvas = await generateShareImage();
			const link = document.createElement('a');
			link.download = `maestro-achievement-level-${badge.level}.png`;
			link.href = canvas.toDataURL('image/png');
			link.click();
		} catch (error) {
			logger.error('Failed to download image:', undefined, error);
		}
	}, [generateShareImage, badge.level]);

	return (
		<CelebrationOverlay
			theme={theme}
			priority={MODAL_PRIORITIES.STANDING_OVATION}
			layerName="Standing Ovation Achievement"
			borderColor={THEATRE_COLORS.gold}
			boxShadow={GILT_CARD_SHADOW}
			backdropOpacity={1}
			backdrop={<StandingOvationScene />}
			cardClassName="flex flex-col"
			cardStyle={{ maxHeight: 'calc(100vh - 2rem)' }}
			closeDelayMs={1500}
			closeOnEnter={false}
			disableConfetti={disableConfetti}
			onFireConfetti={handleFireConfetti}
			onClose={onClose}
		>
			{({ isClosing, handleClose: handleTakeABow }) => (
				<>
					<EscCloseButton
						theme={theme}
						onClose={handleTakeABow}
						className="absolute top-3 right-3 z-10"
						testId="standing-ovation-close"
					/>

					{/* Scrolling body: fits a 1440x900 window whole; scrolls only in a smaller one */}
					<div
						className="flex-1 min-h-0 overflow-y-auto scrollbar-thin"
						data-testid="standing-ovation-body"
					>
						{/* Header */}
						<div
							className="relative px-6 pt-5 pb-1 text-center"
							style={{
								background: `linear-gradient(180deg, ${purpleAccent}20 0%, transparent 100%)`,
							}}
						>
							<h1 className={`text-xs font-bold ${MONO_CAPS}`} style={{ color: giltText }}>
								Standing Ovation
							</h1>
							<p className="text-xs mt-1" style={{ color: theme.colors.textDim }}>
								{isNewRecord ? 'New Personal Record!' : 'Achievement Unlocked!'}
							</p>
						</div>

						{/* The new level's conductor, in a gilt ring */}
						<div className="flex justify-center pt-2 pb-3">
							<div
								className="rounded-full"
								data-testid="standing-ovation-portrait"
								style={{
									padding: PORTRAIT_RING,
									background: `linear-gradient(140deg, #8a6516, ${THEATRE_COLORS.goldBright} 30%, #7c5a12 52%, ${THEATRE_COLORS.gold} 74%, #9c7418)`,
									boxShadow: `0 0 0 1px #0f0819, 0 0 32px ${THEATRE_COLORS.goldBright}55`,
								}}
							>
								<ConductorPortrait badge={badge} size={PORTRAIT_SIZE} className="rounded-full" />
							</div>
						</div>

						{/* Badge info */}
						<div className="px-6 pb-4 text-center">
							<div
								className={`text-xs mb-1 ${MONO_CAPS}`}
								style={{ color: theme.colors.textDim }}
								data-testid="standing-ovation-level"
							>
								Level {badge.level} of {CONDUCTOR_BADGES.length}
							</div>

							<h2
								className="text-3xl font-bold leading-tight mb-2"
								style={{ color: giltText, fontFamily: 'Georgia, "Times New Roman", serif' }}
								data-testid="standing-ovation-badge-name"
							>
								{badge.name}
							</h2>

							<p className="text-sm mb-1.5" style={{ color: theme.colors.textMain }}>
								{badge.description}
							</p>

							{/* Flavor text */}
							<p className="text-xs italic mb-3" style={{ color: theme.colors.textDim }}>
								"{badge.flavorText}"
							</p>

							{/* Example conductor */}
							<div
								className="px-3 py-2 rounded-lg mb-3 text-left"
								style={{
									backgroundColor: theme.colors.bgActivity,
									border: `1px solid ${theme.colors.border}`,
								}}
							>
								<div className="flex items-baseline justify-between gap-2">
									<p className="text-xs" style={{ color: theme.colors.textDim }}>
										Example Maestro
									</p>
									<p className="text-xs" style={{ color: theme.colors.textDim }}>
										{badge.exampleConductor.era}
									</p>
								</div>
								<p className="font-medium text-sm" style={{ color: theme.colors.textMain }}>
									{badge.exampleConductor.name}
								</p>
								<p className="text-xs mt-0.5" style={{ color: theme.colors.textDim }}>
									{badge.exampleConductor.achievement}
								</p>
								<button
									onClick={() => openUrl(badge.exampleConductor.wikipediaUrl)}
									className="inline-flex items-center gap-1 text-xs mt-1 hover:underline"
									style={{ color: purpleAccent }}
								>
									<ExternalLink className="w-3 h-3" />
									Learn more on Wikipedia
								</button>
							</div>

							{/* Stats */}
							<div
								className={`grid ${recordTimeMs ? 'grid-cols-3' : 'grid-cols-2'} gap-2 mb-2`}
								data-testid="standing-ovation-stats"
							>
								<StatTile
									theme={theme}
									value={formatCumulativeTime(cumulativeTimeMs)}
									label="Total AutoRun"
								/>
								{recordTimeMs ? (
									<StatTile
										theme={theme}
										value={formatCumulativeTime(recordTimeMs)}
										label={isNewRecord ? 'New Record' : 'Longest Run'}
										valueColor={isNewRecord ? giltText : undefined}
									/>
								) : null}
								{nextBadge ? (
									<StatTile theme={theme} value={nextBadge.name} label="Next level" />
								) : (
									<StatTile
										theme={theme}
										value="Top rank"
										label="Next level"
										valueColor={giltText}
									/>
								)}
							</div>

							{/* Next level info */}
							{nextBadge && (
								<div className="text-xs" style={{ color: theme.colors.textDim }}>
									<span>Next: </span>
									<span style={{ color: purpleAccent }}>{nextBadge.name}</span>
									<span> • {formatTimeRemaining(cumulativeTimeMs, nextBadge)}</span>
								</div>
							)}

							{!nextBadge && (
								<div className="text-xs" style={{ color: giltText }}>
									You have achieved the highest rank! A true Titan of the Baton.
								</div>
							)}
						</div>
					</div>

					{/* Actions - pinned below the scrolling body, never scrolled away */}
					<div
						className="shrink-0 px-6 py-4 space-y-2"
						data-testid="standing-ovation-actions"
						style={{ borderTop: `1px solid ${theme.colors.border}` }}
					>
						<button
							onClick={handleTakeABow}
							disabled={isClosing}
							className="w-full py-2.5 rounded-lg font-medium transition-all hover:scale-[1.02] disabled:opacity-70 disabled:cursor-not-allowed"
							style={{
								background: `linear-gradient(135deg, ${purpleAccent} 0%, ${goldColor} 100%)`,
								color: '#FFFFFF',
								boxShadow: `0 4px 20px ${purpleAccent}40`,
							}}
						>
							{isClosing ? '🎉 Bravo! 🎉' : 'Take a Bow'}
						</button>

						{/* Secondary actions share one row */}
						<div className="flex gap-2">
							{/* Share options */}
							<div className="relative flex-1 min-w-0">
								<button
									onClick={() => setShareMenuOpen(!shareMenuOpen)}
									className="w-full px-3 py-2 rounded-lg text-sm font-medium transition-all flex items-center hover:opacity-90"
									style={{
										backgroundColor: theme.colors.bgActivity,
										color: theme.colors.textMain,
										border: `1px solid ${theme.colors.border}`,
									}}
								>
									<FittingLabel
										label="Share Achievement"
										shortLabel="Share"
										icon={<Share2 className="w-4 h-4" />}
									/>
								</button>

								{shareMenuOpen && (
									<div
										className="absolute bottom-full left-0 right-0 mb-2 p-2 rounded-lg shadow-xl"
										style={{
											backgroundColor: theme.colors.bgSidebar,
											border: `1px solid ${theme.colors.border}`,
										}}
									>
										<button
											onClick={async () => {
												await copyToClipboard();
												setTimeout(() => setShareMenuOpen(false), 1000);
											}}
											className="w-full flex items-center gap-3 px-3 py-2 rounded hover:bg-white/10 transition-colors"
										>
											{copySuccess ? (
												<Check className="w-4 h-4" style={{ color: theme.colors.success }} />
											) : (
												<Copy className="w-4 h-4" style={{ color: theme.colors.textDim }} />
											)}
											<span style={{ color: theme.colors.textMain }}>
												{copySuccess ? 'Copied!' : 'Copy to Clipboard'}
											</span>
										</button>
										<button
											onClick={() => {
												downloadImage();
												setShareMenuOpen(false);
											}}
											className="w-full flex items-center gap-3 px-3 py-2 rounded hover:bg-white/10 transition-colors"
										>
											<Download className="w-4 h-4" style={{ color: theme.colors.textDim }} />
											<span style={{ color: theme.colors.textMain }}>Save as Image</span>
										</button>
									</div>
								)}
							</div>

							{/* Leaderboard Registration */}
							{onOpenLeaderboardRegistration && !isLeaderboardRegistered && (
								<button
									onClick={() => {
										onClose();
										onOpenLeaderboardRegistration();
									}}
									className="flex-1 min-w-0 px-3 py-2 rounded-lg text-sm font-medium transition-all flex items-center hover:opacity-90"
									style={{
										backgroundColor: `${goldColor}20`,
										color: goldColor,
										border: `1px solid ${goldColor}60`,
									}}
								>
									<FittingLabel
										label="Join Global Leaderboard"
										shortLabel="Leaderboard"
										icon={<Trophy className="w-4 h-4" />}
									/>
								</button>
							)}

							{/* Swag shop: icon only, same link, icon and hover text as the About modal */}
							<HoverTooltip label={SWAG_LINK.description} theme={theme}>
								<button
									onClick={() => openUrl(buildMaestroUrl(SWAG_LINK.url))}
									aria-label={SWAG_LINK.title}
									className="h-full px-3 py-2 rounded-lg transition-all flex items-center justify-center hover:opacity-90"
									style={{
										backgroundColor: theme.colors.bgActivity,
										color: goldColor,
										border: `1px solid ${theme.colors.border}`,
									}}
								>
									<SWAG_LINK.Icon className="w-4 h-4" />
								</button>
							</HoverTooltip>
						</div>
					</div>
				</>
			)}
		</CelebrationOverlay>
	);
}

/** One figure under the card's portrait: a value over its label. */
function StatTile({
	theme,
	value,
	label,
	valueColor,
}: {
	theme: Theme;
	value: string;
	label: string;
	valueColor?: string;
}) {
	return (
		<div
			className="px-2 py-1.5 rounded-lg min-w-0"
			style={{
				backgroundColor: theme.colors.bgActivity,
				border: `1px solid ${theme.colors.border}`,
			}}
		>
			<div
				className="font-bold text-sm leading-tight"
				style={{ color: valueColor ?? theme.colors.textMain }}
			>
				{value}
			</div>
			<div className="text-xs-plus truncate" style={{ color: theme.colors.textDim }}>
				{label}
			</div>
		</div>
	);
}

export default StandingOvationOverlay;
