/**
 * useDebouncedNodeField - manages local controlled draft state synced from a
 * pipeline node's prop value, debounces commits to `onCommit`, flushes pending
 * writes on unmount, and registers with `pendingEditsRegistry` so Save and
 * policy safe-fixes always flush pending keystrokes first.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useDebouncedCallback } from '../../../hooks/utils';
import { registerPendingEdit } from '../../../hooks/cue/pendingEditsRegistry';

export interface UseDebouncedNodeFieldOptions {
	delayMs?: number;
	/**
	 * Optional validity gate returned to `registerPendingEdit` after flushing.
	 * When returning `false`, `flushAllPendingEdits()` reports invalid drafts.
	 */
	isValid?: () => boolean;
}

export interface DebouncedNodeField<T> {
	value: T;
	/** Update local state and schedule a debounced commit. */
	setValue: (next: T) => void;
	/** Update local state without scheduling a commit (e.g. after a direct commit). */
	setLocalOnly: (next: T) => void;
	flush: () => void;
	cancel: () => void;
}

export function useDebouncedNodeField<T>(
	externalValue: T,
	onCommit: (value: T) => void,
	options?: UseDebouncedNodeFieldOptions
): DebouncedNodeField<T> {
	const delayMs = options?.delayMs ?? 300;
	const [value, setLocalValue] = useState<T>(externalValue);
	const onCommitRef = useRef(onCommit);
	onCommitRef.current = onCommit;
	const isValidRef = useRef(options?.isValid);
	isValidRef.current = options?.isValid;

	useEffect(() => {
		setLocalValue(externalValue);
	}, [externalValue]);

	const { debouncedCallback, flush, cancel } = useDebouncedCallback((...args: unknown[]) => {
		onCommitRef.current(args[0] as T);
	}, delayMs);

	useEffect(() => {
		const unregister = registerPendingEdit(() => {
			flush();
			return isValidRef.current ? isValidRef.current() : true;
		});
		return () => {
			flush();
			unregister();
		};
	}, [flush]);

	const setValue = useCallback(
		(next: T) => {
			setLocalValue(next);
			debouncedCallback(next);
		},
		[debouncedCallback]
	);

	return { value, setValue, setLocalOnly: setLocalValue, flush, cancel };
}
