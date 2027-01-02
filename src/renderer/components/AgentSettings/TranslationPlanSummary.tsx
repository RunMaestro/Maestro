/**
 * TranslationPlanSummary - a context translation plan (counts, progress, every limitation), shown
 * under the Harness picker in Edit Agent when a provider switch opts into conversion.
 */

import { formatCount } from '../../../shared/formatters';
import type { TranslationPlan } from '../../../shared/maestro-lib/translation/types';
import type { Theme } from '../../types';
import { Spinner } from '../ui/Spinner';
import { StatCardGrid } from '../widgets';
import { TranslationLimitationList } from '../TranslationLimitationList';
import { Checkbox } from '../ui/Checkbox';

export interface TranslationPlanSummaryProps {
	theme: Theme;
	plan: TranslationPlan | null;
	loading: boolean;
	saving: boolean;
	/** What is running right now (reading, translating, waiting), or null when idle. */
	activity: string | null;
	/** The line shown when nothing is running: ready, blocked, or deferred. */
	status: string;
	projectResourcesIntoRepo: boolean;
	onProjectResourcesIntoRepoChange: (value: boolean) => void;
}

/** A translation plan: what it carries, where it stands, and every limitation it declares. */
export function TranslationPlanSummary({
	theme,
	plan,
	loading,
	saving,
	activity,
	status,
	projectResourcesIntoRepo,
	onProjectResourcesIntoRepoChange,
}: TranslationPlanSummaryProps): React.ReactElement {
	const ready = !!plan && !loading;
	return (
		<>
			<label className="flex items-center gap-2">
				<Checkbox
					theme={theme}
					checked={projectResourcesIntoRepo}
					disabled={saving}
					onChange={onProjectResourcesIntoRepoChange}
				/>
				Also install skills and subagents into the project (git-excluded)
			</label>
			{ready && (
				<StatCardGrid
					theme={theme}
					minColumnWidth={120}
					cards={[
						{ label: 'Sessions', value: plan.tabs.length },
						{
							label: plan.counts.messages === undefined ? 'Records' : 'Messages',
							value: plan.counts.messages ?? plan.counts.records,
							displayValue: formatCount(plan.counts.messages ?? plan.counts.records),
						},
						{ label: 'On next use', value: plan.deferredTabs?.length ?? 0 },
					]}
				/>
			)}
			<div role="status" aria-live="polite" className="flex items-center gap-2">
				{activity && <Spinner size={14} color={theme.colors.accent} decorative />}
				<span>{activity ?? status}</span>
			</div>
			{ready && (
				<TranslationLimitationList
					limitations={plan.limitations}
					theme={theme}
					titles={{ warning: 'Warnings to accept' }}
				/>
			)}
		</>
	);
}
