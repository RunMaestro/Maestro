import { describe, expect, it, vi } from 'vitest';
import { buildQuickChatCommands } from '../../../../../renderer/components/QuickActionsModal/commands/quickChatCommands';

const build = (over: { quickChatAvailable?: boolean; inBrowser?: boolean } = {}) =>
	buildQuickChatCommands({
		quickChatAvailable: true,
		inBrowser: false,
		hotkey: ['Alt', 'Space'],
		openQuickChat: vi.fn(),
		setQuickActionOpen: vi.fn(),
		...over,
	});

describe('Open Quick Chat', () => {
	it('is offered in a browser too, without the hotkey a browser cannot have', () => {
		expect(build()[0]).toMatchObject({
			id: 'open-quick-chat',
			shortcut: { keys: ['Alt', 'Space'] },
		});
		const [inBrowser] = build({ inBrowser: true });
		expect(inBrowser.id).toBe('open-quick-chat');
		expect(inBrowser.shortcut).toBeUndefined();
	});

	it('is absent while the feature is off', () => {
		expect(build({ quickChatAvailable: false, inBrowser: true })).toEqual([]);
	});
});
