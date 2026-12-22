/**
 * The printed programme's colours stay readable.
 *
 * Pinned: every text colour on the cream sheet clears WCAG AA (4.5:1) on both
 * paper tones it is printed over, and the banner's text clears it on each
 * outcome's fill. The small print was a 72% ink that read at under 2:1.
 */

import { describe, expect, it } from 'vitest';
import { isReadableOn } from '../../../../shared/colorContrast';
import {
	PROGRAMME_BANNER_FILLS,
	PROGRAMME_COLORS as C,
	programmeFooter,
} from '../../../../renderer/components/AutoRunProgramme/programmeStyle';

describe('programme colours', () => {
	it('every text colour reads on both paper tones', () => {
		for (const ink of [C.ink, C.inkSoft, C.rust]) {
			expect(isReadableOn(ink, [C.paper, C.paperDeep])).toBe(true);
		}
	});

	it('the banner text reads on every outcome', () => {
		for (const fill of Object.values(PROGRAMME_BANNER_FILLS)) {
			expect(isReadableOn(C.bannerInk, [fill])).toBe(true);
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
