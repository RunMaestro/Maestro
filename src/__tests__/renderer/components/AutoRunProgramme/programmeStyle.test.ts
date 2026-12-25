/**
 * The printed programme's colours stay readable.
 *
 * Pinned: on both card stocks every text colour clears WCAG AAA (7:1) on both
 * paper tones it is printed over, a light theme gets cream and a dark one
 * midnight, and the banner's text clears AA on each outcome's fill. The small print passed AA at about 6:1 and was still reported
 * as very hard to read, so AA is not the bar for the sheet.
 */

import { describe, expect, it } from 'vitest';
import { isReadableOn } from '../../../../shared/colorContrast';
import { THEMES } from '../../../../renderer/constants/themes';
import {
	PROGRAMME_BANNER_FILLS,
	PROGRAMME_BANNER_INK,
	PROGRAMME_STOCKS,
	programmeFooter,
	programmeStock,
} from '../../../../renderer/components/AutoRunProgramme/programmeStyle';

describe('programme colours', () => {
	it.each(Object.entries(PROGRAMME_STOCKS))(
		'every text colour reads on both paper tones of the %s stock',
		(_name, stock) => {
			for (const ink of [stock.ink, stock.inkSoft, stock.rust]) {
				expect(isReadableOn(ink, [stock.paper, stock.paperDeep], 7)).toBe(true);
			}
		}
	);

	it('prints on cream under a light theme and on midnight under a dark one', () => {
		expect(programmeStock(THEMES['github-light'])).toBe(PROGRAMME_STOCKS.cream);
		expect(programmeStock(THEMES.dracula)).toBe(PROGRAMME_STOCKS.midnight);
	});

	it("follows a custom theme's background, not its fixed mode", () => {
		const custom = { colors: { ...THEMES.custom.colors, bgMain: '#ffffff' } };
		expect(programmeStock(custom)).toBe(PROGRAMME_STOCKS.cream);
	});

	it('the banner text reads on every outcome', () => {
		for (const fill of Object.values(PROGRAMME_BANNER_FILLS)) {
			expect(isReadableOn(PROGRAMME_BANNER_INK, [fill])).toBe(true);
		}
	});
});

describe('programmeFooter', () => {
	it('names the agent as the Conductor with its provider under it', () => {
		expect(
			programmeFooter({
				conductor: 'Ped-Proxmox',
				provider: 'Claude Code',
				runningTime: '1h 2m',
				boxOffice: '$3.10',
			})
		).toEqual([
			{ label: 'Conductor', value: 'Ped-Proxmox', detail: 'Claude Code' },
			{ label: 'Running time', value: '1h 2m' },
			{ label: 'Box office', value: '$3.10' },
		]);
	});

	it('prints the provider once when no agent name is known', () => {
		expect(
			programmeFooter({ conductor: 'Codex', provider: 'Codex', runningTime: '5m' })[0]
		).toEqual({ label: 'Conductor', value: 'Codex' });
	});
});
