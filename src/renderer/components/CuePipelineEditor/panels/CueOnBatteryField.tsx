/**
 * CueOnBatteryField - whether a Cue trigger waits for power while this computer
 * runs on battery: follow the Save battery setting, always run, or always wait.
 *
 * Drawn only for events that can wait (see `cueEventCanHoldOnBattery`). The CLI
 * half is `maestro-cli cue battery`.
 *
 * Controlled: `null` is "follow the setting", which is no key in cue.yaml.
 */

import { useId } from 'react';
import type { Theme } from '../../../types';
import type { CueOnBattery } from '../../../../shared/cue/battery-hold';
import { CueSelect } from './CueSelect';
import { getLabelStyle } from './triggers/triggerConfigStyles';

const FOLLOW = 'auto';

const optionsFor = (
	followLabel: string
): { value: CueOnBattery | typeof FOLLOW; label: string }[] => [
	{ value: FOLLOW, label: followLabel },
	{ value: 'run', label: 'Run on battery' },
	{ value: 'hold', label: 'Wait for power' },
];

const FULL_OPTIONS = optionsFor('Follow the Save battery setting');
/** For a table row, where the full sentence does not fit. */
const COMPACT_OPTIONS = optionsFor('Follow setting');

export interface CueOnBatterySelectProps {
	theme: Theme;
	value: CueOnBattery | null;
	onChange: (next: CueOnBattery | null) => void;
	compact?: boolean;
	disabled?: boolean;
	id?: string;
	'aria-label'?: string;
}

/** The choice on its own: the field below, and each row of the Battery tab. */
export function CueOnBatterySelect({
	value,
	onChange,
	compact = false,
	...rest
}: CueOnBatterySelectProps) {
	return (
		<CueSelect
			{...rest}
			value={value ?? FOLLOW}
			options={compact ? COMPACT_OPTIONS : FULL_OPTIONS}
			onChange={(next) => onChange(next === FOLLOW ? null : (next as CueOnBattery))}
		/>
	);
}

export interface CueOnBatteryFieldProps {
	theme: Theme;
	value: CueOnBattery | null;
	onChange: (next: CueOnBattery | null) => void;
	/** `panel` matches the trigger panel's compact fields, `form` the Scheduled Task form's. */
	variant?: 'panel' | 'form';
}

export function CueOnBatteryField({
	theme,
	value,
	onChange,
	variant = 'panel',
}: CueOnBatteryFieldProps) {
	const fieldId = useId();
	const isForm = variant === 'form';
	return (
		<div
			style={{ display: 'flex', flexDirection: 'column', gap: 6 }}
			data-testid="cue-on-battery-field"
		>
			<label
				htmlFor={fieldId}
				style={{
					...getLabelStyle(theme),
					marginBottom: 0,
					...(isForm ? { fontSize: 12 } : {}),
				}}
			>
				On battery
			</label>
			<CueOnBatterySelect id={fieldId} value={value} onChange={onChange} theme={theme} />
			<div style={{ fontSize: isForm ? 12 : 11, lineHeight: 1.4, color: theme.colors.textDim }}>
				Work that waits starts when power returns. Runs you start yourself never wait.
			</div>
		</div>
	);
}
