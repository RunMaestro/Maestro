/**
 * The achievement share card: the PNG a conductor posts to social.
 *
 * One rendering for every surface that shows or exports the card: the framed
 * preview in About Maestro, the Copy / Save popover (`AchievementShareButton`,
 * on the Usage Dashboard and the Playground), and `maestro-cli
 * achievement-card`, which asks the renderer to draw it. Preview, copy and save
 * all hand around the data URL this produces, so what the user sees is the
 * exact PNG that lands on the clipboard or on disk.
 *
 * The card is drawn on one of the bundled theatre paintings (the user picks it
 * in the preview; `ACHIEVEMENT_CARD_BACKGROUNDS` lists them) and hung in the
 * gilt frame, which is part of the PNG: the preview shows the image and
 * nothing around it, so the frame a person sees is the frame they share.
 *
 * The drawing is fixed colours (it is a social card, not a themed surface);
 * keep edits in lockstep with the visual design.
 */

import type { AutoRunStats, MaestroUsageStats, LeaderboardRegistration } from '../types';
import { getBadgeForTime, formatCumulativeTime } from '../constants/conductorBadges';
import { formatTokensCompact } from './formatters';
import maestroWandIcon from '../assets/icon-wand.png';
import grandHallArt from '../assets/share-card/grand-hall.webp';
import velvetCurtainArt from '../assets/share-card/velvet-curtain.webp';
import spotlightArt from '../assets/share-card/spotlight.webp';
import constellationArt from '../assets/share-card/constellation.webp';
import artDecoArt from '../assets/share-card/art-deco.webp';
import {
	DEFAULT_ACHIEVEMENT_CARD_BACKGROUND,
	isAchievementCardBackgroundId,
	type AchievementCardBackgroundId,
} from '../../shared/achievementCardBackgrounds';
import { wrapCanvasText } from './canvasText';
import { giltFrameInsets, loadGiltFramePieces, paintGiltFrame } from './giltFrameCanvas';
import { loadImageElement } from './loadImage';
import { safeStorageGet } from './safeLocalStorage';
import { THEATRE_COLORS } from './theatrePalette';
import { logger } from './logger';
import { lifetimeTokenTotal } from '../../shared/usageStats';

/** The painting behind the card, per background id. */
const ACHIEVEMENT_SHARE_BACKGROUND_SRC: Record<AchievementCardBackgroundId, string> = {
	'grand-hall': grandHallArt,
	'velvet-curtain': velvetCurtainArt,
	spotlight: spotlightArt,
	constellation: constellationArt,
	'art-deco': artDecoArt,
};

/** Where the preview remembers the painting last chosen (this machine only). */
export const ACHIEVEMENT_SHARE_BACKGROUND_STORAGE_KEY = 'achievementShare.background';

/**
 * The painting last chosen in the preview, which every other surface that
 * draws the card (the Usage Dashboard popover, the CLI without
 * `--background`) uses too.
 */
export function readRememberedAchievementCardBackground(): AchievementCardBackgroundId {
	const stored = safeStorageGet(ACHIEVEMENT_SHARE_BACKGROUND_STORAGE_KEY);
	return isAchievementCardBackgroundId(stored) ? stored : DEFAULT_ACHIEVEMENT_CARD_BACKGROUND;
}

/** The gilt frame's top rail on the card, CSS px (the sides come out 4/3 of it). */
export const ACHIEVEMENT_SHARE_FRAME_THICKNESS = 30;

/** The card's own width inside the frame, CSS px. */
const CARD_WIDTH = 600;

export const GITHUB_LOGO_URL =
	'https://github.githubassets.com/images/modules/logos_page/GitHub-Mark.png';

export function githubAvatarUrl(username: string): string {
	return `https://github.com/${username}.png?size=200`;
}

/** Shape of the global stats subset the share image consumes. */
export interface AchievementShareGlobalStats {
	totalSessions: number;
	totalMessages: number;
	totalInputTokens: number;
	totalOutputTokens: number;
	totalCacheReadTokens: number;
	totalCacheCreationTokens: number;
	totalCostUsd: number;
	totalSizeBytes: number;
	isComplete?: boolean;
	hasCostData?: boolean;
	byProvider?: Record<string, unknown>;
}

/** The figures the card prints. */
export interface AchievementShareImageData {
	autoRunStats: AutoRunStats;
	usageStats?: MaestroUsageStats | null;
	handsOnTimeMs?: number;
	leaderboardRegistration?: LeaderboardRegistration | null;
	/** The painting to draw on; the default one when absent. */
	background?: AchievementCardBackgroundId;
}

/** Resolves a remote image for the canvas, or `null` (a drawn placeholder stands in). */
export type RemoteImageLoader = (url: string) => Promise<HTMLImageElement | null>;

/** Where the card gets what it cannot compute from its own figures. */
export interface AchievementShareImageSources {
	loadRemoteImage: RemoteImageLoader;
	/**
	 * The cross-provider session count, read when the card is
	 * drawn rather than when Share was clicked: they stream in over seconds.
	 * A result with `isComplete: false` is drawn as a floor ("1,234+").
	 */
	resolveGlobalStats: () => Promise<AchievementShareGlobalStats | null | undefined>;
}

/** How long a share waits for the cross-provider stats scan to finish. The
 * scan stats every transcript on disk (~5s for 30k Claude sessions) before it
 * reports anything, so a share drawn right after a surface opened used to bake
 * "-" into Sessions. Past this, the image is drawn with
 * whatever has arrived. */
export const ACHIEVEMENT_SHARE_STATS_WAIT_MS = 20_000;

/**
 * Every token Maestro has recorded, from the stats DB, normalized the way the
 * Usage Dashboard normalizes it. Not the transcript scan (`resolveGlobalStats`):
 * that scan sees only transcripts still on disk (Claude Code deletes them after
 * 30 days by default) and its input/output fields leave out cache tokens, which
 * are most of an agent's traffic. 0 when the read fails, which draws "-".
 */
async function loadLifetimeTokens(): Promise<number> {
	try {
		return lifetimeTokenTotal(await window.maestro.stats.getTokenTotalsByAgentType());
	} catch (error) {
		logger.warn('Share card: lifetime token totals unavailable', undefined, error);
		return 0;
	}
}

const GOLD_COLOR = '#FFD700';

/**
 * Fetch a remote image as a base64 data URL via the main process (CORS-safe)
 * and resolve it as an `HTMLImageElement` for canvas drawing. Resolves to
 * `null` on any failure, on purpose: a missing avatar or GitHub logo falls
 * back to a drawn placeholder rather than failing the whole card.
 */
async function loadImageViaHost(url: string): Promise<HTMLImageElement | null> {
	try {
		const base64DataUrl = await window.maestro.fs.fetchImageAsBase64(url);
		if (!base64DataUrl) return null;
		return new Promise((resolve) => {
			const img = new Image();
			img.onload = () => resolve(img);
			img.onerror = () => resolve(null);
			img.src = base64DataUrl;
		});
	} catch (error) {
		logger.error('Failed to load image:', undefined, error);
		return null;
	}
}

/**
 * A remote image loader that shares one fetch per URL across draws (the avatar
 * takes seconds). A failed load is dropped so the next draw retries instead of
 * reusing the null.
 */
export function createRemoteImageLoader(
	fetchImage: RemoteImageLoader = loadImageViaHost
): RemoteImageLoader {
	const cache = new Map<string, Promise<HTMLImageElement | null>>();
	return (url: string) => {
		const cached = cache.get(url);
		if (cached) return cached;
		const pending = fetchImage(url).then((img) => {
			if (!img) cache.delete(url);
			return img;
		});
		cache.set(url, pending);
		return pending;
	};
}

/** Start the card's remote fetches ahead of a draw the user is about to ask for. */
export function prewarmAchievementShareImages(
	loadRemoteImage: RemoteImageLoader,
	registration?: LeaderboardRegistration | null
): void {
	void loadRemoteImage(GITHUB_LOGO_URL);
	const username = registration?.githubUsername;
	if (username) void loadRemoteImage(githubAvatarUrl(username));
}

/** The file name Save as Image offers: `maestro-achievement-level-<n>.png`. */
export function achievementShareFileName(autoRunStats: Pick<AutoRunStats, 'cumulativeTimeMs'>) {
	const level = getBadgeForTime(autoRunStats.cumulativeTimeMs)?.level ?? 0;
	return `maestro-achievement-level-${level}.png`;
}

/** Draw the card as a PNG data URL: the one value preview, copy and save share. */
export async function renderAchievementShareImage(
	data: AchievementShareImageData,
	sources: AchievementShareImageSources
): Promise<string> {
	const canvas = await renderAchievementShareCanvas(data, sources);
	return canvas.toDataURL('image/png');
}

/** The outer size of the framed card in CSS px (the frame included). */
export function achievementShareImageSize(hasSocialHandles: boolean) {
	const inset = giltFrameInsets(ACHIEVEMENT_SHARE_FRAME_THICKNESS);
	return {
		width: CARD_WIDTH + inset.left + inset.right,
		height: (hasSocialHandles ? 580 : 540) + inset.top + inset.bottom,
	};
}

/**
 * The source rectangle of a `sourceWidth` x `sourceHeight` image that fills a
 * `targetWidth` x `targetHeight` box without distortion, centred (CSS
 * `object-fit: cover`).
 */
export function coverCrop(
	sourceWidth: number,
	sourceHeight: number,
	targetWidth: number,
	targetHeight: number
) {
	const scale = Math.max(targetWidth / sourceWidth, targetHeight / sourceHeight);
	const sw = targetWidth / scale;
	const sh = targetHeight / scale;
	return { sx: (sourceWidth - sw) / 2, sy: (sourceHeight - sh) / 2, sw, sh };
}

/** Draw the framed card on a 3x canvas (see `achievementShareImageSize`). */
export async function renderAchievementShareCanvas(
	data: AchievementShareImageData,
	sources: AchievementShareImageSources
): Promise<HTMLCanvasElement> {
	const {
		autoRunStats,
		usageStats,
		handsOnTimeMs,
		leaderboardRegistration,
		background = DEFAULT_ACHIEVEMENT_CARD_BACKGROUND,
	} = data;
	const { loadRemoteImage, resolveGlobalStats } = sources;
	const currentBadge = getBadgeForTime(autoRunStats.cumulativeTimeMs);

	const canvas = document.createElement('canvas');
	const ctx = canvas.getContext('2d')!;

	const hasPersonalization = leaderboardRegistration?.displayName;
	const displayName = leaderboardRegistration?.displayName;
	const githubUsername = leaderboardRegistration?.githubUsername;
	const twitterHandle = leaderboardRegistration?.twitterHandle;
	const linkedinHandle = leaderboardRegistration?.linkedinHandle;
	const discordUsername = leaderboardRegistration?.discordUsername;

	const socialHandles: { icon: string; handle: string; color: string }[] = [];
	if (githubUsername)
		socialHandles.push({ icon: 'github', handle: githubUsername, color: '#FFFFFF' });
	if (twitterHandle)
		socialHandles.push({ icon: 'twitter', handle: twitterHandle, color: '#FFFFFF' });
	if (linkedinHandle)
		socialHandles.push({ icon: 'linkedin', handle: linkedinHandle, color: '#0A66C2' });
	if (discordUsername)
		socialHandles.push({ icon: 'discord', handle: discordUsername, color: '#5865F2' });

	const hasSocialHandles = socialHandles.length > 0;

	const scale = 3;
	const outer = achievementShareImageSize(hasSocialHandles);
	const inset = giltFrameInsets(ACHIEVEMENT_SHARE_FRAME_THICKNESS);
	// The card's own box: everything below `ctx.translate` is drawn in it.
	const width = CARD_WIDTH;
	const height = outer.height - inset.top - inset.bottom;
	canvas.width = Math.round(outer.width * scale);
	canvas.height = Math.round(outer.height * scale);
	canvas.style.width = `${outer.width}px`;
	canvas.style.height = `${outer.height}px`;
	ctx.scale(scale, scale);
	ctx.imageSmoothingEnabled = true;
	ctx.imageSmoothingQuality = 'high';

	// The painting and the frame are bundled assets: one that will not load is
	// a broken build, so it fails the draw (and reaches Sentry) rather than
	// quietly sharing a bare card.
	const [avatarImage, githubLogoImage, globalStats, totalTokens, backgroundImage, framePieces] =
		await Promise.all([
			githubUsername ? loadRemoteImage(githubAvatarUrl(githubUsername)) : Promise.resolve(null),
			loadRemoteImage(GITHUB_LOGO_URL),
			resolveGlobalStats(),
			loadLifetimeTokens(),
			loadImageElement(ACHIEVEMENT_SHARE_BACKGROUND_SRC[background]),
			loadGiltFramePieces(),
		]);

	const wandIconImage = await loadImageElement(maestroWandIcon).catch(() => null);

	// The painting fills the whole canvas, under the frame as well, so no
	// transparent pixel shows past the frame's carved outer edge.
	const crop = coverCrop(
		backgroundImage.naturalWidth,
		backgroundImage.naturalHeight,
		outer.width,
		outer.height
	);
	ctx.drawImage(
		backgroundImage,
		crop.sx,
		crop.sy,
		crop.sw,
		crop.sh,
		0,
		0,
		outer.width,
		outer.height
	);

	ctx.save();
	ctx.translate(inset.left, inset.top);

	// A scrim over the painting: darkest behind the figures, lighter toward the
	// frame so the painting still reads around them.
	const scrim = ctx.createRadialGradient(
		width / 2,
		height / 2,
		0,
		width / 2,
		height / 2,
		width * 0.8
	);
	scrim.addColorStop(0, 'rgba(16, 7, 32, 0.74)');
	scrim.addColorStop(0.6, 'rgba(16, 7, 32, 0.6)');
	scrim.addColorStop(1, 'rgba(16, 7, 32, 0.35)');
	ctx.fillStyle = scrim;
	ctx.fillRect(0, 0, width, height);

	/** A translucent panel behind a row of figures. */
	const drawPanel = (y: number, panelHeight: number, fillAlpha: number, strokeAlpha: number) => {
		ctx.beginPath();
		ctx.roundRect(30, y, width - 60, panelHeight, 12);
		ctx.fillStyle = `rgba(10, 4, 22, ${fillAlpha})`;
		ctx.fill();
		ctx.strokeStyle = `rgba(212, 160, 23, ${strokeAlpha})`;
		ctx.lineWidth = 1;
		ctx.stroke();
	};

	const iconX = width / 2;
	const iconY = 70;
	const iconRadius = 40;

	if (avatarImage) {
		ctx.save();
		ctx.beginPath();
		ctx.arc(iconX, iconY, iconRadius, 0, Math.PI * 2);
		ctx.closePath();
		ctx.clip();
		ctx.drawImage(
			avatarImage,
			iconX - iconRadius,
			iconY - iconRadius,
			iconRadius * 2,
			iconRadius * 2
		);
		ctx.restore();

		ctx.beginPath();
		ctx.arc(iconX, iconY, iconRadius + 2, 0, Math.PI * 2);
		ctx.strokeStyle = GOLD_COLOR;
		ctx.lineWidth = 3;
		ctx.stroke();

		const badgeRadius = 18;
		const badgeX = iconX + iconRadius - 6;
		const badgeY = iconY + iconRadius - 6;

		if (wandIconImage) {
			ctx.save();
			ctx.beginPath();
			ctx.arc(badgeX, badgeY, badgeRadius, 0, Math.PI * 2);
			ctx.closePath();
			ctx.clip();
			ctx.drawImage(
				wandIconImage,
				badgeX - badgeRadius,
				badgeY - badgeRadius,
				badgeRadius * 2,
				badgeRadius * 2
			);
			ctx.restore();
			ctx.beginPath();
			ctx.arc(badgeX, badgeY, badgeRadius, 0, Math.PI * 2);
			ctx.strokeStyle = '#DDD6FE';
			ctx.lineWidth = 2;
			ctx.stroke();
		}
	} else {
		ctx.beginPath();
		ctx.arc(iconX, iconY, iconRadius, 0, Math.PI * 2);
		const defaultGradient = ctx.createRadialGradient(
			iconX - 10,
			iconY - 10,
			0,
			iconX,
			iconY,
			iconRadius
		);
		defaultGradient.addColorStop(0, '#C4B5FD');
		defaultGradient.addColorStop(0.5, '#A78BFA');
		defaultGradient.addColorStop(1, '#8B5CF6');
		ctx.fillStyle = defaultGradient;
		ctx.fill();
		ctx.strokeStyle = '#DDD6FE';
		ctx.lineWidth = 3;
		ctx.stroke();

		ctx.font = '38px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
		ctx.textAlign = 'center';
		ctx.textBaseline = 'middle';
		ctx.fillText('🏆', iconX, iconY + 2);
	}

	const titleY = iconY + iconRadius + 32;
	ctx.font = '600 18px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
	ctx.fillStyle = THEATRE_COLORS.parchment;
	ctx.textAlign = 'center';
	if (hasPersonalization && displayName) {
		ctx.fillText(displayName.toUpperCase(), width / 2, titleY);
	} else {
		ctx.fillText('MAESTRO ACHIEVEMENTS', width / 2, titleY);
	}

	const levelY = titleY + 28;
	const badgeNameY = levelY + 32;
	let flavorEndY = badgeNameY + 20;

	if (currentBadge) {
		ctx.font = '600 14px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
		ctx.fillStyle = GOLD_COLOR;
		ctx.fillText(`★ Level ${currentBadge.level} of 11 ★`, width / 2, levelY);

		ctx.font = '700 26px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
		ctx.fillStyle = THEATRE_COLORS.goldBright;
		ctx.fillText(currentBadge.name, width / 2, badgeNameY);

		ctx.font = 'italic 13px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
		ctx.fillStyle = 'rgba(255, 255, 255, 0.8)';
		const flavorLines = wrapCanvasText(ctx, `"${currentBadge.flavorText}"`, width - 100);
		let yOffset = badgeNameY + 30;
		flavorLines.forEach((line) => {
			ctx.fillText(line, width / 2, yOffset);
			yOffset += 18;
		});
		flavorEndY = yOffset;
	} else {
		ctx.font = '700 22px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
		ctx.fillStyle = 'rgba(255, 255, 255, 0.7)';
		ctx.fillText('Journey Just Beginning...', width / 2, badgeNameY);

		ctx.font = '400 14px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
		ctx.fillStyle = 'rgba(255, 255, 255, 0.5)';
		ctx.fillText(
			'Complete 15 minutes of AutoRun to unlock first badge',
			width / 2,
			badgeNameY + 28
		);
		flavorEndY = badgeNameY + 46;
	}

	// The wait above gives up after GLOBAL_STATS_WAIT_MS; a scan still running
	// then is a floor, drawn with "+" so the shared card never passes it off as
	// the finished total. A payload with no `isComplete` is the legacy shape.
	const floorMark = globalStats?.isComplete === false ? '+' : '';
	const tokensValue = totalTokens > 0 ? formatTokensCompact(totalTokens) : '-';
	const sessionsValue = globalStats?.totalSessions
		? globalStats.totalSessions.toLocaleString() + floorMark
		: '-';
	// Same formatter as the two Auto Run stats beside it, so a figure past a
	// day reads "14d 11h 13m" rather than piling up as "347h 13m". The three
	// share a row and get compared against each other at a glance.
	const handsOnValue = handsOnTimeMs ? formatCumulativeTime(handsOnTimeMs) : '-';
	const autoRunTotal = formatCumulativeTime(autoRunStats.cumulativeTimeMs);
	const autoRunBest = formatCumulativeTime(autoRunStats.longestRunMs);

	const maxAgents = usageStats?.maxAgents?.toString() || '0';
	const maxAutoRuns = usageStats?.maxSimultaneousAutoRuns?.toString() || '0';
	const maxQueries = usageStats?.maxSimultaneousQueries?.toString() || '0';
	const maxQueue = usageStats?.maxQueueDepth?.toString() || '0';

	const rowHeight = 56;
	const rowGap = 10;

	const row1Y = flavorEndY + 14;
	drawPanel(row1Y, rowHeight, 0.55, 0.45);

	const row1ColWidth = (width - 60) / 2;
	const row1CenterY = row1Y + rowHeight / 2;

	const drawStatInRow = (
		x: number,
		centerY: number,
		value: string,
		label: string,
		fontSize: number = 20
	) => {
		ctx.font = `700 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
		ctx.fillStyle = '#FFFFFF';
		ctx.textAlign = 'center';
		ctx.fillText(value, x, centerY - 3);

		ctx.font = '500 10px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
		ctx.fillStyle = 'rgba(255, 255, 255, 0.6)';
		ctx.fillText(label, x, centerY + 14);
	};

	drawStatInRow(30 + row1ColWidth * 0.5, row1CenterY, sessionsValue, 'Sessions', 22);
	drawStatInRow(30 + row1ColWidth * 1.5, row1CenterY, tokensValue, 'Total Tokens', 22);

	const row2Y = row1Y + rowHeight + rowGap;
	drawPanel(row2Y, rowHeight, 0.5, 0.4);

	const row2ColWidth = (width - 60) / 3;
	const row2CenterY = row2Y + rowHeight / 2;

	drawStatInRow(30 + row2ColWidth * 0.5, row2CenterY, autoRunTotal, 'Total AutoRun', 18);
	drawStatInRow(30 + row2ColWidth * 1.5, row2CenterY, autoRunBest, 'Longest AutoRun', 18);
	drawStatInRow(30 + row2ColWidth * 2.5, row2CenterY, handsOnValue, 'Hands-on Time', 18);

	const row3Y = row2Y + rowHeight + rowGap;
	const row3Height = 66;
	drawPanel(row3Y, row3Height, 0.45, 0.35);

	ctx.font = '600 10px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
	ctx.fillStyle = 'rgba(243, 228, 194, 0.7)';
	ctx.textAlign = 'center';
	ctx.fillText('PEAK USAGE', width / 2, row3Y + 14);

	const row3ColWidth = (width - 60) / 4;
	const row3CenterY = row3Y + row3Height / 2 + 8;

	const drawPeakStat = (x: number, value: string, label: string) => {
		ctx.font = '700 18px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
		ctx.fillStyle = '#FFFFFF';
		ctx.textAlign = 'center';
		ctx.fillText(value, x, row3CenterY - 3);

		ctx.font = '500 9px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
		ctx.fillStyle = 'rgba(255, 255, 255, 0.5)';
		ctx.fillText(label, x, row3CenterY + 12);
	};

	drawPeakStat(30 + row3ColWidth * 0.5, maxAgents, 'Registered Agents');
	drawPeakStat(30 + row3ColWidth * 1.5, maxAutoRuns, 'Parallel AutoRuns');
	drawPeakStat(30 + row3ColWidth * 2.5, maxQueries, 'Parallel Queries');
	drawPeakStat(30 + row3ColWidth * 3.5, maxQueue, 'Queue Depth');

	if (hasSocialHandles) {
		const socialY = height - 70;
		const socialHeight = 20;

		ctx.font = '500 11px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';

		const handleGap = 24;
		const iconSize = 14;
		const iconGap = 6;
		let totalWidth = 0;
		socialHandles.forEach((social) => {
			const textWidth = ctx.measureText(social.handle).width;
			totalWidth += iconSize + iconGap + textWidth;
		});
		totalWidth += handleGap * (socialHandles.length - 1);

		let currentX = (width - totalWidth) / 2;

		const drawSocialIcon = (x: number, y: number, icon: string, size: number) => {
			ctx.save();
			const halfSize = size / 2;

			if (icon === 'github') {
				if (githubLogoImage) {
					ctx.save();
					ctx.beginPath();
					ctx.arc(x, y, halfSize, 0, Math.PI * 2);
					ctx.closePath();
					ctx.clip();
					ctx.drawImage(githubLogoImage, x - halfSize, y - halfSize, size, size);
					ctx.restore();
				} else {
					ctx.fillStyle = '#FFFFFF';
					ctx.beginPath();
					ctx.arc(x, y, halfSize, 0, Math.PI * 2);
					ctx.fill();
					ctx.fillStyle = '#1a1a2e';
					ctx.font = `bold ${size * 0.45}px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
					ctx.textAlign = 'center';
					ctx.textBaseline = 'middle';
					ctx.fillText('GH', x, y + 1);
				}
			} else if (icon === 'twitter') {
				ctx.strokeStyle = '#FFFFFF';
				ctx.lineWidth = 2;
				ctx.lineCap = 'round';
				ctx.beginPath();
				ctx.moveTo(x - halfSize * 0.6, y - halfSize * 0.6);
				ctx.lineTo(x + halfSize * 0.6, y + halfSize * 0.6);
				ctx.moveTo(x + halfSize * 0.6, y - halfSize * 0.6);
				ctx.lineTo(x - halfSize * 0.6, y + halfSize * 0.6);
				ctx.stroke();
			} else if (icon === 'linkedin') {
				ctx.fillStyle = '#0A66C2';
				ctx.beginPath();
				ctx.roundRect(x - halfSize, y - halfSize, size, size, 2);
				ctx.fill();
				ctx.fillStyle = '#FFFFFF';
				ctx.font = `bold ${size * 0.6}px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
				ctx.textAlign = 'center';
				ctx.textBaseline = 'middle';
				ctx.fillText('in', x, y + 1);
			} else if (icon === 'discord') {
				ctx.fillStyle = '#5865F2';
				ctx.beginPath();
				ctx.roundRect(x - halfSize, y - halfSize, size, size, 3);
				ctx.fill();
				ctx.fillStyle = '#FFFFFF';
				const s = halfSize * 0.8;
				ctx.beginPath();
				ctx.moveTo(x - s * 0.8, y - s * 0.3);
				ctx.quadraticCurveTo(x - s * 0.7, y - s * 0.7, x - s * 0.3, y - s * 0.55);
				ctx.quadraticCurveTo(x, y - s * 0.45, x + s * 0.3, y - s * 0.55);
				ctx.quadraticCurveTo(x + s * 0.7, y - s * 0.7, x + s * 0.8, y - s * 0.3);
				ctx.quadraticCurveTo(x + s * 0.9, y + s * 0.2, x + s * 0.5, y + s * 0.65);
				ctx.quadraticCurveTo(x, y + s * 0.75, x - s * 0.5, y + s * 0.65);
				ctx.quadraticCurveTo(x - s * 0.9, y + s * 0.2, x - s * 0.8, y - s * 0.3);
				ctx.closePath();
				ctx.fill();
				ctx.fillStyle = '#5865F2';
				ctx.beginPath();
				ctx.ellipse(x - s * 0.35, y - s * 0.05, s * 0.18, s * 0.22, 0, 0, Math.PI * 2);
				ctx.fill();
				ctx.beginPath();
				ctx.ellipse(x + s * 0.35, y - s * 0.05, s * 0.18, s * 0.22, 0, 0, Math.PI * 2);
				ctx.fill();
			}
			ctx.restore();
		};

		socialHandles.forEach((social, index) => {
			drawSocialIcon(currentX + iconSize / 2, socialY + socialHeight / 2, social.icon, iconSize);
			currentX += iconSize + iconGap;

			ctx.font = '500 11px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
			ctx.textAlign = 'left';
			ctx.fillStyle = 'rgba(255, 255, 255, 0.7)';
			ctx.fillText(social.handle, currentX, socialY + socialHeight / 2 + 4);

			const textWidth = ctx.measureText(social.handle).width;
			currentX += textWidth;

			if (index < socialHandles.length - 1) {
				currentX += handleGap;
			}
		});
	}

	const footerY = height - 20;
	ctx.font = '500 11px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
	ctx.fillStyle = THEATRE_COLORS.gold;
	ctx.textAlign = 'center';
	ctx.fillText('RunMaestro.ai • Agent Orchestration Command Center', width / 2, footerY);
	ctx.restore();

	paintGiltFrame(ctx, framePieces, outer.width, outer.height, ACHIEVEMENT_SHARE_FRAME_THICKNESS);
	return canvas;
}
