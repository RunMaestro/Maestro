import React from 'react';
import { Check } from 'lucide-react';
import type { Theme } from '../../types';

export interface RadioOption<T extends string> {
	value: T;
	label: string;
	/** Optional secondary line shown beneath the label */
	description?: string;
	disabled?: boolean;
}

export interface RadioGroupProps<T extends string> {
	value: T;
	onChange: (value: T) => void;
	options: ReadonlyArray<RadioOption<T>>;
	theme: Theme;
	/** Accessible label for the group */
	ariaLabel?: string;
	/** Override the rendered name attribute (defaults to ariaLabel or 'radio-group') */
	name?: string;
}

interface ChoiceRowProps {
	theme: Theme;
	type: 'radio' | 'checkbox';
	name: string;
	option: RadioOption<string>;
	checked: boolean;
	onSelect: () => void;
}

/** One clickable row of a radio or checkbox group. The native input keeps the keyboard. */
export function ChoiceRow({ theme, type, name, option, checked, onSelect }: ChoiceRowProps) {
	const disabled = option.disabled ?? false;
	return (
		<label
			className={`flex items-start gap-3 px-3 py-2.5 rounded-lg border transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-[var(--accent-color)] ${
				disabled ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'
			}`}
			style={{
				borderColor: checked ? theme.colors.accent : theme.colors.border,
				backgroundColor: checked ? `${theme.colors.accent}14` : theme.colors.bgMain,
			}}
		>
			<input
				type={type}
				name={name}
				value={option.value}
				checked={checked}
				disabled={disabled}
				onChange={() => {
					if (!disabled) onSelect();
				}}
				className="sr-only"
			/>
			<span
				aria-hidden="true"
				className={`relative w-4 h-4 mt-0.5 flex-shrink-0 transition-colors ${
					type === 'radio' ? 'rounded-full' : 'rounded'
				}`}
				style={{
					borderWidth: 2,
					borderStyle: 'solid',
					borderColor: checked ? theme.colors.accent : theme.colors.border,
					backgroundColor: theme.colors.bgMain,
				}}
			>
				{checked && type === 'radio' && (
					<span
						className="absolute inset-0 m-auto w-1.5 h-1.5 rounded-full"
						style={{ backgroundColor: theme.colors.accent }}
					/>
				)}
				{checked && type === 'checkbox' && (
					<Check
						className="absolute inset-0 m-auto w-3 h-3"
						strokeWidth={4}
						style={{ color: theme.colors.accent }}
					/>
				)}
			</span>
			<span className="flex flex-col min-w-0">
				<span className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
					{option.label}
				</span>
				{option.description && (
					<span className="text-xs mt-0.5" style={{ color: theme.colors.textDim }}>
						{option.description}
					</span>
				)}
			</span>
		</label>
	);
}

/**
 * Reusable single-select radio group rendered as themed list rows.
 * Each row is fully clickable with keyboard activation via Space/Enter.
 */
export function RadioGroup<T extends string>({
	value,
	onChange,
	options,
	theme,
	ariaLabel,
	name,
}: RadioGroupProps<T>): React.ReactElement {
	const groupName = name ?? ariaLabel ?? 'radio-group';

	return (
		<div role="radiogroup" aria-label={ariaLabel} className="flex flex-col gap-1.5">
			{options.map((option) => (
				<ChoiceRow
					key={option.value}
					theme={theme}
					type="radio"
					name={groupName}
					option={option}
					checked={option.value === value}
					onSelect={() => onChange(option.value)}
				/>
			))}
		</div>
	);
}

export interface CheckboxGroupProps<T extends string> extends Omit<
	RadioGroupProps<T>,
	'value' | 'onChange'
> {
	/** The chosen options, in the order `options` lists them. */
	value: readonly T[];
	onChange: (value: T[]) => void;
}

/** The multi-select sibling of `RadioGroup`: the same rows, any number of them on. */
export function CheckboxGroup<T extends string>({
	value,
	onChange,
	options,
	theme,
	ariaLabel,
	name,
}: CheckboxGroupProps<T>): React.ReactElement {
	return (
		<div role="group" aria-label={ariaLabel} className="flex flex-col gap-1.5">
			{options.map((option) => (
				<ChoiceRow
					key={option.value}
					theme={theme}
					type="checkbox"
					name={name ?? ariaLabel ?? 'checkbox-group'}
					option={option}
					checked={value.includes(option.value)}
					onSelect={() =>
						onChange(
							options
								.map((entry) => entry.value)
								.filter((entry) =>
									entry === option.value ? !value.includes(entry) : value.includes(entry)
								)
						)
					}
				/>
			))}
		</div>
	);
}
