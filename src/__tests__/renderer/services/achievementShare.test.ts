/**
 * Tests for renderer/services/achievementShare.ts: Copy to Clipboard, Save as
 * Image, and the CLI's `achievement-card` request.
 *
 * Pinned: copy and save act on the data URL they are handed (the one the
 * preview shows), a rejected clipboard or a failed save is reported rather
 * than passed off as success, and the CLI draw uses this renderer's own
 * figures with the cross-provider stats it waited for, on the painting it was
 * asked for or else the one last chosen in the preview, and names it.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const DATA_URL = 'data:image/png;base64,Q0FSRA==';
const MONTH = 30 * 24 * 60 * 60 * 1000;

const safeClipboardWriteImage = vi.fn(async (_dataUrl: string) => true);
vi.mock('../../../renderer/utils/clipboard', () => ({
	safeClipboardWriteImage: (dataUrl: string) => safeClipboardWriteImage(dataUrl),
}));

const saveImageDataUrlToDisk = vi.fn(
	async (_dataUrl: string, _name?: string): Promise<Record<string, unknown>> => ({
		saved: true,
		path: '/tmp/card.png',
	})
);
vi.mock('../../../renderer/utils/imageExport', () => ({
	saveImageDataUrlToDisk: (dataUrl: string, name?: string) => saveImageDataUrlToDisk(dataUrl, name),
}));

const flashCopiedToClipboard = vi.fn();
vi.mock('../../../renderer/utils/flashCopiedToClipboard', () => ({
	flashCopiedToClipboard: (...args: unknown[]) => flashCopiedToClipboard(...args),
}));

const notifyToast = vi.fn();
vi.mock('../../../renderer/stores/notificationStore', () => ({
	notifyToast: (...args: unknown[]) => notifyToast(...args),
}));

const renderAchievementShareImage = vi.fn();
const remembered = vi.hoisted(() => ({ background: 'constellation' }));
vi.mock('../../../renderer/utils/achievementShareImage', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../renderer/utils/achievementShareImage')>()),
	renderAchievementShareImage: (...args: unknown[]) => renderAchievementShareImage(...args),
	readRememberedAchievementCardBackground: () => remembered.background,
}));

import {
	copyAchievementShareImage,
	runRemoteAchievementCardCommand,
	saveAchievementShareImage,
} from '../../../renderer/services/achievementShare';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';

beforeEach(() => {
	vi.clearAllMocks();
	safeClipboardWriteImage.mockResolvedValue(true);
	saveImageDataUrlToDisk.mockResolvedValue({ saved: true, path: '/tmp/card.png' });
	renderAchievementShareImage.mockResolvedValue(DATA_URL);
});

describe('copyAchievementShareImage', () => {
	it('copies the data URL it is handed and flashes the confirmation', async () => {
		expect(await copyAchievementShareImage(DATA_URL)).toBe(true);
		expect(safeClipboardWriteImage).toHaveBeenCalledWith(DATA_URL);
		expect(flashCopiedToClipboard).toHaveBeenCalled();
		expect(notifyToast).not.toHaveBeenCalled();
	});

	it('reports a rejected clipboard instead of claiming a copy', async () => {
		safeClipboardWriteImage.mockResolvedValue(false);
		expect(await copyAchievementShareImage(DATA_URL)).toBe(false);
		expect(flashCopiedToClipboard).not.toHaveBeenCalled();
		expect(notifyToast).toHaveBeenCalledWith(expect.objectContaining({ color: 'red' }));
	});
});

describe('saveAchievementShareImage', () => {
	it('saves the data URL under the offered name and toasts the path', async () => {
		expect(await saveAchievementShareImage(DATA_URL, 'card.png')).toBe('saved');
		expect(saveImageDataUrlToDisk).toHaveBeenCalledWith(DATA_URL, 'card.png');
		expect(notifyToast).toHaveBeenCalledWith(
			expect.objectContaining({ color: 'green', message: '/tmp/card.png' })
		);
	});

	it('tells a cancelled dialog from a failed write', async () => {
		saveImageDataUrlToDisk.mockResolvedValueOnce({ saved: false });
		expect(await saveAchievementShareImage(DATA_URL, 'card.png')).toBe('cancelled');
		expect(notifyToast).not.toHaveBeenCalled();

		saveImageDataUrlToDisk.mockResolvedValueOnce({ saved: false, error: 'disk full' });
		expect(await saveAchievementShareImage(DATA_URL, 'card.png')).toBe('failed');
		expect(notifyToast).toHaveBeenCalledWith(
			expect.objectContaining({ color: 'red', message: 'disk full' })
		);
	});
});

describe('runRemoteAchievementCardCommand', () => {
	const autoRunStats = {
		...useSettingsStore.getState().autoRunStats,
		cumulativeTimeMs: 6 * MONTH + 1,
	};

	beforeEach(() => {
		useSettingsStore.setState({
			autoRunStats,
			totalActiveTimeMs: 4_200_000,
			leaderboardRegistration: null,
		});
	});

	it('draws from the settings figures and waits for the complete global stats', async () => {
		let push: ((stats: unknown) => void) | undefined;
		const agentSessions = window.maestro.agentSessions as unknown as Record<string, unknown>;
		agentSessions.getGlobalStats = vi.fn(async () => ({ totalSessions: 10, isComplete: false }));
		agentSessions.onGlobalStatsUpdate = vi.fn((cb: (stats: unknown) => void) => {
			push = cb;
			return () => {};
		});
		let resolvedStats: unknown;
		renderAchievementShareImage.mockImplementation(async (_data, sources) => {
			const pending = sources.resolveGlobalStats();
			await Promise.resolve();
			push?.({ totalSessions: 42, isComplete: true });
			resolvedStats = await pending;
			return DATA_URL;
		});

		const result = await runRemoteAchievementCardCommand({ action: 'render' });

		expect(result).toEqual({
			success: true,
			dataUrl: DATA_URL,
			fileName: 'maestro-achievement-level-8.png',
			background: 'constellation',
		});
		expect(renderAchievementShareImage.mock.calls[0][0]).toMatchObject({
			autoRunStats,
			handsOnTimeMs: 4_200_000,
			background: 'constellation',
		});
		expect(resolvedStats).toEqual({ totalSessions: 42, isComplete: true });
		expect(safeClipboardWriteImage).not.toHaveBeenCalled();
	});

	it('draws on the painting the request names over the remembered one', async () => {
		const result = await runRemoteAchievementCardCommand({
			action: 'render',
			background: 'art-deco',
		});
		expect(result).toMatchObject({ success: true, background: 'art-deco' });
		expect(renderAchievementShareImage.mock.calls[0][0]).toMatchObject({ background: 'art-deco' });
	});

	it('copies the same drawing for the copy action, and fails when the clipboard refuses', async () => {
		expect(await runRemoteAchievementCardCommand({ action: 'copy' })).toMatchObject({
			success: true,
			dataUrl: DATA_URL,
			copied: true,
		});
		expect(safeClipboardWriteImage).toHaveBeenCalledWith(DATA_URL);

		safeClipboardWriteImage.mockResolvedValue(false);
		expect(await runRemoteAchievementCardCommand({ action: 'copy' })).toEqual({
			success: false,
			error: 'The clipboard rejected the share image',
		});
	});
});
