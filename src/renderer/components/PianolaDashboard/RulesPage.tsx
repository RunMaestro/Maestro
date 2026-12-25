/**
 * The rules, drawn as the chain they are: tried from the top, first fit wins,
 * and whatever is left comes to the user.
 */

import { useMemo } from 'react';
import { ArrowDown, ArrowUp, Pencil, Plus, Trash2 } from 'lucide-react';
import { stripMarkdown } from '../../../shared/markdown';
import type { PianolaDecisionRecord } from '../../../shared/pianola/storage';
import type { PianolaRule } from '../../../shared/pianola/types';
import { formatRelativeTime } from '../../../shared/formatters';
import { openConfirmModal } from '../../stores/modalStore';
import { useSessionStore } from '../../stores/sessionStore';
import type { Theme } from '../../types';
import { ToggleSwitch } from '../ui/ToggleSwitch';
import { FailureNotice, Notice, PnlButton, Section } from './controls';
import {
	newRule,
	repeatedAsks,
	ruleFromAsk,
	ruleNames,
	ruleThen,
	ruleTitle,
	ruleWhen,
	ruleWhere,
} from './ruleText';
import { ProfileSuggestion, Suggestions } from './Suggestions';
import type { PianolaRulesState } from './usePianolaRules';

const REPEATED_SHOWN = 4;

export function RulesPage({
	theme,
	state,
	decisions,
	onEdit,
	onOpen,
}: {
	theme: Theme;
	state: PianolaRulesState;
	decisions: readonly PianolaDecisionRecord[];
	onEdit: (rule: PianolaRule, isNew: boolean) => void;
	onOpen: (agentId: string, tabId?: string) => void;
}) {
	const sessions = useSessionStore((store) => store.sessions);
	const groups = useSessionStore((store) => store.groups);
	const { rules, malformed, suggestions } = state;
	const names = useMemo(() => ruleNames(sessions, groups), [sessions, groups]);
	const repeated = useMemo(() => {
		const groupById = new Map(sessions.map((session) => [session.id, session.groupId ?? null]));
		// An ask with a suggestion waiting above does not need a second offer.
		const offered = (suggestions?.candidates ?? []).map(({ rule }) => ({ ...rule, enabled: true }));
		return repeatedAsks(decisions, [...rules, ...offered], (id) => groupById.get(id)).slice(
			0,
			REPEATED_SHOWN
		);
	}, [decisions, rules, sessions, suggestions]);
	const usage = useMemo(() => {
		const byRule = new Map<string, { count: number; last: string }>();
		for (const { decision, dryRun, timestamp } of decisions) {
			if (!decision.matchedRuleId || dryRun) continue;
			const seen = byRule.get(decision.matchedRuleId);
			byRule.set(decision.matchedRuleId, { count: (seen?.count ?? 0) + 1, last: timestamp });
		}
		return byRule;
	}, [decisions]);

	return (
		<>
			{state.error && (
				<FailureNotice
					what="The rules could not be loaded"
					error={state.error}
					action={<PnlButton onClick={() => void state.refresh()}>Try again</PnlButton>}
				/>
			)}
			{malformed && (
				<Notice
					tone="error"
					action={<PnlButton onClick={() => void state.refresh()}>Check again</PnlButton>}
				>
					The rules file on disk cannot be read, so no rule is active and every ask comes to you.
					Fix or remove maestro-pianola-rules.json, then check again.
				</Notice>
			)}

			{!malformed && (
				<Suggestions
					suggestions={suggestions}
					rules={rules}
					names={names}
					onReview={state.reviewSuggestion}
					onEditRule={(rule) => onEdit(rule, false)}
					onOpen={onOpen}
				/>
			)}

			{repeated.length > 0 && !malformed && (
				<Section title="You keep getting these">
					<ul className="pnl-rows">
						{repeated.map(({ record, count, lastAnswer }) => (
							<li key={record.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-2">
								<span className="min-w-0 flex-1 basis-64">
									<span className="block break-words">
										{stripMarkdown(record.classification.topic)}
									</span>
									<span className="pnl-meta">
										{count} times{lastAnswer ? `, last answered "${lastAnswer}"` : ''}
									</span>
								</span>
								<PnlButton
									onClick={() => onEdit(ruleFromAsk(record, lastAnswer ?? '', rules), true)}
								>
									Make a rule
								</PnlButton>
							</li>
						))}
					</ul>
				</Section>
			)}

			{!(state.error && rules.length === 0) && (
				<Section
					title="Rules"
					action={
						<PnlButton
							kind={rules.length === 0 ? 'primary' : undefined}
							disabled={malformed || !state.loaded}
							onClick={() => onEdit(newRule(rules), true)}
						>
							<Plus className="w-4 h-4" aria-hidden="true" /> New rule
						</PnlButton>
					}
				>
					{!malformed && (
						<p className="pnl-soft mb-3">
							{rules.length === 0
								? 'With no rules, Pianola never replies on its own. Write one when you notice you keep giving the same answer.'
								: 'Tried from the top. The first rule that fits decides.'}
						</p>
					)}
					<ol className="pnl-chain">
						{rules.map((rule, index) => {
							const used = usage.get(rule.id);
							const title = ruleTitle(rule);
							return (
								<li
									key={rule.id}
									data-does={rule.enabled ? rule.action : undefined}
									data-off={!rule.enabled || undefined}
								>
									<div className="pnl-rule">
										<div className="pnl-rule-text">
											{rule.description && !rule.id.startsWith('suggested:') && (
												<div className="font-medium">{rule.description}</div>
											)}
											<div>
												When {ruleWhere(rule, names)} {ruleWhen(rule)}, {ruleThen(rule)}
											</div>
											<div className="pnl-meta">
												{!rule.enabled && 'Off. '}
												{used
													? `Used ${used.count} ${used.count === 1 ? 'time' : 'times'}, last ${formatRelativeTime(used.last)}`
													: 'Not used yet'}
											</div>
										</div>
										<div className="pnl-rule-tools">
											<ToggleSwitch
												theme={theme}
												checked={rule.enabled}
												disabled={malformed}
												ariaLabel={`Rule on: ${title}`}
												onChange={(enabled) => void state.setRuleEnabled(rule.id, enabled)}
											/>
											<button
												type="button"
												className="pnl-icon ml-2"
												disabled={malformed || index === 0}
												aria-label={`Try earlier: ${title}`}
												title="Try earlier"
												onClick={() => void state.moveRule(rule.id, -1)}
											>
												<ArrowUp className="w-4 h-4" />
											</button>
											<button
												type="button"
												className="pnl-icon"
												disabled={malformed || index === rules.length - 1}
												aria-label={`Try later: ${title}`}
												title="Try later"
												onClick={() => void state.moveRule(rule.id, 1)}
											>
												<ArrowDown className="w-4 h-4" />
											</button>
											<button
												type="button"
												className="pnl-icon"
												disabled={malformed}
												aria-label={`Edit rule: ${title}`}
												title="Edit"
												onClick={() => onEdit(rule, false)}
											>
												<Pencil className="w-4 h-4" />
											</button>
											<button
												type="button"
												className="pnl-icon"
												disabled={malformed}
												aria-label={`Delete rule: ${title}`}
												title="Delete"
												onClick={() =>
													openConfirmModal(
														`Delete the rule "${title}"? Asks it answered will come to you again.`,
														() => void state.deleteRule(rule.id)
													)
												}
											>
												<Trash2 className="w-4 h-4" />
											</button>
										</div>
									</div>
								</li>
							);
						})}
						<li data-does="you">
							<div className="font-medium">Everything else comes to you</div>
							<div className="pnl-soft">
								High-risk asks, like deploying, pushing or deleting data, skip the rules and always
								end here.
							</div>
						</li>
					</ol>
				</Section>
			)}

			<ProfileSuggestion suggestions={suggestions} onApply={state.applyProfile} />
		</>
	);
}
