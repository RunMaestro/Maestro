/**
 * The Cue Safety warnings this window has waved off, remembered across opens.
 *
 * Thin persistence over the pure model in `utils/cueSafetyAttention.ts`.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { safeStorageGet, safeStorageSet } from '../../utils/safeLocalStorage';
import {
	CUE_SAFETY_ACKNOWLEDGED_STORAGE_KEY,
	parseAcknowledgedKeys,
	pruneAcknowledgedKeys,
} from '../../utils/cueSafetyAttention';

export interface UseCueSafetyAcknowledgementsReturn {
	acknowledged: ReadonlySet<string>;
	acknowledge: (keys: readonly string[]) => void;
	restore: (key: string) => void;
}

/**
 * @param currentKeys  every attention key that exists right now
 * @param ready        false while the policy state is still loading or failed to
 *                     load; nothing is pruned until it is true
 */
export function useCueSafetyAcknowledgements(
	currentKeys: readonly string[],
	ready: boolean
): UseCueSafetyAcknowledgementsReturn {
	const [keys, setKeys] = useState<string[]>(() =>
		parseAcknowledgedKeys(safeStorageGet(CUE_SAFETY_ACKNOWLEDGED_STORAGE_KEY))
	);

	const write = useCallback((update: (prev: string[]) => string[]) => {
		setKeys((prev) => {
			const next = update(prev);
			if (next.length === prev.length && next.every((key, i) => key === prev[i])) return prev;
			safeStorageSet(CUE_SAFETY_ACKNOWLEDGED_STORAGE_KEY, JSON.stringify(next));
			return next;
		});
	}, []);

	const currentSignature = currentKeys.join('\n');
	useEffect(() => {
		if (!ready) return;
		write((prev) => pruneAcknowledgedKeys(prev, currentSignature.split('\n')));
	}, [ready, currentSignature, write]);

	const acknowledge = useCallback(
		(added: readonly string[]) => write((prev) => [...new Set([...prev, ...added])]),
		[write]
	);
	const restore = useCallback(
		(key: string) => write((prev) => prev.filter((k) => k !== key)),
		[write]
	);

	const acknowledged = useMemo(() => new Set(keys), [keys]);
	return { acknowledged, acknowledge, restore };
}
