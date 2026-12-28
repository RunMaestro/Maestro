import { describe, expect, it } from 'vitest';
import { parseWizardRemoteAction } from '../../shared/wizardRemote';

describe('parseWizardRemoteAction', () => {
	it('rebuilds each action and drops fields it does not know', () => {
		expect(
			parseWizardRemoteAction({ action: 'send', content: 'hi', images: ['a'], extra: 1 })
		).toEqual({ action: 'send', content: 'hi', images: ['a'] });
		expect(parseWizardRemoteAction({ action: 'send', content: 'hi', images: null })).toEqual({
			action: 'send',
			content: 'hi',
		});
		expect(parseWizardRemoteAction({ action: 'exit', content: 'x' })).toEqual({ action: 'exit' });
		expect(parseWizardRemoteAction({ action: 'complete', startAutoRun: 'yes' })).toEqual({
			action: 'complete',
			startAutoRun: false,
		});
		expect(parseWizardRemoteAction({ action: 'crew', enabled: true })).toEqual({
			action: 'crew',
			enabled: true,
		});
	});

	it.each([
		null,
		'exit',
		{},
		{ action: 'delete' },
		{ action: 'send' },
		{ action: 'send', content: 'hi', images: [1] },
		{ action: 'show-thinking' },
	])('refuses %j', (value) => {
		expect(parseWizardRemoteAction(value)).toBeNull();
	});
});
