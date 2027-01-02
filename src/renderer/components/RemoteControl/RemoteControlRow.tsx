import type { ReactNode } from 'react';
import type { Theme } from '../../types';

interface RemoteControlRowProps {
	theme: Theme;
	title: string;
	description: ReactNode;
	/** The switch, picker or button at the right end. */
	control: ReactNode;
	/** What belongs to this setting only: its fields, state and errors. */
	children?: ReactNode;
}

/** One setting of the Remote Control modal. */
export function RemoteControlRow({
	theme,
	title,
	description,
	control,
	children,
}: RemoteControlRowProps) {
	return (
		<div>
			<div className="flex items-center justify-between gap-4">
				<div className="min-w-0">
					<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
						{title}
					</div>
					<div className="text-xs mt-0.5" style={{ color: theme.colors.textDim }}>
						{description}
					</div>
				</div>
				<div className="shrink-0">{control}</div>
			</div>
			{children}
		</div>
	);
}
