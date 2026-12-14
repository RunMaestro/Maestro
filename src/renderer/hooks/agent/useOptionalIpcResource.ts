import { useEffect, useRef, useState } from 'react';

export function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

/**
 * Fetch an optional IPC suggestion resource once when `enabled` is true,
 * resetting to `emptyValue` when disabled and silently swallowing transport
 * failures so manual entry remains available.
 */
export function useOptionalIpcResource<T>(
	enabled: boolean,
	emptyValue: T,
	getFetcher: () => (() => Promise<unknown>) | undefined,
	parse: (value: unknown) => T | null
): T {
	const [value, setValue] = useState<T>(emptyValue);
	const getFetcherRef = useRef(getFetcher);
	const parseRef = useRef(parse);
	getFetcherRef.current = getFetcher;
	parseRef.current = parse;

	useEffect(() => {
		if (!enabled) {
			setValue(emptyValue);
			return;
		}
		const fetcher = getFetcherRef.current();
		if (!fetcher) return;

		let cancelled = false;
		void fetcher()
			.then((raw) => {
				const parsed = parseRef.current(raw);
				if (!cancelled && parsed !== null) {
					setValue(parsed);
				}
			})
			.catch(() => {
				// Optional suggestions; manual entry remains available.
			});
		return () => {
			cancelled = true;
		};
	}, [enabled, emptyValue]);

	return value;
}
