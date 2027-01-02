/**
 * A short key from a text, computed synchronously in any process. The renderer has
 * no synchronous SHA-256, so a key that main writes and the renderer looks up is
 * made here.
 *
 * Not cryptographic. It is a cache or lookup key: never use it to prove that content
 * is authentic or unchanged by someone else.
 */

/*
 * cyrb53 (c) 2018 bryc (github.com/bryc). License: Public domain. Attribution appreciated.
 * https://github.com/bryc/code/blob/master/jshash/experimental/cyrb53.js
 */
export function cyrb53(str: string, seed: number = 0): number {
	let h1 = 0xdeadbeef ^ seed,
		h2 = 0x41c6ce57 ^ seed;
	for (let i = 0, ch; i < str.length; i++) {
		ch = str.charCodeAt(i);
		h1 = Math.imul(h1 ^ ch, 2654435761);
		h2 = Math.imul(h2 ^ ch, 1597334677);
	}
	h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
	h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
	h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
	h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
	// For a full 64-bit value we could return
	//  [h2>>>0, h1>>>0]
	return 4294967296 * (2097151 & h2) + (h1 >>> 0); // ;
}

/**
 * Two 53-bit cyrb53 hashes and the length. Fast enough to run on every render of a
 * large text, and a collision needs both hashes and the length to agree.
 */
export function textFingerprint(text: string): string {
	return `${cyrb53(text).toString(36)}.${cyrb53(text, 0x9e3779b9).toString(36)}.${text.length}`;
}
