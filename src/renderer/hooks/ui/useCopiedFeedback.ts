/**
 * useCopiedFeedback - the transient "copied" state behind a copy button's
 * icon swap (Clipboard to Check).
 *
 * The button owns this feedback, not the caller's copy handler: a handler
 * that only writes the clipboard (or fires a center flash in a window that
 * mounts no `<CenterFlash>`, such as Quick Chat) would otherwise leave the
 * click with no visible result.
 *
 * `runCopy(copy)` awaits the copy and shows the checkmark unless the copy
 * reported failure by returning `false` (the `safeClipboardWrite()` contract).
 */

import { useCallback, useEffect, useRef, useState } from 'react';

/** A copy action. Returning (or resolving to) `false` means the copy failed. */
export type CopyAction = () => unknown;

export const COPIED_FEEDBACK_MS = 1500;

export function useCopiedFeedback(durationMs = COPIED_FEEDBACK_MS) {
	const [copied, setCopied] = useState(false);
	const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	useEffect(() => {
		return () => {
			if (timerRef.current) clearTimeout(timerRef.current);
		};
	}, []);

	const markCopied = useCallback(() => {
		setCopied(true);
		if (timerRef.current) clearTimeout(timerRef.current);
		timerRef.current = setTimeout(() => {
			timerRef.current = null;
			setCopied(false);
		}, durationMs);
	}, [durationMs]);

	const runCopy = useCallback(
		async (copy: CopyAction): Promise<boolean> => {
			const result = await copy();
			if (result === false) return false;
			markCopied();
			return true;
		},
		[markCopied]
	);

	return { copied, markCopied, runCopy };
}
