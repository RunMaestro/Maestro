import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
	setChatRawTextModeFromUser,
	toggleChatRawTextMode,
} from '../../../renderer/services/chatRawTextMode';
import { notifyCenterFlash } from '../../../renderer/stores/centerFlashStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';

vi.mock('../../../renderer/stores/centerFlashStore', () => ({
	notifyCenterFlash: vi.fn(),
}));

describe('chat Raw Text mode (#2278)', () => {
	beforeEach(() => {
		vi.mocked(notifyCenterFlash).mockClear();
		useSettingsStore.setState({ chatRawTextMode: false });
	});

	it('turning raw text on persists it and flashes how to undo it', () => {
		const shortcuts = useSettingsStore.getState().shortcuts;
		useSettingsStore.setState({
			shortcuts: {
				...shortcuts,
				toggleChatRawText: { ...shortcuts.toggleChatRawText, keys: ['Meta', 'e'] },
			},
		});
		expect(toggleChatRawTextMode()).toBe(true);
		expect(useSettingsStore.getState().chatRawTextMode).toBe(true);
		expect(window.maestro.settings.set).toHaveBeenCalledWith('chatRawTextMode', true);
		expect(notifyCenterFlash).toHaveBeenCalledTimes(1);
		const flash = vi.mocked(notifyCenterFlash).mock.calls[0][0];
		expect(flash.message).toBe('Chat Raw Text: ON');
		expect(flash.detail).toMatch(/^\S*E restores formatting in all chats$/);
	});

	it('names no key while the chat toggle is unbound (its default)', () => {
		const shortcuts = useSettingsStore.getState().shortcuts;
		useSettingsStore.setState({
			shortcuts: {
				...shortcuts,
				toggleChatRawText: { ...shortcuts.toggleChatRawText, keys: [] },
			},
		});
		toggleChatRawTextMode();
		expect(vi.mocked(notifyCenterFlash).mock.calls[0][0].detail).toBe(
			'Toggle again to restore formatting in all chats'
		);
	});

	it('turning raw text off flashes that formatting is back', () => {
		useSettingsStore.setState({ chatRawTextMode: true });
		expect(toggleChatRawTextMode()).toBe(false);
		expect(useSettingsStore.getState().chatRawTextMode).toBe(false);
		expect(notifyCenterFlash).toHaveBeenCalledWith(
			expect.objectContaining({ message: 'Chat Raw Text: OFF' })
		);
	});

	it('setting the value it already has changes nothing and stays quiet', () => {
		setChatRawTextModeFromUser(false);
		expect(useSettingsStore.getState().chatRawTextMode).toBe(false);
		expect(notifyCenterFlash).not.toHaveBeenCalled();
	});
});
