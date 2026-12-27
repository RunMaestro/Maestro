/**
 * How the page store keeps list items (`vault-cache.ts`). They are most of a vault's data, and a whole-vault
 * `TASK` query decodes tens of thousands at once, so they get their own form instead of the generic
 * `Transferable` codec: plain JSON that one shallow pass turns back into items. Every item carries two links
 * to its own page; those leave the path out, which also lets all decoded items share one copy of it.
 */

import {
	Link,
	Transferable,
	dataviewJsonReplacer,
	dataviewJsonReviver,
	type ListItem,
} from '../../shared/dataview';

/** A link's own fields, without `path` when it points at the item's page. */
type StoredLink = Record<string, unknown>;

/** A `ListItem` with its links, tags, and fields as plain JSON. The other members already are. */
interface StoredListItem {
	link: StoredLink;
	section: StoredLink;
	links?: StoredLink[];
	tags?: string[];
	/** The item's fields in the generic codec, as JSON text: they may hold dates, durations, and links. */
	fields?: string;
}

export function encodeListItems(pagePath: string, items: ListItem[]): string {
	const storeLink = (link: Link): StoredLink => {
		const { path, ...rest } = link.toObject();
		return path === pagePath ? rest : { path, ...rest };
	};
	return JSON.stringify(
		items.map(
			({ link, section, links, tags, fields, ...plain }): StoredListItem => ({
				...plain,
				link: storeLink(link),
				section: storeLink(section),
				...(links.length > 0 ? { links: links.map(storeLink) } : {}),
				...(tags.size > 0 ? { tags: [...tags] } : {}),
				...(fields.size > 0
					? { fields: JSON.stringify(Transferable.transferable(fields), dataviewJsonReplacer) }
					: {}),
			})
		)
	);
}

/** The items as the raw parse had them. Every call builds new ones: `finishPage` mutates what it is given. */
export function decodeListItems(pagePath: string, text: string): ListItem[] {
	const readLink = (stored: StoredLink): Link => Link.fromObject({ path: pagePath, ...stored });
	return (JSON.parse(text) as StoredListItem[]).map(
		({ link, section, links, tags, fields, ...plain }) =>
			({
				...plain,
				link: readLink(link),
				section: readLink(section),
				links: links ? links.map(readLink) : [],
				tags: new Set(tags),
				fields: fields
					? Transferable.value(JSON.parse(fields, dataviewJsonReviver))
					: new Map<string, never>(),
			}) as unknown as ListItem
	);
}
