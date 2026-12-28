/**
 * Pianola in an agent's settings: one switch to keep this agent moving, and what the person
 * says about this agent alone. Saved with the rest of the form (`saveAgentPianola`).
 */

import { useEffect, useRef } from 'react';
import { MAX_INSTRUCTION_CHARS } from '../../../shared/pianola/turn/instructions';
import type { AgentPianola } from '../../services/pianolaAgentSwitch';
import type { Theme } from '../../types';
import { ToggleSwitch } from '../ui/ToggleSwitch';
import { NudgeMessageField } from './NudgeMessageField';

export interface PianolaFieldProps {
	theme: Theme;
	/** Null until it is known what Pianola does with this agent. */
	value: AgentPianola | null;
	onChange: (value: AgentPianola) => void;
	/** Why the last save did not reach Pianola. */
	error?: string;
}

export function PianolaField({ theme, value, onChange, error }: PianolaFieldProps) {
	const alert = useRef<HTMLParagraphElement>(null);
	useEffect(() => {
		if (error) alert.current?.scrollIntoView({ block: 'center' });
	}, [error]);
	return (
		<div className="space-y-3" data-testid="pianola-field">
			<div>
				<div className="flex items-center justify-between gap-3 mb-2">
					<div
						className="text-xs font-bold opacity-70 uppercase"
						style={{ color: theme.colors.textMain }}
					>
						Pianola
					</div>
					<ToggleSwitch
						theme={theme}
						checked={!!value?.on}
						disabled={!value}
						ariaLabel="Keep this agent moving"
						onChange={(on) => value && onChange({ ...value, on })}
					/>
				</div>
				<p className="text-xs opacity-50">
					Keeps this agent moving until its work is done: it answers what your words settle and
					sends the agent on. It asks you only before a step that they do not cover and that cannot
					be undone.
				</p>
			</div>
			{value?.on && (
				<NudgeMessageField
					theme={theme}
					value={value.words}
					onChange={(words) => onChange({ ...value, words })}
					maxLength={MAX_INSTRUCTION_CHARS}
					label="Only for this agent"
					description="Added to your instructions for all of Maestro. Where they disagree, these win."
					placeholder="Merge pull requests when the checks pass. Leave prices to me."
					sizeKey="pianola-agent-words"
				/>
			)}
			{error && (
				<p ref={alert} role="alert" className="text-xs" style={{ color: theme.colors.error }}>
					{error}
				</p>
			)}
		</div>
	);
}
