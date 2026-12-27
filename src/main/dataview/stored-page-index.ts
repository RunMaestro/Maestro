/**
 * A `PageIndex` whose pages leave their list items in the page store (`vault-cache.ts`). `page.lists` reads
 * them back each time a query asks, with links resolved against the index as it is then, so the index holds
 * a page's fields, tags, and links but never the items, which are most of a vault. `VaultIndex` (main) and
 * the query worker's mirror are both this, over the same store file.
 */

import {
	PageIndex,
	finishLists,
	finishPage,
	type LinkResolver,
	type PageMetadata,
} from '../../shared/dataview';
import { decodeStoredHead, type StoredPageHead, type VaultPageReader } from './vault-cache';

export abstract class StoredPageIndex extends PageIndex {
	/** Where the pages are read from. */
	protected abstract readonly store: VaultPageReader;

	/** A stored page with its links resolved, loading its list items on demand. */
	protected finishStoredPage(
		path: string,
		stored: StoredPageHead,
		resolver: LinkResolver
	): PageMetadata {
		return finishPage(decodeStoredHead(stored), resolver, {
			listCount: stored.listCount,
			taskCount: stored.taskCount,
			// The index's own resolver, not the one above: a page can outlive the file set it was finished in.
			load: () => finishLists(path, this.store.lists(path), this.linkResolver()),
		});
	}
}
