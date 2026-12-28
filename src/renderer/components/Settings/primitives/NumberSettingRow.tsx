import type { ReactNode } from 'react';
import type { Theme } from '../../../types';

export interface NumberSettingRowProps {
	theme: Theme;
	label: ReactNode;
	value: number;
	onChange: (value: number) => void;
	min?: number;
	max?: number;
	step?: number;
	id?: string;
	ariaLabel?: string;
	layout?: 'inline' | 'stacked';
	inputClassName?: string;
	className?: string;
	'data-setting-id'?: string;
}

export function NumberSettingRow({
	theme,
	label,
	value,
	onChange,
	min,
	max,
	step,
	id,
	ariaLabel,
	layout = 'inline',
	inputClassName,
	className = '',
	'data-setting-id': dataSettingId,
}: NumberSettingRowProps) {
	const handleChange = (raw: string) => {
		const parsed = parseInt(raw, 10);
		const fallback = min ?? 0;
		const next = Number.isNaN(parsed) ? fallback : parsed;
		const boundedMin = min !== undefined ? Math.max(min, next) : next;
		const bounded = max !== undefined ? Math.min(max, boundedMin) : boundedMin;
		onChange(bounded);
	};

	if (layout === 'stacked') {
		return (
			<label data-setting-id={dataSettingId} className={`block text-sm ${className}`}>
				{label}
				<input
					id={id}
					type="number"
					min={min}
					max={max}
					step={step}
					value={value}
					aria-label={ariaLabel}
					onChange={(event) => onChange(Number(event.target.value))}
					className={
						inputClassName ?? 'mt-2 w-full rounded border px-2 py-1 outline-none bg-transparent'
					}
					style={{
						backgroundColor: theme.colors.bgMain,
						color: theme.colors.textMain,
						borderColor: theme.colors.border,
					}}
				/>
			</label>
		);
	}

	return (
		<div data-setting-id={dataSettingId} className={`flex items-center gap-2 ${className}`}>
			<label className="text-xs opacity-70" htmlFor={id}>
				{label}
			</label>
			<input
				id={id}
				type="number"
				min={min}
				max={max}
				step={step}
				value={value}
				aria-label={ariaLabel}
				onChange={(event) => handleChange(event.target.value)}
				className={
					inputClassName ?? 'w-20 p-1.5 rounded border bg-transparent outline-none text-xs'
				}
				style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
			/>
		</div>
	);
}
