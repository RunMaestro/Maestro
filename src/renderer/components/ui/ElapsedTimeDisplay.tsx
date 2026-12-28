import { useState, useEffect, memo } from 'react';
import { formatElapsedTime } from '../../../shared/formatters';

export interface ElapsedTimeDisplayProps {
	startTime: number;
	textColor: string;
	className?: string;
}

/** Never negative: a start read from another machine's clock can be a moment ahead of this one. */
const elapsedSince = (startTime: number): number => Math.max(0, Date.now() - startTime);

/**
 * Elapsed time display component with auto-updating 1-second timer.
 */
export const ElapsedTimeDisplay = memo(function ElapsedTimeDisplay({
	startTime,
	textColor,
	className = 'font-mono text-xs',
}: ElapsedTimeDisplayProps) {
	const [elapsedMs, setElapsedMs] = useState(() => elapsedSince(startTime));

	useEffect(() => {
		setElapsedMs(elapsedSince(startTime));
		const interval = setInterval(() => {
			setElapsedMs(elapsedSince(startTime));
		}, 1000);
		return () => clearInterval(interval);
	}, [startTime]);

	return (
		<span className={className} style={{ color: textColor }}>
			{formatElapsedTime(elapsedMs)}
		</span>
	);
});
