import { generateUUID } from '../../shared/uuid';

/**
 * Generate a random unique identifier.
 *
 * Delegates to the shared RFC 4122 v4 UUID helper (uses `crypto.randomUUID()`
 * when available and falls back to Math.random over plain-HTTP origins).
 */
export const generateId = generateUUID;

let inputBroadcastOriginId: string | null = null;

export const getInputBroadcastOriginId = (): string => {
	if (!inputBroadcastOriginId) {
		inputBroadcastOriginId = generateId();
	}
	return inputBroadcastOriginId;
};
