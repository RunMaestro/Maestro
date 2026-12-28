/**
 * RFC 4122 version 4 UUID generator.
 *
 * Uses `globalThis.crypto.randomUUID()` when available (Node 19+, Electron main
 * and renderer, modern browsers) for cryptographically strong UUIDs, falling
 * back to `Math.random()` only in minimal environments without Web Crypto.
 *
 * @returns A UUID v4 string (e.g., "550e8400-e29b-41d4-a716-446655440000")
 */
export function generateUUID(): string {
	if (typeof globalThis.crypto?.randomUUID === 'function') {
		return globalThis.crypto.randomUUID();
	}
	return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
		const r = (Math.random() * 16) | 0;
		const v = c === 'x' ? r : (r & 0x3) | 0x8;
		return v.toString(16);
	});
}
