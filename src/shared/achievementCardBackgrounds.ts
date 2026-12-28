/**
 * The paintings the achievement share card can be drawn on.
 *
 * About's Share Your Card cycles through them (the dots under the card), and
 * `maestro-cli achievement-card --background <n|name>` picks one by its place
 * in this list or by name. The list order IS the numbering both show, so add
 * a painting at the end rather than in the middle. The images themselves are
 * renderer assets (`src/renderer/assets/share-card/<id>.webp`), mapped in
 * `src/renderer/utils/achievementShareImage.ts`; this file holds only what the
 * CLI also needs.
 */

export const ACHIEVEMENT_CARD_BACKGROUNDS = [
	{ id: 'grand-hall', label: 'Grand Hall' },
	{ id: 'velvet-curtain', label: 'Velvet Curtain' },
	{ id: 'spotlight', label: 'Spotlight' },
	{ id: 'constellation', label: 'Constellation' },
	{ id: 'art-deco', label: 'Art Deco' },
] as const;

export type AchievementCardBackgroundId = (typeof ACHIEVEMENT_CARD_BACKGROUNDS)[number]['id'];

export const ACHIEVEMENT_CARD_BACKGROUND_IDS: readonly AchievementCardBackgroundId[] =
	ACHIEVEMENT_CARD_BACKGROUNDS.map((background) => background.id);

/** The painting a card is drawn on when nothing else was chosen. */
export const DEFAULT_ACHIEVEMENT_CARD_BACKGROUND: AchievementCardBackgroundId =
	ACHIEVEMENT_CARD_BACKGROUNDS[0].id;

export function isAchievementCardBackgroundId(
	value: unknown
): value is AchievementCardBackgroundId {
	return (
		typeof value === 'string' &&
		(ACHIEVEMENT_CARD_BACKGROUND_IDS as readonly string[]).includes(value)
	);
}

/** The name a person reads for a painting ("Grand Hall"). */
export function achievementCardBackgroundLabel(id: AchievementCardBackgroundId): string {
	return ACHIEVEMENT_CARD_BACKGROUNDS.find((background) => background.id === id)?.label ?? id;
}

const normalizeName = (value: string) =>
	value
		.trim()
		.toLowerCase()
		.replace(/[\s_]+/g, '-');

/**
 * What a person typed (`2`, `spotlight`, `Velvet Curtain`) to a painting, or
 * `null` when it names none. A number counts from 1, as the dots do.
 */
export function resolveAchievementCardBackground(
	input: string
): AchievementCardBackgroundId | null {
	const trimmed = input.trim();
	if (/^\d+$/.test(trimmed)) {
		return ACHIEVEMENT_CARD_BACKGROUNDS[Number(trimmed) - 1]?.id ?? null;
	}
	const name = normalizeName(trimmed);
	const match = ACHIEVEMENT_CARD_BACKGROUNDS.find(
		(background) => background.id === name || normalizeName(background.label) === name
	);
	return match?.id ?? null;
}

/** `1 grand-hall (Grand Hall)` per painting, for a usage error or a listing. */
export function describeAchievementCardBackgrounds(): string[] {
	return ACHIEVEMENT_CARD_BACKGROUNDS.map(
		(background, index) => `${index + 1} ${background.id} (${background.label})`
	);
}
