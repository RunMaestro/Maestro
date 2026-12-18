import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CONDUCTOR_BADGES } from '../../../renderer/constants/conductorBadges';
import {
	getConductorPortraitSrc,
	getNoBadgePortraitSrc,
	indexConductorPortraits,
	NO_BADGE_PORTRAIT_ID,
} from '../../../renderer/utils/conductorPortraits';

const PORTRAIT_DIR = join(__dirname, '../../../renderer/assets/conductors');

describe('conductor portraits', () => {
	it('ships one painting per badge, named by its id, plus the level-0 painting, and nothing else', () => {
		const painted = readdirSync(PORTRAIT_DIR)
			.filter((name) => name.endsWith('.webp'))
			.map((name) => name.slice(0, -'.webp'.length))
			.sort();
		const badgeIds = CONDUCTOR_BADGES.map((badge) => badge.id);

		// A new badge needs its painting here, and a renamed badge needs its file renamed.
		expect(painted).toEqual([...badgeIds, NO_BADGE_PORTRAIT_ID].sort());
		// The level-0 painting must never shadow a real badge's portrait.
		expect(badgeIds).not.toContain(NO_BADGE_PORTRAIT_ID);
	});

	it('resolves the level-0 painting by its own id, never through a badge lookup', () => {
		const portraits = indexConductorPortraits({
			'../assets/conductors/apprentice-conductor.webp': '/assets/apprentice-abc.webp',
			'../assets/conductors/empty-orchestra.webp': '/assets/empty-orchestra-123.webp',
		});

		expect(getNoBadgePortraitSrc(portraits)).toBe('/assets/empty-orchestra-123.webp');
		expect(getConductorPortraitSrc(null, portraits)).toBeNull();
		expect(getNoBadgePortraitSrc(new Map())).toBeNull();
		// The real bundle ships it.
		expect(getNoBadgePortraitSrc()).not.toBeNull();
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
