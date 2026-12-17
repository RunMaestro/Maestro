/**
 * Tests for clientViewSettings: per-screen layout values live with the client
 * that chose them. The desktop uses the shared settings store; a web-desktop
 * browser uses its own localStorage and never touches the shared copy.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
	isOtherClientViewSetting,
	persistClientViewSetting,
	readClientViewSetting,
	webClientViewSettingStorageKey,
} from '../../../renderer/utils/clientViewSettings';
import { isWebDesktop } from '../../../renderer/utils/runtimeContext';
import { installLocalStorageMock } from '../../helpers/mockLocalStorage';

vi.mock('../../../renderer/utils/runtimeContext', () => ({
	isWebDesktop: vi.fn(() => false),
	isElectronDesktop: vi.fn(() => true),
}));

const asWebDesktop = (value: boolean) => vi.mocked(isWebDesktop).mockReturnValue(value);
const SIZES = { 'agent-switcher': { width: 700, height: 500 } };

describe('clientViewSettings', () => {
	let set: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		installLocalStorageMock();
		asWebDesktop(false);
		set = vi.fn().mockResolvedValue(true);
		(window as unknown as { maestro: unknown }).maestro = { settings: { set } };
	});

	describe('on the desktop', () => {
		it('writes the shared setting and nothing to localStorage', () => {
			persistClientViewSetting('modalSizes', SIZES);
			expect(set).toHaveBeenCalledWith('modalSizes', SIZES);
			expect(localStorage.getItem(webClientViewSettingStorageKey('modalSizes'))).toBeNull();
		});

		it('reads the shared value as is, ignoring localStorage', () => {
			localStorage.setItem(webClientViewSettingStorageKey('modalSizes'), JSON.stringify({}));
			expect(readClientViewSetting('modalSizes', SIZES)).toBe(SIZES);
			expect(readClientViewSetting('modalSizes', undefined)).toBeUndefined();
		});

		it('takes a pushed layout value, since every desktop window shares them', () => {
			expect(isOtherClientViewSetting('leftSidebarWidth')).toBe(false);
		});
	});

	describe('in web-desktop', () => {
		beforeEach(() => asWebDesktop(true));

		it('writes localStorage as JSON and never the shared setting', () => {
			persistClientViewSetting('modalSizes', SIZES);
			expect(set).not.toHaveBeenCalled();
			expect(localStorage.getItem(webClientViewSettingStorageKey('modalSizes'))).toBe(
				JSON.stringify(SIZES)
			);
		});

		it('round-trips its own value and ignores the shared one', () => {
			persistClientViewSetting('textareaHeights', { nudge: 120 });
			expect(readClientViewSetting('textareaHeights', { nudge: 999 })).toEqual({ nudge: 120 });
		});

		it('returns undefined when this browser never saved a value', () => {
			expect(readClientViewSetting('modalSizes', SIZES)).toBeUndefined();
		});

		it('keeps a cleared value as null rather than falling back to the desktop', () => {
			persistClientViewSetting('concertoStagePosition', null);
			expect(readClientViewSetting('concertoStagePosition', { x: 1, y: 2 })).toBeNull();
		});

		it('refuses a pushed layout value but not any other setting', () => {
			expect(isOtherClientViewSetting('leftSidebarWidth')).toBe(true);
			expect(isOtherClientViewSetting('fontSize')).toBe(false);
		});

		it('treats an unparseable entry as never saved', () => {
			localStorage.setItem(webClientViewSettingStorageKey('modalSizes'), '{not json');
			expect(readClientViewSetting('modalSizes', SIZES)).toBeUndefined();
		});

		it('shares the storage key format the side panel widths already use', () => {
			expect(webClientViewSettingStorageKey('rightPanelWidth')).toBe(
				'maestro:web-desktop:rightPanelWidth'
			);
		});
	});
});
