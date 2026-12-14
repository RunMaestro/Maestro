import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CONDUCTOR_BADGES } from '../../../renderer/constants/conductorBadges';
import {
	getConductorPortraitSrc,
	indexConductorPortraits,
} from '../../../renderer/utils/conductorPortraits';

const PORTRAIT_DIR = join(__dirname, '../../../renderer/assets/conductors');

describe('conductor portraits', () => {
	it('ships one painting per badge, named by its id, and nothing else', () => {
		const painted = readdirSync(PORTRAIT_DIR)
			.filter((name) => name.endsWith('.webp'))
			.map((name) => name.slice(0, -'.webp'.length))
			.sort();
		const badgeIds = CONDUCTOR_BADGES.map((badge) => badge.id).sort();

		// A new badge needs its painting here, and a renamed badge needs its file renamed.
		expect(painted).toEqual(badgeIds);
	});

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

	it('resolves a level with no painting to null, so its surfaces fall back', () => {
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
