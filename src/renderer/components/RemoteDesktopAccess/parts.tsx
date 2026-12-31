import { forwardRef, type ButtonHTMLAttributes, type ReactNode, type Ref } from 'react';
import type { Theme } from '../../types';
import { Checkbox } from '../ui/Checkbox';
import { MODAL_BUTTON_BASE_CLASS, MODAL_BUTTON_SECONDARY_CLASS } from '../ui/Modal';

interface ActionButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'style'> {
	theme: Theme;
	tone?: 'primary' | 'secondary' | 'danger';
}

/** A modal button in the app's footer style, for the steps that carry their actions inline. */
export const ActionButton = forwardRef<HTMLButtonElement, ActionButtonProps>(function ActionButton(
	{ theme, tone = 'secondary', className = '', ...props },
	ref
) {
	const primary = tone === 'primary';
	return (
		<button
			ref={ref}
			type="button"
			{...props}
			className={`${primary ? `${MODAL_BUTTON_BASE_CLASS} font-medium` : MODAL_BUTTON_SECONDARY_CLASS} whitespace-nowrap disabled:opacity-50 disabled:cursor-not-allowed ${className}`}
			style={
				primary
					? { backgroundColor: theme.colors.accent, color: theme.colors.accentForeground }
					: {
							borderColor: theme.colors.border,
							color: tone === 'danger' ? theme.colors.error : theme.colors.textMain,
						}
			}
		/>
	);
});

export function ActionRow({ children }: { children: ReactNode }) {
	return <div className="flex flex-wrap items-center gap-2">{children}</div>;
}

interface StepHeadingProps {
	theme: Theme;
	children: ReactNode;
	headingRef?: Ref<HTMLHeadingElement>;
}

/** The heading of the step on screen. It takes focus when the step changes. */
export function StepHeading({ theme, children, headingRef }: StepHeadingProps) {
	return (
		<h3
			ref={headingRef}
			tabIndex={-1}
			className="text-base font-bold outline-none"
			style={{ color: theme.colors.textMain }}
		>
			{children}
		</h3>
	);
}

interface TextProps {
	theme: Theme;
	children: ReactNode;
	/** Secondary text: smaller and dim. */
	dim?: boolean;
	id?: string;
	role?: string;
}

export function Text({ theme, children, dim = false, id, role }: TextProps) {
	return (
		<p
			id={id}
			role={role}
			className={dim ? 'text-xs' : 'text-sm'}
			style={{ color: dim ? theme.colors.textDim : theme.colors.textMain }}
		>
			{children}
		</p>
	);
}

/** A label over a control, in the small capitals the app's forms use. */
export function Field({
	theme,
	label,
	htmlFor,
	children,
}: {
	theme: Theme;
	label: string;
	htmlFor: string;
	children: ReactNode;
}) {
	return (
		<div>
			<label
				htmlFor={htmlFor}
				className="block text-xs font-bold opacity-70 uppercase mb-2"
				style={{ color: theme.colors.textMain }}
			>
				{label}
			</label>
			{children}
		</div>
	);
}

interface CheckRowProps {
	theme: Theme;
	checked: boolean;
	onChange: (checked: boolean) => void;
	children: ReactNode;
	/** Shown under the row, and read out with it. */
	error?: string;
	disabled?: boolean;
	inputRef?: Ref<HTMLInputElement>;
	id: string;
}

export function CheckRow({
	theme,
	checked,
	onChange,
	children,
	error,
	disabled,
	inputRef,
	id,
}: CheckRowProps) {
	const errorId = `${id}-error`;
	return (
		<div>
			<label
				className="flex items-start gap-2.5 cursor-pointer text-sm"
				style={{ color: theme.colors.textMain }}
			>
				<Checkbox
					ref={inputRef}
					id={id}
					theme={theme}
					checked={checked}
					onChange={onChange}
					disabled={disabled}
					aria-invalid={error ? true : undefined}
					aria-describedby={error ? errorId : undefined}
					className="mt-0.5"
				/>
				<span>{children}</span>
			</label>
			{error && (
				<p id={errorId} className="text-xs mt-1.5 pl-6" style={{ color: theme.colors.error }}>
					{error}
				</p>
			)}
		</div>
	);
}

/** A tinted box for a warning the owner must read before going on. */
export function Notice({
	color,
	theme,
	children,
}: {
	color: string;
	theme: Theme;
	children: ReactNode;
}) {
	return (
		<div
			className="p-3 rounded border text-sm"
			style={{
				backgroundColor: `${color}15`,
				borderColor: `${color}50`,
				color: theme.colors.textMain,
			}}
		>
			{children}
		</div>
	);
}
