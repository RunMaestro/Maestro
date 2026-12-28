/**
 * The achievement share card's actions: Copy to Clipboard, Save as Image, and
 * the CLI's `maestro-cli achievement-card`.
 *
 * Every caller hands these the data URL `renderAchievementShareImage()` drew,
 * so the framed preview in About, the popover on the Usage Dashboard, and the
 * CLI all copy and save one rendering. Failures are reported here (toast +
 * Sentry) so no surface grows its own copy of the handling.
 */

import type {
	AchievementCardCommandRequest,
	AchievementCardCommandResult,
} from '../../shared/achievementCardCommands';
import { useSettingsStore } from '../stores/settingsStore';
import { notifyToast } from '../stores/notificationStore';
import { safeClipboardWriteImage } from '../utils/clipboard';
import { flashCopiedToClipboard } from '../utils/flashCopiedToClipboard';
import { saveImageDataUrlToDisk } from '../utils/imageExport';
import { logger } from '../utils/logger';
import { captureException } from '../utils/sentry';
import {
	ACHIEVEMENT_SHARE_STATS_WAIT_MS,
	achievementShareFileName,
	createRemoteImageLoader,
	readRememberedAchievementCardBackground,
	renderAchievementShareImage,
	type AchievementShareGlobalStats,
} from '../utils/achievementShareImage';
import type { AchievementCardBackgroundId } from '../../shared/achievementCardBackgrounds';

/** Report a card that could not be drawn. */
export function reportShareImageFailure(error: unknown, action: string): void {
	logger.error('Failed to generate share image:', undefined, error);
	captureException(error, { extra: { action: `share-achievement-${action}` } });
	notifyToast({
		color: 'red',
		title: 'Could Not Create Share Image',
		message: error instanceof Error ? error.message : String(error),
	});
}

/**
 * Put the drawn card on the clipboard. Electron's native clipboard, not
 * navigator.clipboard.write: drawing waits on network fetches, and by the time
 * it is ready Chromium's user-activation window has closed, so the browser API
 * rejected and the copy silently did nothing.
 */
export async function copyAchievementShareImage(dataUrl: string): Promise<boolean> {
	const ok = await safeClipboardWriteImage(dataUrl);
	if (!ok) {
		notifyToast({
			color: 'red',
			title: 'Could Not Copy Image',
			message: 'The clipboard rejected the share image. Try Save as Image instead.',
		});
		return false;
	}
	flashCopiedToClipboard('Achievement share image');
	return true;
}

/** Save the drawn card through the native save dialog. */
export async function saveAchievementShareImage(
	dataUrl: string,
	fileName: string
): Promise<'saved' | 'cancelled' | 'failed'> {
	const result = await saveImageDataUrlToDisk(dataUrl, fileName);
	if (result.error) {
		notifyToast({ color: 'red', title: 'Could Not Save Image', message: result.error });
		return 'failed';
	}
	if (!result.saved) return 'cancelled';
	if (result.path) notifyToast({ color: 'green', title: 'Image Saved', message: result.path });
	return 'saved';
}

/**
 * The cross-provider totals the card prints, once the scan finishes or the
 * share wait runs out (a partial result is drawn as a floor). The About panel
 * streams these into a hook; the CLI path has no panel open, so it reads them
 * here the same way.
 */
async function readGlobalStatsForCard(): Promise<AchievementShareGlobalStats | null> {
	const api = window.maestro?.agentSessions;
	if (!api?.getGlobalStats) return null;
	let latest: AchievementShareGlobalStats | null = null;
	let unsubscribe: (() => void) | undefined;
	try {
		await new Promise<void>((resolve) => {
			const timer = setTimeout(resolve, ACHIEVEMENT_SHARE_STATS_WAIT_MS);
			const take = (stats: AchievementShareGlobalStats | null | undefined) => {
				if (!stats) return;
				latest = stats;
				if (stats.isComplete !== false) {
					clearTimeout(timer);
					resolve();
				}
			};
			unsubscribe = api.onGlobalStatsUpdate?.(take);
			api.getGlobalStats().then(take, (error: unknown) => {
				logger.error('Failed to load global agent stats for the share card:', undefined, error);
				clearTimeout(timer);
				resolve();
			});
		});
	} finally {
		unsubscribe?.();
	}
	return latest;
}

/** Draw the card from the figures this renderer holds (no surface open). */
async function renderCardFromSettings(
	background: AchievementCardBackgroundId
): Promise<{ dataUrl: string; fileName: string }> {
	const { autoRunStats, usageStats, totalActiveTimeMs, leaderboardRegistration } =
		useSettingsStore.getState();
	const dataUrl = await renderAchievementShareImage(
		{
			autoRunStats,
			usageStats,
			handsOnTimeMs: totalActiveTimeMs,
			leaderboardRegistration,
			background,
		},
		{ loadRemoteImage: createRemoteImageLoader(), resolveGlobalStats: readGlobalStatsForCard }
	);
	return { dataUrl, fileName: achievementShareFileName(autoRunStats) };
}

/**
 * `maestro-cli achievement-card`: draw the card on the painting asked for (or
 * the one last chosen in the preview), and copy it when asked. The choice is
 * not remembered: `--background` names one draw, the preview's dots set the
 * default.
 */
export async function runRemoteAchievementCardCommand(
	request: AchievementCardCommandRequest
): Promise<AchievementCardCommandResult> {
	const background = request.background ?? readRememberedAchievementCardBackground();
	const { dataUrl, fileName } = await renderCardFromSettings(background);
	if (request.action === 'copy') {
		const copied = await safeClipboardWriteImage(dataUrl);
		if (!copied) return { success: false, error: 'The clipboard rejected the share image' };
		return { success: true, dataUrl, fileName, copied: true, background };
	}
	return { success: true, dataUrl, fileName, background };
}
