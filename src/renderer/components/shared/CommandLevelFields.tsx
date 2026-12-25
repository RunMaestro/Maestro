/**
 * CommandLevelFields - the model tier and effort a slash command runs at.
 *
 * Two pill bars, one per axis, in Maestro's `low | medium | high` vocabulary
 * plus `Agent` (the agent's own value). A level names no model: each provider
 * maps it through the agent's tier targets, the harness defaults, then the
 * built-in table (Settings > Models), so one command works on every provider.
 * Resolution lives in `shared/customCommandLevels.ts`; this only edits.
 *
 * Every axis is written explicitly (`default` for Agent), never left absent:
 * absent on a built-in command means Maestro's own level for it.
 */

import { SegmentedControl, type SegmentedOption } from '../ui';
import type { Theme } from '../../types';
import { TIER_LEVELS, type ModelTier } from '../../../shared/tierLevels';
import type { CommandLevel, CommandLevels } from '../../../shared/customCommandLevels';

const LEVEL_LABELS: Readonly<Record<ModelTier, string>> = {
	low: 'Low',
	medium: 'Medium',
	high: 'High',
};

const AGENT_LEVEL_LABEL = 'Agent';

/** How a level reads on its own, as a badge or a hint names it. */
export function commandLevelLabel(level: CommandLevel | undefined): string {
	return !level || level === 'default' ? AGENT_LEVEL_LABEL : LEVEL_LABELS[level];
}

function levelOptions(axis: 'tier' | 'effort'): SegmentedOption<CommandLevel>[] {
	return [
		{
			value: 'default',
			label: AGENT_LEVEL_LABEL,
			title:
				axis === 'tier' ? "Run on the agent's own model" : "Think at the agent's own effort level",
		},
		...TIER_LEVELS.map((level) => ({ value: level, label: LEVEL_LABELS[level] })),
	];
}

const TIER_OPTIONS = levelOptions('tier');
const EFFORT_OPTIONS = levelOptions('effort');

export interface CommandLevelFieldsProps {
	theme: Theme;
	value: CommandLevels;
	onChange: (value: CommandLevels) => void;
	/** Prefix for the two bars' test ids (`${testIdPrefix}-tier`, `-effort`). */
	testIdPrefix: string;
}

export function CommandLevelFields({
	theme,
	value,
	onChange,
	testIdPrefix,
}: CommandLevelFieldsProps) {
	return (
		<div className="space-y-2">
			<div className="grid grid-cols-2 gap-3">
				<div>
					<div className="block text-xs font-medium opacity-70 mb-1">Model tier</div>
					<SegmentedControl
						theme={theme}
						value={value.tier ?? 'default'}
						onChange={(tier) => onChange({ ...value, tier })}
						options={TIER_OPTIONS}
						ariaLabel="Model tier"
						testId={`${testIdPrefix}-tier`}
						stretch
					/>
				</div>
				<div>
					<div className="block text-xs font-medium opacity-70 mb-1">Effort</div>
					<SegmentedControl
						theme={theme}
						value={value.effort ?? 'default'}
						onChange={(effort) => onChange({ ...value, effort })}
						options={EFFORT_OPTIONS}
						ariaLabel="Effort"
						testId={`${testIdPrefix}-effort`}
						stretch
					/>
				</div>
			</div>
			<p className="text-2xs" style={{ color: theme.colors.textDim }}>
				Each level maps to a model and effort per provider, through the agent&apos;s tier targets
				and Settings &gt; Models. Agent keeps the agent&apos;s own setting.
			</p>
		</div>
	);
}
