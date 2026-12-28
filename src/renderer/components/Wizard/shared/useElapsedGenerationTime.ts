import { useEffect, useRef, useState } from 'react';

export function useElapsedGenerationTime(
	isActive: boolean,
	startedAt?: number,
	fallbackToMountTime = true
): number {
	const fallbackStartRef = useRef<number>(Date.now());
	const startTime = startedAt ?? (fallbackToMountTime ? fallbackStartRef.current : undefined);
	const [elapsedMs, setElapsedMs] = useState(() =>
		startTime !== undefined ? Math.max(0, Date.now() - startTime) : 0
	);

	useEffect(() => {
		if (startTime === undefined) {
			setElapsedMs(0);
			return;
		}

		const updateElapsedMs = () => {
			setElapsedMs(Math.max(0, Date.now() - startTime));
		};

		updateElapsedMs();

		if (!isActive) {
			return;
		}

		const interval = setInterval(updateElapsedMs, 1000);
		return () => clearInterval(interval);
	}, [isActive, startTime]);

	return elapsedMs;
}
