/**
 * Hearing about writes to a main-process store, including the sessions store.
 *
 * `store.onDidChange` never calls back on a store wrapped by `deferStoreWrites()` (the sessions
 * store): conf's version pinned the document loaded at launch, so it is replaced there by one that
 * does nothing. Subscribe through this module instead.
 */

import { createHash } from 'crypto';

import { canonicalJson } from '../../shared/canonicalJson';
import { onDeferredStoreWrite } from './deferred-writes';

/** How long {@link watchStoreValue} lets writes gather before it looks. */
export const STORE_WATCH_COALESCE_MS = 1_000;

/**
 * Call `listener` right after each write of `key`, whether or not the value changed. The sessions
 * list is written on almost every flush of a running turn, so keep the listener trivial, or use
 * {@link watchStoreValue}. Returns the unsubscribe.
 */
export function onStoreKeyWrite(store: unknown, key: string, listener: () => void): () => void {
	const offDeferred = onDeferredStoreWrite(store, (keys) => {
		if (keys.includes(key)) listener();
	});
	if (offDeferred) return offDeferred;
	const plain = store as {
		onDidChange?: (key: string, callback: () => void) => () => void;
	} | null;
	if (typeof plain?.onDidChange !== 'function') return () => {};
	return plain.onDidChange(key, () => listener());
}

export interface StoreValueWatch {
	store: unknown;
	/** The key whose writes can change the value. */
	key: string;
	/** The part of the store the subscriber depends on, as plain JSON. Keep it small. */
	read(): unknown;
	/** `read()` answers something else than at the last look. */
	onChange(): void;
}

/**
 * Call `onChange` when what `read` returns has changed, and not for any other write. Writes gather
 * for `STORE_WATCH_COALESCE_MS` from the first one, so a store written without a pause is still
 * looked at, once per window. Between looks it holds a digest and no part of the document: an old
 * agent record would pin every row of its tabs.
 */
export function watchStoreValue({ store, key, read, onChange }: StoreValueWatch): () => void {
	const digest = () =>
		createHash('sha256')
			.update(canonicalJson(read()) ?? '')
			.digest('base64');
	let seen = digest();
	let timer: NodeJS.Timeout | null = null;
	const offWrite = onStoreKeyWrite(store, key, () => {
		if (timer) return;
		timer = setTimeout(() => {
			timer = null;
			const next = digest();
			if (next === seen) return;
			seen = next;
			onChange();
		}, STORE_WATCH_COALESCE_MS);
		timer.unref?.();
	});
	return () => {
		offWrite();
		if (timer) clearTimeout(timer);
		timer = null;
	};
}
