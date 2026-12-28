import type { CSSProperties, ReactNode } from 'react';
import type { Theme } from '../../../types';
import { ToggleSwitch } from '../../ui/ToggleSwitch';

export interface ToggleSettingRowProps {
	theme: Theme;
	title: ReactNode;
	description?: ReactNode;
	checked: boolean;
	onChange: (checked: boolean) => void;
	ariaLabel?: string;
	switchTitle?: string;
	borderTop?: boolean;
	clickableRow?: boolean;
	disabled?: boolean;
	titleClassName?: string;
	descriptionClassName?: string;
	className?: string;
	style?: CSSProperties;
	'data-setting-id'?: string;
}

export function ToggleSettingRow({
	theme,
	title,
	description,
	checked,
	onChange,
	ariaLabel,
	switchTitle,
	borderTop = false,
	clickableRow = false,
	disabled = false,
	titleClassName = 'text-sm',
	descriptionClassName = 'text-xs opacity-70 mt-0.5',
	className = '',
	style,
	'data-setting-id': dataSettingId,
}: ToggleSettingRowProps) {
	const toggle = () => {
		if (!disabled) onChange(!checked);
	};

	const rowInteractive = clickableRow && !disabled;

	return (
		<div
			data-setting-id={dataSettingId}
			className={`flex items-center justify-between ${borderTop ? 'pt-3 border-t' : ''} ${
				rowInteractive ? 'cursor-pointer' : ''
			} ${className}`}
			style={{ borderColor: theme.colors.border, ...style }}
			onClick={clickableRow ? toggle : undefined}
			role={clickableRow ? 'button' : undefined}
			tabIndex={clickableRow ? (disabled ? -1 : 0) : undefined}
			aria-disabled={clickableRow && disabled ? true : undefined}
			onKeyDown={
				clickableRow
					? (event) => {
							// Only activate from the row itself so a focused child ToggleSwitch
							// does not toggle twice (row handler + native button activation).
							if (event.target !== event.currentTarget) return;
							if (event.key === 'Enter' || event.key === ' ') {
								event.preventDefault();
								toggle();
							}
						}
					: undefined
			}
		>
			<div className="flex-1 pr-3">
				<div className={titleClassName} style={{ color: theme.colors.textMain }}>
					{title}
				</div>
				{description && <p className={descriptionClassName}>{description}</p>}
			</div>
			<ToggleSwitch
				checked={checked}
				onChange={onChange}
				theme={theme}
				ariaLabel={ariaLabel}
				title={switchTitle}
				disabled={disabled}
			/>
		</div>
	);
}
