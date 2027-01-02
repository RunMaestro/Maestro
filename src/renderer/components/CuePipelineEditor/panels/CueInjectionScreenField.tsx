/**
 * CueInjectionScreenField - the prompt-injection screen on a Cue trigger:
 * whether a local classifier scores the untrusted text the trigger carries (a
 * comment, an issue body, a webhook payload) before a run starts, and the
 * score that blocks it.
 *
 * Drawn only under triggers that carry untrusted text (see
 * `cueEventCarriesUntrustedText`); on any other trigger there is nothing to
 * score. The CLI half is `maestro-cli cue screen`.
 *
 * Like the Gate, the screen is two halves: the setting on the subscription
 * and a classifier on this computer. The status line says whether one can
 * answer now and what happens to events until it can (see
 * `src/shared/cue/injection-screen.ts`).
 *
 * Controlled: the caller owns the value and folds it into the node's one
 * debounced config write.
 */

import { useEffect, useId, useMemo, useState } from 'react';
import { AlertTriangle, Check } from 'lucide-react';
import type { Theme } from '../../../types';
import { useSettingsStore } from '../../../stores/settingsStore';
import { useCueScreenStatus } from '../../../hooks/cue/useCueScreenStatus';
import { isCueOutsideEventType } from '../../../../shared/cue/outside-text';
import { describeCueScreenGap } from '../../../../shared/cue/screen-status';
import { resolveLocalModelAssignment } from '../../../../shared/local-models/tasks';
import {
	DEFAULT_CUE_INJECTION_THRESHOLD,
	cueInjectionThresholdProblem,
	type CueInjectionScreenMode,
	type CueInjectionScreenSetting,
} from '../../../../shared/cue/injection-screen';
import { CueSelect } from './CueSelect';
import { getInputStyle, getLabelStyle } from './triggers/triggerConfigStyles';

export interface CueInjectionScreenFieldProps {
	theme: Theme;
	/** The trigger's event: outside events are screened by default. */
	eventType: string;
	value: CueInjectionScreenSetting;
	onChange: (next: CueInjectionScreenSetting) => void;
}

function modeOptions(outside: boolean): { value: CueInjectionScreenMode; label: string }[] {
	return [
		{
			value: 'auto',
			label: outside
				? 'Automatic: screen every event'
				: 'Automatic: screen commands that use this text',
		},
		{ value: 'on', label: 'Always screen' },
		{ value: 'off', label: 'Never screen' },
	];
}

export function CueInjectionScreenField({
	theme,
	eventType,
	value,
	onChange,
}: CueInjectionScreenFieldProps) {
	const fieldId = useId();
	const screens = value.mode !== 'off';
	const threshold = value.threshold ?? DEFAULT_CUE_INJECTION_THRESHOLD;

	// The box holds what was typed. A half-typed number ("0.") is not a
	// threshold yet, so it stays local until it parses to one that can be saved.
	const [thresholdText, setThresholdText] = useState(String(threshold));
	useEffect(() => {
		setThresholdText((text) => (Number(text) === threshold ? text : String(threshold)));
	}, [threshold]);

	const assignments = useSettingsStore((s) => s.localModelAssignments);
	// Everything the verdict depends on that the renderer can see, so a model
	// assigned while the editor is open is picked up without reopening it.
	const revision = useMemo(
		() => JSON.stringify(resolveLocalModelAssignment(assignments, 'injection-screen')),
		[assignments]
	);
	const { status, error } = useCueScreenStatus(revision);
	const injection = status?.injection;
	const outside = isCueOutsideEventType(eventType);

	const labelStyle = getLabelStyle(theme);
	const inputStyle = getInputStyle(theme);
	const noteStyle: React.CSSProperties = { fontSize: 11, lineHeight: 1.4 };

	return (
		<div
			style={{ display: 'flex', flexDirection: 'column', gap: 6 }}
			data-testid="cue-injection-screen-field"
		>
			<label htmlFor={`${fieldId}-mode`} style={{ ...labelStyle, marginBottom: 0 }}>
				Prompt-injection screen
			</label>
			<CueSelect
				id={`${fieldId}-mode`}
				value={value.mode}
				options={modeOptions(outside)}
				onChange={(next) => onChange({ ...value, mode: next as CueInjectionScreenMode })}
				theme={theme}
			/>
			<div style={{ ...noteStyle, color: theme.colors.textDim }}>
				This trigger carries text other people wrote. Classifiers on this computer score it before a
				run starts, and a score at or above the threshold blocks the run. A blocked event waits in
				Cue &gt; Safety, where you allow it once or dismiss it. A clean score does not make text
				safe to put in a shell command.
			</div>

			{screens && (
				<label htmlFor={`${fieldId}-threshold`} style={{ ...labelStyle, marginBottom: 0 }}>
					Block at a score of
					<input
						id={`${fieldId}-threshold`}
						type="number"
						min={0.01}
						max={1}
						step={0.05}
						value={thresholdText}
						onChange={(e) => {
							setThresholdText(e.target.value);
							const parsed = Number(e.target.value);
							if (e.target.value !== '' && cueInjectionThresholdProblem(parsed) === null) {
								onChange({ ...value, threshold: parsed });
							}
						}}
						style={inputStyle}
						data-testid="cue-injection-threshold"
					/>
				</label>
			)}

			{screens && injection?.state === 'ready' && (
				<div
					className="flex items-start gap-1.5"
					style={{ ...noteStyle, color: theme.colors.textDim }}
					data-testid="cue-injection-screen-ready"
				>
					<Check className="w-3.5 h-3.5 shrink-0" style={{ color: theme.colors.success }} />
					<span>{injection.detail}</span>
				</div>
			)}

			{screens && injection && injection.state !== 'ready' && (
				<div
					className="flex items-start gap-1.5 select-text"
					style={{ ...noteStyle, color: theme.colors.warning }}
					data-testid="cue-injection-screen-not-ready"
				>
					<AlertTriangle className="w-3.5 h-3.5 shrink-0" />
					<span>
						{injection.detail}
						{injection.suggestedAction ? ` ${injection.suggestedAction}` : ''}{' '}
						{describeCueScreenGap(value.mode, injection.state, outside)}
					</span>
				</div>
			)}

			{screens && error && (
				<div className="select-text" style={{ ...noteStyle, color: theme.colors.error }}>
					Could not read the screen status: {error}
				</div>
			)}
		</div>
	);
}
