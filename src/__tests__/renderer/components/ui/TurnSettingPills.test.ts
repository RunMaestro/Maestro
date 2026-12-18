/**
 * The order TurnSettingPills draws its pills in is a contract: a queued card
 * puts them in a FittingPillRow, which drops the LAST pill first when the card
 * is narrow. The provider is the most redundant pill there, so the queue
 * footers pass `providerLast` and it must go before the effort and the model.
 */
import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
	TurnSettingPills,
	type TurnSettingPillsProps,
} from '../../../../renderer/components/ui/TurnSettingPills';
import { queuedAutoTurnStamp } from '../../../../shared/autoTurn';
import { mockTheme } from '../../../helpers/mockTheme';

function pillOrder(props: Omit<TurnSettingPillsProps, 'theme'>): string[] {
	const html = renderToStaticMarkup(
		createElement(TurnSettingPills, { theme: mockTheme, ...props })
	);
	return [...html.matchAll(/data-testid="turn-([a-z-]+)-pill"/g)].map((match) => match[1]);
}

describe('TurnSettingPills order', () => {
	it('leads with the provider in the transcript', () => {
		expect(pillOrder({ provider: 'claude-code', model: 'opus', effort: 'xhigh' })).toEqual([
			'provider',
			'model',
			'effort',
		]);
	});

	it('draws the provider last for a queued card, so it is dropped first', () => {
		expect(
			pillOrder({ provider: 'claude-code', model: 'opus', effort: 'xhigh', providerLast: true })
		).toEqual(['model', 'effort', 'provider']);
	});

	it('keeps the run-on and Auto pills in the model slot ahead of the effort', () => {
		expect(
			pillOrder({
				provider: 'codex',
				runOn: 'qwen3:latest · Ollama',
				effort: 'high',
				providerLast: true,
			})
		).toEqual(['run-on', 'effort', 'provider']);
		expect(
			pillOrder({
				provider: 'codex',
				auto: queuedAutoTurnStamp(undefined),
				effort: 'high',
				providerLast: true,
			})
		).toEqual(['auto', 'effort', 'provider']);
	});
});
