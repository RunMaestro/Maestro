import { describe, expect, it } from 'vitest';
import {
	getConductorPortraitSrc,
	indexConductorPortraits,
} from '../../../renderer/utils/conductorPortraits';

describe('conductor portraits', () => {
	it('keys each bundled file by the badge id in its name', () => {
		const portraits = indexConductorPortraits({
			'../assets/conductors/apprentice-conductor.webp': '/assets/apprentice-abc.webp',
			'../assets/conductors/immortal-maestro.webp': '/assets/immortal-def.webp',
		});

		expect(getConductorPortraitSrc('apprentice-conductor', portraits)).toBe(
			'/assets/apprentice-abc.webp'
		);
		expect(getConductorPortraitSrc('immortal-maestro', portraits)).toBe(
			'/assets/immortal-def.webp'
		);
	});

	it('resolves a level with no painting yet to null, so its surfaces fall back', () => {
		const portraits = indexConductorPortraits({
			'../assets/conductors/apprentice-conductor.webp': '/assets/apprentice-abc.webp',
		});

		expect(getConductorPortraitSrc('chief-conductor', portraits)).toBeNull();
		expect(getConductorPortraitSrc(null, portraits)).toBeNull();
		expect(getConductorPortraitSrc(undefined, portraits)).toBeNull();
	});

	it('ignores files that are not a badge portrait', () => {
		const portraits = indexConductorPortraits({
			'../assets/conductors/README.md': '/assets/readme',
			'../assets/conductors/chief-conductor.webp': '',
		});

		expect(portraits.size).toBe(0);
	});
});
