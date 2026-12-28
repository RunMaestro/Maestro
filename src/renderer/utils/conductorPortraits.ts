/**
 * The painted portrait for each conductor badge level.
 *
 * One file per badge, named by badge id: `assets/conductors/<badge.id>.webp`
 * (512x512, head and shoulders, face centered for a circular crop). Every
 * badge has one, and `conductorPortraits.test.ts` fails when a badge is added
 * without its file. The glob picks up whatever files exist at build time, so
 * no code names them; an id with no file resolves to `null` and its surfaces
 * show `MaestroSilhouette` instead.
 *
 * One more file sits beside them: `empty-orchestra.webp`, the level-0 ("no
 * badge yet") painting of the apprentice from behind, facing empty chairs.
 * It is not a badge, so it is looked up by `getNoBadgePortraitSrc()`.
 */
const BUNDLED_PORTRAITS = import.meta.glob<string>('../assets/conductors/*.webp', {
	eager: true,
	query: '?url',
	import: 'default',
});

/** Badge id to portrait URL, from glob keys like `../assets/conductors/<id>.webp`. */
export function indexConductorPortraits(globbed: Record<string, string>): Map<string, string> {
	const byId = new Map<string, string>();
	for (const [path, url] of Object.entries(globbed)) {
		const match = /\/([^/]+)\.webp$/.exec(path);
		if (match && url) byId.set(match[1], url);
	}
	return byId;
}

const PORTRAITS_BY_BADGE_ID = indexConductorPortraits(BUNDLED_PORTRAITS);

/** URL of the portrait for `badgeId`, or `null` when it has no painting. */
export function getConductorPortraitSrc(
	badgeId: string | null | undefined,
	portraits: ReadonlyMap<string, string> = PORTRAITS_BY_BADGE_ID
): string | null {
	if (!badgeId) return null;
	return portraits.get(badgeId) ?? null;
}

/** File name (without `.webp`) of the level-0 painting. No badge may use this id. */
export const NO_BADGE_PORTRAIT_ID = 'empty-orchestra';

/** URL of the level-0 ("no badge yet") painting, or `null` when it is missing. */
export function getNoBadgePortraitSrc(
	portraits: ReadonlyMap<string, string> = PORTRAITS_BY_BADGE_ID
): string | null {
	return portraits.get(NO_BADGE_PORTRAIT_ID) ?? null;
}
