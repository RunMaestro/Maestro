import { describe, it, expect } from 'vitest';
import { createPluginAiTab } from '../../../main/plugins/plugin-ai-tab';

describe('createPluginAiTab', () => {
	it('builds an idle, empty tab with History on when the setting is unset', () => {
		expect(createPluginAiTab({ id: 'tab-1', createdAt: 5, settings: {} })).toEqual({
			id: 'tab-1',
			agentSessionId: null,
			name: null,
			starred: false,
			logs: [],
			inputValue: '',
			stagedImages: [],
			createdAt: 5,
			state: 'idle',
			saveToHistory: true,
			showThinking: 'off',
		});
	});

	it('honors the stored defaults and the given name', () => {
		const tab = createPluginAiTab({
			id: 'tab-1',
			createdAt: 5,
			name: 'From plugin',
			settings: { defaultSaveToHistory: false, defaultShowThinking: 'sticky' },
		});
		expect(tab).toMatchObject({
			name: 'From plugin',
			saveToHistory: false,
			showThinking: 'sticky',
		});
	});
});
