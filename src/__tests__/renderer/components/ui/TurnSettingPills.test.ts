/**
 * The order TurnSettingPills draws its pills in is a contract: a queued card
 * puts them in a FittingPillRow, which drops the LAST pill first when the card
 * is narrow. The provider is the most redundant pill there, so the queue
 * footers pass `providerLast` and it must go before the effort and the model.
 */
import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { composerToggleStyle } from '../../../../renderer/components/ChatComposer/composerToggle';
import {
	turnPillStyles,
	TurnSettingPills,
	type TurnSettingPillsProps,
} from '../../../../renderer/components/ui/TurnSettingPills';
import { queuedAutoTurnStamp } from '../../../../shared/autoTurn';
import { AA_CONTRAST, contrastRatio, hexToRgb } from '../../../../shared/colorContrast';
import { THEMES } from '../../../../shared/themes';
import { mockTheme } from '../../../helpers/mockTheme';

function pillOrder(props: Omit<TurnSettingPillsProps, 'theme'>): string[] {
	const html = renderToStaticMarkup(
		createElement(TurnSettingPills, { theme: mockTheme, ...props })
	);
	return [...html.matchAll(/data-testid="turn-([a-z-]+)-pill"/g)].map((match) => match[1]);
}

it('keeps turn labels readable on their own fill across transcript and queue backgrounds', () => {
	for (const { id, colors } of Object.values(THEMES)) {
		for (const [role, { color, backgroundColor }] of Object.entries(turnPillStyles(colors))) {
			// Unparseable or translucent colors would silently score 21 in contrastRatio.
			expect(hexToRgb(color), `${id} ${role} text`).not.toBeNull();
			expect(hexToRgb(backgroundColor), `${id} ${role} fill`).not.toBeNull();
			expect(contrastRatio(color, backgroundColor), `${id} ${role}`).toBeGreaterThanOrEqual(
				AA_CONTRAST
			);
		}
	}
});

it('keeps composer controls readable in every mode on both composer surfaces', () => {
	for (const { id, colors } of Object.values(THEMES)) {
		for (const mode of ['standard', 'full', 'readonly', 'off', 'on', 'sticky'] as const) {
			const style = composerToggleStyle(colors, mode);
			for (const surface of [colors.bgMain, colors.bgSidebar]) {
				const fill = style.backgroundColor ?? surface;
				expect(hexToRgb(fill), `${id} ${mode} fill`).not.toBeNull();
				expect(hexToRgb(style.color), `${id} ${mode} text`).not.toBeNull();
				expect(contrastRatio(style.color, fill), `${id} ${mode}`).toBeGreaterThanOrEqual(
					AA_CONTRAST
				);
			}
		}
	}
});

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
