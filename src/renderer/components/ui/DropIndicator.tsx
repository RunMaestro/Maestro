import type { Theme } from '../../types';

/** The line that shows where a dragged row lands (`useDragReorder`). Its row is `relative`. */
export function DropIndicator({
	theme,
	isCopyDrag = false,
	position,
}: {
	theme: Theme;
	isCopyDrag?: boolean;
	position: 'top' | 'bottom';
}) {
	const color = isCopyDrag ? theme.colors.success : theme.colors.accent;
	return (
		<div
			className={`absolute left-0 right-0 ${position === 'top' ? 'top-0' : 'bottom-0'} h-0.5 z-20 pointer-events-none`}
			style={{ backgroundColor: color }}
		>
			<div
				className="absolute -left-1 -top-[3px] w-2 h-2 rounded-full"
				style={{ backgroundColor: color }}
			/>
			<div
				className="absolute -right-1 -top-[3px] w-2 h-2 rounded-full"
				style={{ backgroundColor: color }}
			/>
		</div>
	);
}
