import { describe, it, expect } from 'vitest';
import {
	normalizeAchievementCardCommandResult,
	parseAchievementCardCommandRequest,
} from '../../shared/achievementCardCommands';

const PNG = 'data:image/png;base64,AAAA';

describe('parseAchievementCardCommandRequest', () => {
	it('accepts render and copy', () => {
		expect(parseAchievementCardCommandRequest({ action: 'render' })).toEqual({
			ok: true,
			request: { action: 'render' },
		});
		expect(parseAchievementCardCommandRequest({ action: 'copy' })).toEqual({
			ok: true,
			request: { action: 'copy' },
		});
	});

	it('rejects a missing or unknown action', () => {
		expect(parseAchievementCardCommandRequest({}).ok).toBe(false);
		expect(parseAchievementCardCommandRequest({ action: 'save' }).ok).toBe(false);
	});
});

describe('normalizeAchievementCardCommandResult', () => {
	it('passes a PNG through with its file name and copy flag', () => {
		expect(
			normalizeAchievementCardCommandResult({
				success: true,
				dataUrl: PNG,
				fileName: 'maestro-achievement-level-8.png',
				copied: true,
			})
		).toEqual({
			success: true,
			dataUrl: PNG,
			fileName: 'maestro-achievement-level-8.png',
			copied: true,
		});
	});

	it('turns a success without a PNG into a failure', () => {
		expect(
			normalizeAchievementCardCommandResult({ success: true, dataUrl: 'data:image/jpeg;base64,AA' })
		).toEqual({ success: false, error: 'Maestro returned no image' });
	});

	it('keeps the renderer error, and fails anything that is not an object', () => {
		expect(normalizeAchievementCardCommandResult({ success: false, error: 'boom' })).toEqual({
			success: false,
			error: 'boom',
		});
		expect(normalizeAchievementCardCommandResult(null).success).toBe(false);
	});
});
