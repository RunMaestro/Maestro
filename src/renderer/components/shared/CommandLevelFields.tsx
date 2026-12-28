/**
 * CommandLevelFields - the model tier and effort a slash command runs at.
 *
 * Two pill bars, one per axis, in Maestro's `low | medium | high` vocabulary
 * plus `Agent` (the agent's own value). A level names no model: each provider
 * maps it through the agent's tier targets, the harness defaults, then the
 * built-in table (Settings > Models), so one command works on every provider.
 * Resolution lives in `shared/customCommandLevels.ts`; this only edits, and
 * `CommandLevelPills` below is the read-only form a list row shows.
 *
 * Every axis is written explicitly (`default` for Agent), never left absent:
 * absent on a built-in command means Maestro's own level for it.
 */

import { Gauge, Sparkles } from 'lucide-react';
import { SegmentedControl, type SegmentedOption } from '../ui';
import { turnPillStyles } from '../ui/TurnSettingPills';
import type { Theme } from '../../types';
import { TIER_LEVELS, type ModelTier } from '../../../shared/tierLevels';
import type { CommandLevel, CommandLevels } from '../../../shared/customCommandLevels';

const LEVEL_LABELS: Readonly<Record<ModelTier, string>> = {
	low: 'Low',
	medium: 'Medium',
	high: 'High',
};

const AGENT_LEVEL_LABEL = 'Agent';

/** How a level reads on its own. */
function commandLevelLabel(level: CommandLevel | undefined): string {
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

/** The two axes as pills: the composer's icon and color role for model and effort. */
const LEVEL_PILLS = [
	{ axis: 'tier', name: 'Tier', title: 'Model tier', Icon: Sparkles, role: 'accent' },
	{ axis: 'effort', name: 'Effort', title: 'Effort', Icon: Gauge, role: 'warning' },
] as const;

export interface CommandLevelPillsProps {
	theme: Theme;
	/** The levels the command runs at, already resolved by `effectiveCommandLevels`. */
	levels: CommandLevels;
	/** Prefix for the two pills' test ids (`${testIdPrefix}-tier`, `-effort`). */
	testIdPrefix: string;
}

/**
 * The tier and effort a command runs at, for a list row. Both axes always show.
 * A set level is tinted; Agent is dim text with no fill, so set levels stand
 * out when the list is scanned. A phone drops the axis names and keeps the
 * icons, which leaves the command name room to show.
 */
export function CommandLevelPills({ theme, levels, testIdPrefix }: CommandLevelPillsProps) {
	const styles = turnPillStyles(theme.colors);
	return (
		<>
			{LEVEL_PILLS.map(({ axis, name, title, Icon, role }) => {
				const level = levels[axis];
				const isSet = !!level && level !== 'default';
				return (
					<span
						key={axis}
						className="flex items-center gap-1 px-1.5 py-0.5 rounded text-2xs font-medium shrink-0 whitespace-nowrap"
						style={isSet ? styles[role] : { color: theme.colors.textDim }}
						title={`${title}: ${isSet ? commandLevelLabel(level) : "the agent's own setting"}`}
						data-testid={`${testIdPrefix}-${axis}`}
					>
						<Icon className="w-2.5 h-2.5 shrink-0" />
						<span className="hidden sm:inline">{name}</span> {commandLevelLabel(level)}
					</span>
				);
			})}
		</>
	);
}
