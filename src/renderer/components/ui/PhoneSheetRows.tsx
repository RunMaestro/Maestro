/**
 * PhoneSheetRows - the row vocabulary every `PhoneBottomSheet` is built from.
 *
 * `PhoneBottomSheet` owns the chrome (scrim, grip, swipe, safe area). These are
 * what goes INSIDE it, and there are only five shapes:
 *
 *   - `PhoneSheetSection` - an expandable header with its options beneath. The
 *     desktop equivalent is a pill that advances one step per click, which is a
 *     fine control beside a mouse and a poor one under a finger: the user cannot
 *     see the options, cannot go back, and has to tap through a state they did
 *     not want. Only ONE section is open at a time - the caller owns that state,
 *     because a sheet is a fraction of a screen and a second open list sits
 *     below the fold with no sign it is there.
 *   - `PhoneSheetOptionRow` - one selectable option inside an expanded section.
 *   - `PhoneSheetActionRow` - a row that DOES something rather than selecting a
 *     value (copy, reveal, delete). A peer of a section header, so it carries
 *     the same height.
 *   - `PhoneSheetSwitchRow` - a plain on/off setting. A boolean has nothing to
 *     list, so it stays a switch rather than becoming a section.
 *   - `PhoneSheetButtonRow` - a few buttons side by side, for jumps that leave the
 *     sheet. It goes in the shell's `headerActions`, beside the close button.
 *
 * All of them are sized for a thumb rather than a cursor: 52px for a top-level row
 * and 44px for a nested option, Apple's 44pt minimum. The sizes are set HERE
 * because no stylesheet sets a tap-target floor.
 */

import React from 'react';
import { Check, ChevronDown } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { Theme } from '../../types';

/** Height of a top-level sheet row (a section header or an action). */
export const PHONE_SHEET_ROW_HEIGHT = 52;
/** Height of a nested option row inside an expanded section. */
export const PHONE_SHEET_OPTION_HEIGHT = 44;

export interface PhoneSheetSectionProps {
	icon: LucideIcon;
	label: string;
	/** The currently selected value, shown right-aligned in the header. */
	value: string;
	/** Color for the icon and the value text. */
	accent: string;
	expanded: boolean;
	onToggle: () => void;
	children: React.ReactNode;
	theme: Theme;
	testId?: string;
}

export function PhoneSheetSection({
	icon: Icon,
	label,
	value,
	accent,
	expanded,
	onToggle,
	children,
	theme,
	testId,
}: PhoneSheetSectionProps) {
	return (
		<div className="border-b" style={{ borderColor: theme.colors.border }}>
			<button
				type="button"
				onClick={onToggle}
				className="flex w-full items-center gap-3 px-4 text-left"
				style={{ minHeight: PHONE_SHEET_ROW_HEIGHT, color: theme.colors.textMain }}
				aria-expanded={expanded}
				data-testid={testId}
			>
				<Icon className="w-4 h-4 shrink-0" style={{ color: accent }} />
				<span className="truncate text-sm flex-1 min-w-0" title={label}>
					{label}
				</span>
				<span className="text-xs font-mono truncate max-w-[45%]" style={{ color: accent }}>
					{value}
				</span>
				<ChevronDown
					className={`w-4 h-4 shrink-0 transition-transform ${expanded ? 'rotate-180' : ''}`}
					style={{ color: theme.colors.textDim }}
					aria-hidden="true"
				/>
			</button>
			{expanded && <div className="pb-2">{children}</div>}
		</div>
	);
}

export interface PhoneSheetOptionRowProps {
	label: string;
	/** Second line under the label, for options that need explaining. */
	description?: string;
	disabled?: boolean;
	selected: boolean;
	accent: string;
	onSelect: () => void;
	theme: Theme;
	/** Drawn right of the label, before the check mark (a badge, a consequence). */
	trailing?: React.ReactNode;
	/** Dims the label of an option that stays pickable but has a cost. */
	labelOpacity?: number;
	testId?: string;
}

export function PhoneSheetOptionRow({
	label,
	description,
	disabled,
	selected,
	accent,
	onSelect,
	theme,
	trailing,
	labelOpacity,
	testId,
}: PhoneSheetOptionRowProps) {
	return (
		<button
			type="button"
			onClick={onSelect}
			disabled={disabled}
			className="card-button flex w-full items-center gap-3 pl-11 pr-4 text-left disabled:opacity-60 disabled:cursor-not-allowed"
			style={{
				minHeight: PHONE_SHEET_OPTION_HEIGHT,
				color: selected ? accent : theme.colors.textMain,
				backgroundColor: selected ? `${accent}12` : undefined,
			}}
			aria-pressed={selected}
			data-testid={testId}
		>
			<span className="flex-1 min-w-0">
				<span className="text-sm block truncate" style={{ opacity: labelOpacity }}>
					{label}
				</span>
				{description && (
					<span className="text-2xs block" style={{ color: theme.colors.textDim }}>
						{description}
					</span>
				)}
			</span>
			{trailing}
			{selected && <Check className="w-4 h-4 shrink-0" aria-hidden="true" />}
		</button>
	);
}

export interface PhoneSheetActionRowProps {
	icon: LucideIcon;
	label: string;
	onSelect: () => void;
	theme: Theme;
	/** Color for the icon. Defaults to the dim text color. */
	iconColor?: string;
	/** On/off state for a row that is a toggle rather than a one-shot action. */
	pressed?: boolean;
	testId?: string;
}

export function PhoneSheetActionRow({
	icon: Icon,
	label,
	onSelect,
	theme,
	iconColor,
	pressed,
	testId,
}: PhoneSheetActionRowProps) {
	return (
		<button
			type="button"
			onClick={onSelect}
			aria-pressed={pressed}
			className="flex w-full items-center gap-3 px-4 text-left border-b"
			style={{
				minHeight: PHONE_SHEET_ROW_HEIGHT,
				borderColor: theme.colors.border,
				color: theme.colors.textMain,
			}}
			data-testid={testId}
		>
			<Icon className="w-4 h-4 shrink-0" style={{ color: iconColor ?? theme.colors.textDim }} />
			<span className="truncate text-sm flex-1 min-w-0" title={label}>
				{label}
			</span>
		</button>
	);
}

export interface PhoneSheetSwitchRowProps {
	icon: LucideIcon;
	label: string;
	checked: boolean;
	onToggle: () => void;
	/** Tint for the icon and the On label while checked. */
	accent: string;
	theme: Theme;
	testId?: string;
}

export function PhoneSheetSwitchRow({
	icon: Icon,
	label,
	checked,
	onToggle,
	accent,
	theme,
	testId,
}: PhoneSheetSwitchRowProps) {
	const tint = checked ? accent : theme.colors.textDim;
	return (
		<button
			type="button"
			onClick={onToggle}
			className="flex w-full items-center gap-3 px-4 text-left border-b"
			style={{
				minHeight: PHONE_SHEET_ROW_HEIGHT,
				borderColor: theme.colors.border,
				color: theme.colors.textMain,
			}}
			role="switch"
			aria-checked={checked}
			data-testid={testId}
		>
			<Icon className="w-4 h-4 shrink-0" style={{ color: tint }} />
			<span className="truncate text-sm flex-1 min-w-0" title={label}>
				{label}
			</span>
			<span className="text-xs font-mono" style={{ color: tint }}>
				{checked ? 'On' : 'Off'}
			</span>
		</button>
	);
}

export interface PhoneSheetButton {
	icon: LucideIcon;
	/** Kept short: the label is one line, and the buttons share the sheet's header. */
	label: string;
	onSelect: () => void;
	testId?: string;
}

export function PhoneSheetButtonRow({
	buttons,
	theme,
}: {
	buttons: PhoneSheetButton[];
	theme: Theme;
}) {
	return (
		<div className="flex flex-1 min-w-0 gap-2">
			{buttons.map(({ icon: Icon, label, onSelect, testId }) => (
				<button
					key={label}
					type="button"
					onClick={onSelect}
					className="flex flex-1 min-w-0 items-center justify-center gap-2 px-2 rounded-lg border"
					style={{
						minHeight: PHONE_SHEET_OPTION_HEIGHT,
						borderColor: theme.colors.border,
						backgroundColor: theme.colors.bgActivity,
						color: theme.colors.textMain,
					}}
					data-testid={testId}
				>
					<Icon className="w-4 h-4 shrink-0" style={{ color: theme.colors.accent }} />
					<span className="text-sm truncate">{label}</span>
				</button>
			))}
		</div>
	);
}
