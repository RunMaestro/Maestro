/**
 * ContextTranslationReview - the two views of a context translation plan in Edit Agent.
 *
 * `TranslationPlanSummary` is the plan itself (counts, progress, every limitation), shown both
 * under the Harness picker when a provider switch opts into conversion and inside the review.
 * `ContextTranslationReview` is what a held message's Review Translation button opens: it says
 * which tab and messages wait on the translation, and why, above that summary. It replaces the
 * settings tabs while it is open, because accepting it translates the tab and nothing else.
 */

import type { ReactNode } from 'react';
import { ArrowRightLeft } from 'lucide-react';
import { getAgentDisplayName } from '../../../shared/agentMetadata';
import { formatCount } from '../../../shared/formatters';
import type { TranslationPlan } from '../../../shared/maestro-lib/translation/types';
import type { Theme } from '../../types';
import { Spinner } from '../ui/Spinner';
import { StatCardGrid } from '../widgets';
import { TranslationLimitationList } from '../TranslationLimitationList';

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
				<input
					type="checkbox"
					checked={projectResourcesIntoRepo}
					disabled={saving}
					onChange={(event) => onProjectResourcesIntoRepoChange(event.target.checked)}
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

export interface ContextTranslationReviewProps {
	theme: Theme;
	/** The held tab's display name. */
	tabName: string;
	/** How many of the tab's queued messages wait on this translation. */
	heldCount: number;
	/** Why the send was held, as the hold recorded it. */
	reason?: string;
	/** The provider the tab's context comes from, once the plan says. */
	source?: string;
	destination: string;
	/** The plan summary and any error, drawn under the explanation. */
	children: ReactNode;
}

/** The review a held message's Review Translation button opens. */
export function ContextTranslationReview({
	theme,
	tabName,
	heldCount,
	reason,
	source,
	destination,
	children,
}: ContextTranslationReviewProps): React.ReactElement {
	const destinationName = getAgentDisplayName(destination);
	const conversation = source ? `${getAgentDisplayName(source)} conversation` : 'conversation';
	const held =
		heldCount === 0
			? 'the tab can continue'
			: heldCount === 1
				? 'its held message can send'
				: `its ${formatCount(heldCount)} held messages can send`;
	const outcome =
		heldCount > 0
			? `Accepting translates the context and sends ${heldCount === 1 ? 'the message' : 'the messages'}.`
			: 'Accepting translates the context.';
	return (
		<section
			aria-label="Context translation review"
			data-testid="context-translation-review"
			className="p-3 rounded border text-xs space-y-3"
			style={{
				borderColor: theme.colors.accent + '60',
				backgroundColor: theme.colors.accent + '10',
				color: theme.colors.textMain,
			}}
		>
			<div className="flex items-start gap-2">
				<ArrowRightLeft
					className="w-4 h-4 mt-0.5 shrink-0"
					style={{ color: theme.colors.accent }}
					aria-hidden
				/>
				<div className="space-y-1">
					<h3 className="text-sm font-bold">Review context translation</h3>
					<p>
						The {conversation} in tab "{tabName}" must be carried over to {destinationName} before{' '}
						{held}. {outcome}
					</p>
				</div>
			</div>
			{reason && (
				<details>
					<summary className="cursor-pointer select-none" style={{ color: theme.colors.textDim }}>
						Why it was held
					</summary>
					<p className="mt-1 break-words select-text" style={{ color: theme.colors.textDim }}>
						{reason}
					</p>
				</details>
			)}
			{children}
		</section>
	);
}
