/**
 * Read a value now and again on an interval, for a view over something the main
 * process keeps updating and sends no event for (a live Cue run).
 */

import { useEffect, useState } from 'react';
import { useStableCallback } from '../../hooks/utils/useStableCallback';

/**
 * @param key - what is being read; a change starts over. Null reads nothing.
 * @param read - must not reject (the `cueService` reads fall back to a default)
 * @returns the latest value, or undefined until the first read of this key lands
 */
export function usePolledRead<T>(
	key: string | null,
	read: () => Promise<T>,
	intervalMs: number
): T | undefined {
	const [held, setHeld] = useState<{ key: string; value: T } | null>(null);
	const stableRead = useStableCallback(read);

	useEffect(() => {
		if (key === null) return;
		let cancelled = false;
		let reading = false;
		const tick = async () => {
			// A slow link must not stack reads behind each other.
			if (reading) return;
			reading = true;
			try {
				const value = await stableRead();
				if (!cancelled) setHeld({ key, value });
			} finally {
				reading = false;
			}
		};
		void tick();
		const id = setInterval(tick, intervalMs);
		return () => {
			cancelled = true;
			clearInterval(id);
		};
	}, [key, intervalMs, stableRead]);

	return held?.key === key ? held.value : undefined;
}
