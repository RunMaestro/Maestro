/**
 * The Quick Chat tab picker's row ids are a contract with the engine: each row
 * stands for one tab choice. A wrong decode sends the next message to the wrong tab.
 */

import { describe, expect, it } from 'vitest';
import { tabChoiceFromPickerId } from '../../../renderer/quickChat/QuickChatTabPicker';

describe('tabChoiceFromPickerId', () => {
	it('decodes the fixed rows', () => {
		expect(tabChoiceFromPickerId('new')).toEqual({ kind: 'new' });
		expect(tabChoiceFromPickerId('auto')).toEqual({ kind: 'auto' });
		expect(tabChoiceFromPickerId('daily')).toEqual({ kind: 'daily' });
	});

	it("decodes yesterday's row as a daily choice for that day", () => {
		expect(tabChoiceFromPickerId('daily:2026-12-14')).toEqual({ kind: 'daily', day: '2026-12-14' });
	});

	it('decodes a tab row, even one whose id looks like a daily row', () => {
		expect(tabChoiceFromPickerId('tab:abc')).toEqual({ kind: 'tab', tabId: 'abc' });
		expect(tabChoiceFromPickerId('tab:daily:2026-12-14')).toEqual({
			kind: 'tab',
			tabId: 'daily:2026-12-14',
		});
	});
});
