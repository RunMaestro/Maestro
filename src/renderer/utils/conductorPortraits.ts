/**
 * The painted portrait for each conductor badge level.
 *
 * One file per badge, named by badge id: `assets/conductors/<badge.id>.webp`
 * (512x512, head and shoulders, face centered for a circular crop). The glob
 * picks up whatever files exist at build time, so a level with no painting
 * yet resolves to `null` and its surfaces show `MaestroSilhouette` instead.
 * Dropping a file in place is the whole change; no code names the files.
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

/** URL of the portrait for `badgeId`, or `null` while its painting is missing. */
export function getConductorPortraitSrc(
	badgeId: string | null | undefined,
	portraits: ReadonlyMap<string, string> = PORTRAITS_BY_BADGE_ID
): string | null {
	if (!badgeId) return null;
	return portraits.get(badgeId) ?? null;
}
