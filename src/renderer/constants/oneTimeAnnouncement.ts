/**
 * The one-time announcement: major news, shown once to existing installs.
 *
 * Dormant while `ACTIVE_ANNOUNCEMENT` is null, and then it does nothing at all.
 * To use it, fill in that one entry and ship a release:
 *
 *   export const ACTIVE_ANNOUNCEMENT: Announcement | null = {
 *     id: 'big-news-2030',
 *     startsAt: '2030-03-01T17:00:00Z',
 *     endsAt: '2030-03-15T00:00:00Z',
 *     link: 'https://runmaestro.ai/big-news',
 *     variants: [
 *       { title: 'News is coming', body: '...', action: 'Read more' },
 *       { from: '2030-03-08T17:00:00Z', title: 'News is here', body: '...', action: 'See it' },
 *     ],
 *   };
 *
 * Set it back to null once the window has closed.
 */

/** An ISO instant. The `Z` is required, so a local time cannot slip in. */
type UtcInstant = `${string}Z`;

export interface AnnouncementVariant {
	/** When this copy takes over. Leave it out on the first variant. */
	from?: UtcInstant;
	title: string;
	body: string;
	/** Label of the primary button, which opens the link. */
	action: string;
}

export interface Announcement {
	/** Lowercase words joined by hyphens. "Seen" is stored under it, so never
	 *  reuse one, and never change one that has shipped. */
	id: string;
	startsAt: UtcInstant;
	/** From this instant it is never shown again. */
	endsAt: UtcInstant;
	link: `https://${string}`;
	/** In time order. A user sees one of them, whichever applies when it opens. */
	variants: [AnnouncementVariant, ...AnnouncementVariant[]];
}

export const ACTIVE_ANNOUNCEMENT: Announcement | null = null;

export const ANNOUNCEMENT_DISMISS_LABEL = 'Not now';
export const ANNOUNCEMENT_FOOTNOTE = "You'll only see this once.";

/** Settings key: true once this install has shown the announcement or been ruled out. */
export function announcementSeenKey(id: string): string {
	return `announcementSeen-${id}`;
}

export function hasAnnouncementEnded(announcement: Announcement, now: number): boolean {
	return now >= Date.parse(announcement.endsAt);
}

/** The copy that applies at `now` (epoch ms), or null outside the window. */
export function getAnnouncementVariant(
	announcement: Announcement,
	now: number
): AnnouncementVariant | null {
	const { startsAt, variants } = announcement;
	if (now < Date.parse(startsAt) || hasAnnouncementEnded(announcement, now)) return null;
	const started = variants.filter(({ from }) => now >= Date.parse(from ?? startsAt));
	return started.at(-1) ?? null;
}
