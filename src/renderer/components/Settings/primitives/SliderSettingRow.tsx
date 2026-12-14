import type { ReactNode } from 'react';
import type { Theme } from '../../../types';

export interface SliderSettingRowProps {
	theme: Theme;
	title?: ReactNode;
	description?: ReactNode;
	footer?: ReactNode;
	value: number;
	min: number;
	max: number;
	step?: number;
	onChange: (value: number) => void;
	formatValue?: (value: number) => ReactNode;
	valueClassName?: string;
	accentColor?: string;
	/** Stacked layout renders title + headerRight on one row above a full-width range slider. */
	layout?: 'inline' | 'stacked';
	headerRight?: ReactNode;
	id?: string;
	ariaLabel?: string;
	disabled?: boolean;
	borderTop?: boolean;
	className?: string;
	'data-setting-id'?: string;
}

export function SliderSettingRow({
	theme,
	title,
	description,
	footer,
	value,
	min,
	max,
	step = 1,
	onChange,
	formatValue,
	valueClassName = 'text-sm font-mono w-10 text-right',
	accentColor,
	layout = 'inline',
	headerRight,
	id,
	ariaLabel,
	disabled = false,
	borderTop = false,
	className = '',
	'data-setting-id': dataSettingId,
}: SliderSettingRowProps) {
	const percentage =
		max > min ? Math.max(0, Math.min(100, ((value - min) / (max - min)) * 100)) : 0;
	const fillColor = accentColor ?? theme.colors.accent;
	const trackBackground = `linear-gradient(to right, ${fillColor} 0%, ${fillColor} ${percentage}%, ${theme.colors.bgActivity} ${percentage}%, ${theme.colors.bgActivity} 100%)`;

	if (layout === 'stacked') {
		return (
			<div
				data-setting-id={dataSettingId}
				className={`${borderTop ? 'pt-3 border-t' : ''} ${className}`}
				style={{ borderColor: theme.colors.border }}
			>
				{(title || headerRight) && (
					<div className="flex items-center justify-between mb-2">
						{title && (
							<div
								className="text-xs font-medium flex items-center gap-2"
								style={{ color: theme.colors.textMain }}
							>
								{title}
							</div>
						)}
						{headerRight}
					</div>
				)}
				<input
					id={id}
					type="range"
					min={min}
					max={max}
					step={step}
					value={value}
					disabled={disabled}
					aria-label={ariaLabel}
					onChange={(event) => onChange(Number(event.target.value))}
					className="w-full h-2 rounded-lg appearance-none cursor-pointer"
					style={{ background: trackBackground }}
				/>
				{footer && <p className="text-xs opacity-70 mt-1">{footer}</p>}
			</div>
		);
	}

	return (
		<div
			data-setting-id={dataSettingId}
			className={`${borderTop ? 'pt-3 border-t' : ''} ${className}`}
			style={{ borderColor: theme.colors.border }}
		>
			{title &&
				(id ? (
					<label
						htmlFor={id}
						className={description ? 'block text-sm' : 'block text-xs opacity-70 mb-2'}
						style={description ? { color: theme.colors.textMain } : undefined}
					>
						{title}
					</label>
				) : (
					<p className="text-sm" style={{ color: theme.colors.textMain }}>
						{title}
					</p>
				))}
			{description && <p className="text-xs opacity-70 mt-0.5 mb-2">{description}</p>}
			<div className="flex items-center gap-3">
				<input
					id={id}
					type="range"
					min={min}
					max={max}
					step={step}
					value={value}
					disabled={disabled}
					aria-label={ariaLabel}
					onChange={(event) => onChange(Number(event.target.value))}
					className="flex-1 h-2 rounded-lg appearance-none cursor-pointer"
					style={{ background: trackBackground }}
				/>
				<span className={valueClassName} style={{ color: theme.colors.textMain }}>
					{formatValue ? formatValue(value) : value}
				</span>
			</div>
			{footer && <p className="text-xs opacity-70 mt-1">{footer}</p>}
		</div>
	);
}
