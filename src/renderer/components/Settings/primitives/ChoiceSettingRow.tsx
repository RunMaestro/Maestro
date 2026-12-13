import type { ReactNode } from 'react';
import type { Theme } from '../../../types';
import { ToggleButtonGroup, type ToggleButtonOption } from '../../ToggleButtonGroup';

export interface ChoiceSettingRowProps<T extends string | number> {
	theme: Theme;
	title?: ReactNode;
	description?: ReactNode;
	warning?: ReactNode;
	footer?: ReactNode;
	options: (T | ToggleButtonOption<T>)[];
	value: T;
	onChange: (value: T) => void;
	disabled?: boolean;
	borderTop?: boolean;
	className?: string;
	'data-setting-id'?: string;
}

export function ChoiceSettingRow<T extends string | number>({
	theme,
	title,
	description,
	warning,
	footer,
	options,
	value,
	onChange,
	disabled = false,
	borderTop = false,
	className = '',
	'data-setting-id': dataSettingId,
}: ChoiceSettingRowProps<T>) {
	return (
		<div
			data-setting-id={dataSettingId}
			className={`${borderTop ? 'pt-3 border-t' : ''} ${className}`}
			style={{ borderColor: theme.colors.border }}
		>
			{title && (
				<div className="font-medium" style={{ color: theme.colors.textMain }}>
					{title}
				</div>
			)}
			{description && <div className="text-xs opacity-70 mt-0.5 mb-2">{description}</div>}
			{warning}
			<ToggleButtonGroup
				options={options}
				value={value}
				onChange={onChange}
				theme={theme}
				disabled={disabled}
			/>
			{footer && <p className="text-xs opacity-70 mt-2">{footer}</p>}
		</div>
	);
}
