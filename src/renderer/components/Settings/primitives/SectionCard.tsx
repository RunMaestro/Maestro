import type { ReactNode } from 'react';
import type { Theme } from '../../../types';

export interface SectionCardProps {
	theme: Theme;
	children: ReactNode;
	className?: string;
	'data-setting-id'?: string;
}

export function SectionCard({
	theme,
	children,
	className = 'space-y-3',
	'data-setting-id': dataSettingId,
}: SectionCardProps) {
	return (
		<div
			data-setting-id={dataSettingId}
			className={`p-3 rounded border ${className}`}
			style={{
				borderColor: theme.colors.border,
				backgroundColor: theme.colors.bgMain,
			}}
		>
			{children}
		</div>
	);
}
