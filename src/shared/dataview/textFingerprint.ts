/**
 * A short key from a text, computed synchronously in any process. The renderer has
 * no synchronous SHA-256, so a key that main writes and the renderer looks up is
 * made here.
 *
 * Not cryptographic. It is a cache or lookup key: never use it to prove that content
 * is authentic or unchanged by someone else.
 */

import { cyrb53 } from './vendor/util/hash';

/**
 * Two 53-bit cyrb53 hashes and the length. Fast enough to run on every render of a
 * large text, and a collision needs both hashes and the length to agree.
 */
export function textFingerprint(text: string): string {
	return `${cyrb53(text).toString(36)}.${cyrb53(text, 0x9e3779b9).toString(36)}.${text.length}`;
}
