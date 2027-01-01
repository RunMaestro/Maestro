import React, { useCallback, useEffect, useRef } from 'react';
import { Check, Minus } from 'lucide-react';
import type { Theme } from '../../types';
import { readableTextOn } from '../../../shared/colorContrast';

/** `sm` sits beside `text-2xs` labels in tight toolbars; `md` is everything else. */
export type CheckboxSize = 'sm' | 'md';

const CHECKBOX_GEOMETRY: Record<CheckboxSize, { box: string; mark: string }> = {
	sm: { box: 'w-3.5 h-3.5', mark: 'w-2.5 h-2.5' },
	md: { box: 'w-4 h-4', mark: 'w-3 h-3' },
};

export interface CheckboxMarkProps {
	theme: Theme;
	checked: boolean;
	/** Some, but not all, of what this box stands for is on. Ignored while `checked`. */
	indeterminate?: boolean;
	size?: CheckboxSize;
	/** Fill when on. Pass one only where the surface has its own color (Cue, a warning). */
	color?: string;
	className?: string;
}

/**
 * The drawing of a check box with no input behind it. Reach for this ONLY when
 * the whole row is already the control (a `<button>` cannot hold an input);
 * everywhere else use `Checkbox`.
 */
export function CheckboxMark({
	theme,
	checked,
	indeterminate = false,
	size = 'md',
	color,
	className = '',
}: CheckboxMarkProps): React.ReactElement {
	const geometry = CHECKBOX_GEOMETRY[size];
	const filled = checked || indeterminate;
	const fill = color ?? theme.colors.accent;
	const Mark = checked ? Check : Minus;
	return (
		<span
			aria-hidden="true"
			className={`inline-flex shrink-0 items-center justify-center rounded border transition-colors ${geometry.box} ${className}`}
			style={{
				borderColor: filled ? fill : theme.colors.textDim,
				backgroundColor: filled ? fill : 'transparent',
			}}
		>
			{filled && (
				<Mark
					className={geometry.mark}
					strokeWidth={3.5}
					style={{
						color: color
							? readableTextOn(theme.colors.accentForeground, [color])
							: theme.colors.accentForeground,
					}}
				/>
			)}
		</span>
	);
}

export interface CheckboxProps
	extends
		Omit<CheckboxMarkProps, 'className'>,
		Omit<
			React.InputHTMLAttributes<HTMLInputElement>,
			'type' | 'checked' | 'onChange' | 'style' | 'children' | 'size' | 'color'
		> {
	onChange: (checked: boolean) => void;
	/** Placement only (margins); the box owns its own size and color. */
	className?: string;
}

/**
 * The themed check box: an outline when off, a fill with a tick when on, and a
 * dash when mixed. A native input lies invisibly over the drawing, so labels,
 * Space, `disabled` and screen readers work with no extra code.
 *
 * For a setting that is on or off use `ToggleSwitch`; for rows that carry a
 * description use `CheckboxGroup`.
 */
export const Checkbox = React.forwardRef<HTMLInputElement, CheckboxProps>(function Checkbox(
	{ theme, checked, onChange, indeterminate = false, size, color, className = '', ...inputProps },
	forwardedRef
) {
	const inputRef = useRef<HTMLInputElement | null>(null);
	const setRef = useCallback(
		(node: HTMLInputElement | null) => {
			inputRef.current = node;
			if (typeof forwardedRef === 'function') forwardedRef(node);
			else if (forwardedRef) forwardedRef.current = node;
		},
		[forwardedRef]
	);

	const mixed = indeterminate && !checked;
	// `indeterminate` is a DOM property with no HTML attribute, so React cannot set it.
	useEffect(() => {
		if (inputRef.current) inputRef.current.indeterminate = mixed;
	}, [mixed]);

	return (
		<span data-checkbox className={`relative inline-flex shrink-0 ${className}`}>
			<input
				{...inputProps}
				ref={setRef}
				type="checkbox"
				checked={checked}
				onChange={(e) => onChange(e.target.checked)}
				className="peer absolute inset-0 m-0 w-full h-full opacity-0 cursor-pointer disabled:cursor-not-allowed"
			/>
			<CheckboxMark
				theme={theme}
				checked={checked}
				indeterminate={mixed}
				size={size}
				color={color}
				className="pointer-events-none peer-disabled:opacity-40 peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-[var(--accent-color)]"
			/>
		</span>
	);
});
