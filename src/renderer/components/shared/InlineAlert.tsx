import type { ReactNode } from 'react';
import { AlertTriangle } from 'lucide-react';
import type { Theme } from '../../types';

export interface InlineAlertProps {
	theme: Theme;
	tone?: 'warning' | 'error';
	title?: ReactNode;
	children?: ReactNode;
	className?: string;
	bodyClassName?: string;
}

/**
 * Compact inline warning/error callout shared across form modals.
 */
export function InlineAlert({
	theme,
	tone = 'warning',
	title,
	children,
	className = '',
	bodyClassName = '',
}: InlineAlertProps) {
	const color = tone === 'error' ? theme.colors.error : theme.colors.warning;

	return (
		<div
			className={`flex items-start gap-2 p-3 rounded border overflow-hidden ${className}`.trim()}
			style={{
				backgroundColor: `${color}10`,
				borderColor: color,
			}}
		>
			<AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" style={{ color }} />
			{title !== undefined ? (
				<div className="text-sm min-w-0">
					<p style={{ color }}>{title}</p>
					{children !== undefined && (
						<p className={`mt-1 ${bodyClassName}`.trim()} style={{ color: theme.colors.textDim }}>
							{children}
						</p>
					)}
				</div>
			) : (
				<p className={`text-sm min-w-0 ${bodyClassName}`.trim()} style={{ color }}>
					{children}
				</p>
			)}
		</div>
	);
}

export default InlineAlert;
