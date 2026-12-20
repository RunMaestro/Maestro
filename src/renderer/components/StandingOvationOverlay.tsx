import React, { useEffect, useRef, useState, useCallback } from 'react';
import { ExternalLink, Trophy, Clock, Star, Share2, Copy, Download, Check } from 'lucide-react';
import confetti from 'canvas-confetti';
import type { Theme, ThemeMode } from '../types';
import type { ConductorBadge } from '../constants/conductorBadges';
import { useModalLayer } from '../hooks/ui/useModalLayer';
import { MODAL_PRIORITIES } from '../constants/modalPriorities';
import { AnimatedMaestro } from './MaestroSilhouette';
import { EscCloseButton } from './ui/EscCloseButton';
import {
	formatCumulativeTime,
	formatTimeRemaining,
	getNextBadge,
} from '../constants/conductorBadges';
import { safeClipboardWriteBlob } from '../utils/clipboard';
import { openUrl } from '../utils/openUrl';
import { buildMaestroUrl } from '../utils/buildMaestroUrl';
import { logger } from '../utils/logger';
import { Z_LAYERS } from '../constants/zLayers';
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
}

/** Silhouette height in px. Sized so the whole card fits a 720px-tall window. */
const MAESTRO_SIZE = 96;

/**
 * Full-screen celebration overlay for badge unlocks and new records
 * Features animated maestro, confetti-like effects, and badge information
 */
export function StandingOvationOverlay({
	theme,
	themeMode,
	badge,
	isNewRecord = false,
	recordTimeMs,
	cumulativeTimeMs,
	onClose,
	onOpenLeaderboardRegistration,
	isLeaderboardRegistered,
	disableConfetti = false,
}: StandingOvationOverlayProps) {
	const containerRef = useRef<HTMLDivElement>(null);
	const onCloseRef = useRef(onClose);
	onCloseRef.current = onClose;

	// Ref for the close handler that includes confetti animation
	const handleCloseRef = useRef<() => void>(() => {});

	// State
	const nextBadge = getNextBadge(badge);
	const isDark = themeMode === 'dark';
	const maestroVariant = isDark ? 'light' : 'dark';
	const [shareMenuOpen, setShareMenuOpen] = useState(false);
	const [copySuccess, setCopySuccess] = useState(false);
	const [isClosing, setIsClosing] = useState(false);

	// Accent colors
	const goldColor = '#FFD700';
	const purpleAccent = theme.colors.accent;

	// Confetti colors from playground
	const confettiColors = React.useMemo(
		() => [
			'#FFD700', // Gold
			'#FF6B6B', // Red
			'#4ECDC4', // Teal
			'#45B7D1', // Blue
			'#FFA726', // Orange
			'#BA68C8', // Purple
			'#F48FB1', // Pink
			'#FFEAA7', // Yellow
		],
		[]
	);

	// Fire confetti from multiple origins with playground settings
	const fireConfetti = useCallback(() => {
		// Skip if disabled by user preference
		if (disableConfetti) return;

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
			colors: confettiColors,
			zIndex: Z_LAYERS.CONFETTI,
			disableForReducedMotion: true,
		};

		// Center burst
		confetti({
			...defaults,
			origin: { x: 0.5, y: 1 },
		});

		// Left burst
		confetti({
			...defaults,
			origin: { x: 0, y: 1 },
		});

		// Right burst
		confetti({
			...defaults,
			origin: { x: 1, y: 1 },
		});
	}, [confettiColors, disableConfetti]);

	// Fire confetti on mount only - empty deps to run once
	useEffect(() => {
		fireConfetti();
	}, []);

	// Handle graceful close with confetti
	const handleTakeABow = useCallback(() => {
		if (isClosing) return;
		setIsClosing(true);

		// Fire closing confetti burst
		fireConfetti();

		// Wait for confetti animation then close
		setTimeout(() => {
			onClose();
		}, 1500);
	}, [isClosing, onClose, fireConfetti]);

	// Register with layer stack
	useModalLayer(MODAL_PRIORITIES.STANDING_OVATION, 'Standing Ovation Achievement', () =>
		handleCloseRef.current()
	);

	// Focus container on mount
	useEffect(() => {
		containerRef.current?.focus();
	}, []);

	// Update close handler ref when handleTakeABow changes
	useEffect(() => {
		handleCloseRef.current = handleTakeABow;
	}, [handleTakeABow]);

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
		<>
			{/* Dark backdrop - lowest layer (z-index 99997) */}
			<div
				className="fixed inset-0 z-[99997] animate-in fade-in duration-500"
				onClick={handleTakeABow}
				style={{
					backgroundColor: 'rgba(0, 0, 0, 0.85)',
				}}
			/>

			{/* Confetti renders at Z_LAYERS.CONFETTI (set in fireConfetti) */}

			{/* Modal container - highest layer (z-index 99999) */}
			<div
				ref={containerRef}
				className="fixed inset-0 flex items-center justify-center z-[99999] pointer-events-none p-4"
				role="dialog"
				aria-modal="true"
				aria-label="Standing Ovation Achievement"
				tabIndex={-1}
			>
				{/* Main content card. A column, not one scroll box: the body scrolls and
				    the actions stay pinned, so the way out is on screen at any window
				    height or font zoom. */}
				<div
					className={`relative max-w-lg w-full flex flex-col rounded-2xl shadow-2xl overflow-hidden transition-all duration-500 pointer-events-auto ${
						isClosing ? 'opacity-0 scale-95' : 'animate-in zoom-in-95'
					}`}
					onClick={(e) => e.stopPropagation()}
					style={{
						backgroundColor: theme.colors.bgSidebar,
						border: `2px solid ${goldColor}`,
						boxShadow: `0 0 40px rgba(0, 0, 0, 0.5)`,
						maxHeight: 'calc(100vh - 2rem)',
					}}
				>
					<EscCloseButton
						theme={theme}
						onClose={handleTakeABow}
						className="absolute top-3 right-3 z-10"
						testId="standing-ovation-close"
					/>

					{/* Scrolling body */}
					<div
						className="flex-1 min-h-0 overflow-y-auto scrollbar-thin"
						data-testid="standing-ovation-body"
					>
						{/* Header with glow */}
						<div
							className="relative px-6 pt-5 pb-2 text-center"
							style={{
								background: `linear-gradient(180deg, ${purpleAccent}20 0%, transparent 100%)`,
							}}
						>
							{/* Trophy icon */}
							<div className="flex justify-center mb-2">
								<div
									className="relative p-2.5 rounded-full animate-bounce"
									style={{
										background: `linear-gradient(135deg, ${goldColor} 0%, #FFA500 100%)`,
										boxShadow: `0 0 30px ${goldColor}60`,
									}}
								>
									<Trophy className="w-6 h-6 text-white" />
								</div>
							</div>

							{/* Title */}
							<h1
								className="text-2xl font-bold tracking-wider mb-1"
								style={{
									color: goldColor,
									textShadow: `0 0 20px ${goldColor}60`,
								}}
							>
								STANDING OVATION
							</h1>

							<p className="text-sm" style={{ color: theme.colors.textMain }}>
								{isNewRecord ? 'New Personal Record!' : 'Achievement Unlocked!'}
							</p>
						</div>

						{/* Maestro silhouette */}
						<div className="flex justify-center py-2">
							<div
								className="relative"
								style={{
									filter: `drop-shadow(0 0 20px ${purpleAccent}60)`,
								}}
							>
								<AnimatedMaestro variant={maestroVariant} size={MAESTRO_SIZE} />
							</div>
						</div>

						{/* Badge info */}
						<div className="px-6 pb-4 text-center">
							{/* Badge name */}
							<div className="flex items-center justify-center gap-2 mb-1">
								<Star className="w-4 h-4" style={{ color: goldColor }} />
								<span className="text-base font-bold" style={{ color: theme.colors.textMain }}>
									Level {badge.level}
								</span>
								<Star className="w-4 h-4" style={{ color: goldColor }} />
							</div>

							<h2 className="text-xl font-bold mb-2" style={{ color: purpleAccent }}>
								{badge.name}
							</h2>

							<p className="text-sm mb-2" style={{ color: theme.colors.textDim }}>
								{badge.description}
							</p>

							{/* Flavor text */}
							<p
								className="text-xs italic mb-3"
								style={{ color: theme.colors.textMain, opacity: 0.8 }}
							>
								"{badge.flavorText}"
							</p>

							{/* Example conductor */}
							<div
								className="p-2.5 rounded-lg mb-3"
								style={{
									backgroundColor: theme.colors.bgActivity,
									border: `1px solid ${theme.colors.border}`,
								}}
							>
								<p className="text-xs mb-1" style={{ color: theme.colors.textDim }}>
									Example Maestro
								</p>
								<p className="font-medium" style={{ color: theme.colors.textMain }}>
									{badge.exampleConductor.name}
								</p>
								<p className="text-xs" style={{ color: theme.colors.textDim }}>
									{badge.exampleConductor.era}
								</p>
								<p className="text-xs mt-1" style={{ color: theme.colors.textDim }}>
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
								className="grid grid-cols-2 gap-4 p-2.5 rounded-lg mb-3"
								style={{
									backgroundColor: theme.colors.bgActivity,
									border: `1px solid ${theme.colors.border}`,
								}}
							>
								<div>
									<div className="flex items-center justify-center gap-1 mb-1">
										<Clock className="w-3 h-3" style={{ color: theme.colors.textDim }} />
										<span className="text-xs" style={{ color: theme.colors.textDim }}>
											Total AutoRun
										</span>
									</div>
									<span className="font-mono font-bold" style={{ color: theme.colors.textMain }}>
										{formatCumulativeTime(cumulativeTimeMs)}
									</span>
								</div>
								{recordTimeMs && (
									<div>
										<div className="flex items-center justify-center gap-1 mb-1">
											<Trophy className="w-3 h-3" style={{ color: goldColor }} />
											<span className="text-xs" style={{ color: theme.colors.textDim }}>
												{isNewRecord ? 'New Record' : 'Longest Run'}
											</span>
										</div>
										<span
											className="font-mono font-bold"
											style={{ color: isNewRecord ? goldColor : theme.colors.textMain }}
										>
											{formatCumulativeTime(recordTimeMs)}
										</span>
									</div>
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
								<div className="text-xs" style={{ color: goldColor }}>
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
				</div>
			</div>
		</>
	);
}

export default StandingOvationOverlay;
