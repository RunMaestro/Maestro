import { useState, useEffect, memo } from 'react';
import { formatElapsedTime } from '../../../shared/formatters';

export interface ElapsedTimeDisplayProps {
	startTime: number;
	textColor: string;
	className?: string;
}

/**
 * Elapsed time display component with auto-updating 1-second timer.
 */
export const ElapsedTimeDisplay = memo(function ElapsedTimeDisplay({
	startTime,
	textColor,
	className = 'font-mono text-xs',
}: ElapsedTimeDisplayProps) {
	const [elapsedMs, setElapsedMs] = useState(() => Date.now() - startTime);

	useEffect(() => {
		setElapsedMs(Date.now() - startTime);
		const interval = setInterval(() => {
			setElapsedMs(Date.now() - startTime);
		}, 1000);
		return () => clearInterval(interval);
	}, [startTime]);

	return (
		<span className={className} style={{ color: textColor }}>
			{formatElapsedTime(elapsedMs)}
		</span>
	);
});
