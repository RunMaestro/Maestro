import { useContext, useId, type ReactNode } from 'react';
import type { Theme } from '../../types';
import { fieldOptions, type BlockFieldValue, type FieldBlock } from '../../../shared/blockSpec';
import { FilterableSelect } from '../ui/FilterableSelect';
import { FormInput } from '../ui/FormInput';
import { CheckboxGroup, RadioGroup } from '../ui/RadioGroup';
import { ToggleSwitch } from '../ui/ToggleSwitch';
import { BlockFormContext } from './blockForm';
import { TYPE } from './tokens';
import { toText } from './toText';

interface FieldBlockViewProps {
	field: FieldBlock;
	theme: Theme;
}

/** One question to the user, drawn with the app's own controls. */
export function FieldBlockView({ field, theme }: FieldBlockViewProps) {
	const form = useContext(BlockFormContext);
	const id = useId();
	const { name } = field;
	if (!form || typeof name !== 'string' || !name) return null;

	const { textMain, textDim, border, accent, error: errorColor } = theme.colors;
	const label = toText(field.label) || name;
	const help = toText(field.help);
	const error = form.errors[name];
	const value = form.values[name];
	const setValue = (next: BlockFieldValue) => form.setValue(name, next);

	const caption = (
		<span className="min-w-0">
			<span className="block" style={{ ...TYPE.label, fontWeight: 600, color: textMain }}>
				{label}
				{field.required && (
					<span aria-hidden="true" style={{ color: accent }}>
						{' *'}
					</span>
				)}
			</span>
			{help && (
				<span className="block" style={{ ...TYPE.caption, fontWeight: 400, color: textDim }}>
					{help}
				</span>
			)}
		</span>
	);
	const problem = error && (
		<p role="alert" className="mt-1 text-xs" style={{ color: errorColor }}>
			{error}
		</p>
	);

	if (field.type === 'toggle') {
		return (
			<div className="w-full" data-field={name}>
				<div className="flex items-center justify-between gap-4">
					{caption}
					<ToggleSwitch
						theme={theme}
						checked={value === true}
						onChange={setValue}
						ariaLabel={label}
					/>
				</div>
				{problem}
			</div>
		);
	}

	return (
		<div className="w-full" data-field={name}>
			<label htmlFor={id} className="block mb-2">
				{caption}
			</label>
			<FieldControl
				{...{ field, theme, id, label, value, setValue }}
				invalid={Boolean(error)}
				borderColor={error ? errorColor : border}
				menuPriority={form.menuPriority}
			/>
			{problem}
		</div>
	);
}

function FieldControl({
	field,
	theme,
	id,
	label,
	value,
	setValue,
	invalid,
	borderColor,
	menuPriority,
}: FieldBlockViewProps & {
	id: string;
	label: string;
	value: BlockFieldValue | undefined;
	setValue: (value: BlockFieldValue) => void;
	invalid: boolean;
	borderColor: string;
	menuPriority: number;
}): ReactNode {
	const text = typeof value === 'string' ? value : '';
	const options = fieldOptions(field);

	switch (field.type) {
		case 'textarea':
			return (
				<textarea
					id={id}
					value={text}
					rows={field.rows ?? 4}
					placeholder={field.placeholder}
					aria-invalid={invalid}
					onChange={(e) => setValue(e.target.value)}
					className="w-full p-3 rounded border bg-transparent outline-none resize-y"
					style={{ borderColor, color: theme.colors.textMain }}
				/>
			);
		case 'choice':
			return (
				<RadioGroup
					theme={theme}
					name={id}
					ariaLabel={label}
					options={options}
					value={text}
					onChange={setValue}
				/>
			);
		case 'multi':
			return (
				<CheckboxGroup
					theme={theme}
					name={id}
					ariaLabel={label}
					options={options}
					value={Array.isArray(value) ? value : []}
					onChange={setValue}
				/>
			);
		case 'select':
			return (
				<FilterableSelect
					theme={theme}
					ariaLabel={label}
					options={options.map((option) => ({ value: option.value, label: option.label }))}
					value={text || null}
					onChange={setValue}
					emptyLabel={field.placeholder ?? 'Choose...'}
					layerPriority={menuPriority}
				/>
			);
		case 'slider': {
			const number = typeof value === 'number' ? value : 0;
			return (
				<div className="flex items-center gap-3">
					<input
						id={id}
						type="range"
						min={field.min ?? 0}
						max={field.max ?? 100}
						step={field.step ?? 1}
						value={number}
						onChange={(e) => setValue(Number(e.target.value))}
						className="flex-1 min-w-0"
						style={{ accentColor: theme.colors.accent }}
					/>
					<output
						htmlFor={id}
						className="shrink-0 text-right tabular-nums"
						style={{ ...TYPE.value, minWidth: 48, color: theme.colors.textMain }}
					>
						{number}
						{toText(field.suffix)}
					</output>
				</div>
			);
		}
		case 'number':
			return (
				<FormInput
					id={id}
					theme={theme}
					type="number"
					value={typeof value === 'number' ? String(value) : ''}
					placeholder={field.placeholder}
					onChange={(next) => setValue(next === '' ? null : Number(next))}
				/>
			);
		default:
			return (
				<FormInput
					id={id}
					theme={theme}
					type={field.type === 'date' ? 'date' : 'text'}
					value={text}
					placeholder={field.placeholder}
					onChange={setValue}
				/>
			);
	}
}
