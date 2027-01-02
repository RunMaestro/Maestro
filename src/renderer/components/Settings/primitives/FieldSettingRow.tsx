import { useId, type ReactNode } from 'react';
import type { Theme } from '../../../types';
import { FormInput } from '../../ui/FormInput';

export interface FieldSettingRowProps {
	theme: Theme;
	/** The row title. It is also the input's label. */
	title: string;
	/** What the value does, above the field: a row reads title, description, warning, control. */
	description?: ReactNode;
	/** A warning to read before editing, drawn between the description and the field. */
	warning?: ReactNode;
	value: string;
	onChange: (value: string) => void;
	/** Runs on Enter while `submitEnabled` holds. */
	onSubmit?: () => void;
	submitEnabled?: boolean;
	placeholder?: string;
	/** Why the value is refused. Shown under the field, which takes the error border. */
	error?: string;
	type?: string;
	monospace?: boolean;
	disabled?: boolean;
	/** `narrow` for a short value such as a number. Defaults to the row's width. */
	width?: 'full' | 'narrow';
	/** Buttons that act on the field (Save, Check), drawn on the field's own line. */
	actions?: ReactNode;
	id?: string;
	/** Test id of the field, placed where `FormInput` places it. */
	testId?: string;
	'data-setting-id'?: string;
}

/**
 * A free-text setting as one card row: the title labels the input, the
 * description sits above it, and the buttons that act on the value share its
 * line. The field is `FormInput` at its compact density, so Enter, IME and the
 * error border behave as they do in every other form.
 */
export function FieldSettingRow({
	theme,
	title,
	description,
	warning,
	value,
	onChange,
	onSubmit,
	submitEnabled,
	placeholder,
	error,
	type,
	monospace,
	disabled,
	width = 'full',
	actions,
	id,
	testId,
	'data-setting-id': dataSettingId,
}: FieldSettingRowProps) {
	const generatedId = useId();
	const inputId = id ?? generatedId;
	return (
		<div className="space-y-1.5" data-setting-id={dataSettingId}>
			<div>
				<label
					htmlFor={inputId}
					className="text-sm font-medium block"
					style={{ color: theme.colors.textMain }}
				>
					{title}
				</label>
				{description && <p className="text-xs opacity-70 mt-0.5 select-text">{description}</p>}
			</div>
			{warning}
			<div className={width === 'narrow' ? 'max-w-xs' : undefined}>
				<FormInput
					theme={theme}
					id={inputId}
					value={value}
					onChange={onChange}
					onSubmit={onSubmit}
					submitEnabled={submitEnabled}
					placeholder={placeholder}
					error={error}
					type={type}
					monospace={monospace}
					disabled={disabled}
					density="compact"
					addon={actions}
					testId={testId}
				/>
			</div>
		</div>
	);
}
