/**
 * The two marks a Codex model picker draws for Daybreak: the On/Off row above
 * the list, and what each model does under it. Shared by the composer menu, the
 * phone sheet, the queued-message editor, the Model & Effort modal and the
 * agent settings panel, so a model never reads differently between them.
 */

import type { ReactNode } from 'react';
import type { Theme } from '../../types';
import {
	codexModelSupportsDaybreak,
	type CodexDaybreakControl,
} from '../../../shared/codexCyberAccess';
import { MiniBadge } from '../ui/MiniBadge';
import { ToggleSwitch } from '../ui/ToggleSwitch';

interface DaybreakSwitchRowProps {
	theme: Theme;
	on: boolean;
	/** From `useDaybreakSwitch`. */
	onToggle: () => void;
	/** Why the switch stayed off, from `useDaybreakSwitch`. */
	refusal: string | null;
	/** Key hint drawn beside the label, on a surface the keyboard drives. */
	hint?: ReactNode;
	className?: string;
}

export function DaybreakSwitchRow({
	theme,
	on,
	onToggle,
	refusal,
	hint,
	className = '',
}: DaybreakSwitchRowProps) {
	return (
		<div
			className={className}
			style={{ borderColor: theme.colors.border }}
			data-testid="daybreak-switch-row"
		>
			<div className="flex items-center gap-2">
				<span className="text-xs" style={{ color: theme.colors.textMain }}>
					Daybreak
				</span>
				{hint}
				<span className="ml-auto text-2xs" style={{ color: theme.colors.textDim }}>
					{on ? 'On' : 'Off'}
				</span>
				<ToggleSwitch
					checked={on}
					onChange={onToggle}
					theme={theme}
					size="sm"
					ariaLabel="Daybreak"
					title="Codex Cyber Access: Daybreak reduces refusals for authorized security work"
				/>
			</div>
			{refusal && (
				// w-0 + min-w-full: the text wraps to the row's width instead of setting it.
				<p
					role="status"
					className="mt-1.5 w-0 min-w-full whitespace-normal text-2xs"
					style={{ color: theme.colors.warning }}
					data-testid="daybreak-refusal"
				>
					{refusal}
				</p>
			)}
		</div>
	);
}

function turnsDaybreakOff(control: CodexDaybreakControl | null | undefined, model: string) {
	return !!control?.on && codexModelSupportsDaybreak(control, model) === false;
}

/**
 * The opacity of a model's name in a picker: dimmed when picking it would turn
 * Daybreak off. The name only, so the text saying so stays readable.
 */
export function daybreakNameOpacity(
	control: CodexDaybreakControl | null | undefined,
	model: string
): number | undefined {
	return turnsDaybreakOff(control, model) ? 0.6 : undefined;
}

/** "Daybreak" on a model that supports it, "turns Daybreak off" on one that would. */
export function DaybreakModelMark({
	theme,
	control,
	model,
}: {
	theme: Theme;
	control: CodexDaybreakControl | null | undefined;
	model: string;
}) {
	if (!control) return null;
	if (codexModelSupportsDaybreak(control, model))
		return <MiniBadge label="Daybreak" theme={theme} />;
	if (!turnsDaybreakOff(control, model)) return null;
	return (
		<span className="shrink-0 font-sans text-2xs" style={{ color: theme.colors.textDim }}>
			turns Daybreak off
		</span>
	);
}
