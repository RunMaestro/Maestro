import type { Theme } from '../../types';

/** CPU at which a process fills at least one core and its meter turns red. */
const BUSY_CPU_PERCENT = 100;
/** Memory at which a process stands out and its meter turns to the warning color. */
const HEAVY_MEMORY_BYTES = 1024 ** 3;

export function cpuMeterColor(percent: number, theme: Theme): string {
	return percent >= BUSY_CPU_PERCENT ? theme.colors.error : theme.colors.accent;
}

export function memoryMeterColor(bytes: number, theme: Theme): string {
	return bytes >= HEAVY_MEMORY_BYTES ? theme.colors.warning : theme.colors.accent;
}

export interface UsageMeterProps {
	theme: Theme;
	/** Undefined when there is no figure, which draws the label over an empty track. */
	value: number | undefined;
	/** The value that fills the track. Larger values stay full. */
	max: number;
	colorFor: (value: number, theme: Theme) => string;
	/** The figure itself, drawn over the bar, so the bar needs no text alternative. */
	label: string;
	testId?: string;
}

/** A figure over a bar that shows how large it is. */
export function UsageMeter({ theme, value, max, colorFor, label, testId }: UsageMeterProps) {
	const fraction = value !== undefined && max > 0 ? Math.min(1, value / max) : 0;
	return (
		<div
			className="relative rounded-sm overflow-hidden px-1.5 py-0.5"
			style={{ backgroundColor: `${theme.colors.border}60` }}
			data-testid={testId}
		>
			{value !== undefined && (
				<div
					className="absolute inset-y-0 left-0"
					style={{ width: `${fraction * 100}%`, backgroundColor: `${colorFor(value, theme)}60` }}
					aria-hidden="true"
				/>
			)}
			<span className="relative">{label}</span>
		</div>
	);
}
