/**
 * The rules, drawn as the chain they are: tried from the top, first fit wins, then
 * the judge if there is one, and whatever is left comes to the user.
 */

import { useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, Pencil, Plus, Trash2 } from 'lucide-react';
import { stripMarkdown } from '../../../shared/markdown';
import type { PianolaDecisionRecord } from '../../../shared/pianola/storage';
import type { PianolaRule } from '../../../shared/pianola/types';
import { useSessionStore } from '../../stores/sessionStore';
import type { Theme } from '../../types';
import { ToggleSwitch } from '../ui/ToggleSwitch';
import { ConfirmDialog, FailureNotice, Notice, PnlButton, Section } from './controls';
import { JudgeStep } from './JudgeStep';
import {
	describeUsage,
	newRule,
	repeatedAsks,
	ruleNames,
	ruleThen,
	ruleTitle,
	ruleUsage,
	ruleWhen,
	ruleWhere,
} from './ruleText';
import { ProfileSuggestion, Suggestions } from './Suggestions';
import type { StoppedChat } from './needs';
import type { PianolaRulesState } from './usePianolaRules';
import type { PianolaSupervisorState } from './usePianolaSupervisor';

const REPEATED_SHOWN = 4;

export function RulesPage({
	theme,
	state,
	supervisor,
	judgeName,
	judgeDown,
	driving,
	onlyWatching,
	explained,
	decisions,
	onEdit,
	onMakeRule,
	onUndelivered,
	onOpen,
}: {
	theme: Theme;
	state: PianolaRulesState;
	supervisor: PianolaSupervisorState;
	judgeName: string;
	judgeDown?: StoppedChat;
	/** The instructions above decide. Rules are the exception then, and nobody judges. */
	driving: boolean;
	/** Nothing answers, so what stands below only holds once Pianola may send again. */
	onlyWatching: boolean;
	/** A notice above already names what keeps the rules from loading. */
	explained: boolean;
	decisions: readonly PianolaDecisionRecord[];
	onEdit: (rule: PianolaRule, isNew: boolean) => void;
	onMakeRule: (record: PianolaDecisionRecord, answer: string) => void;
	/** Show the replies that never arrived. */
	onUndelivered: () => void;
	onOpen: (agentId: string, tabId?: string) => void;
}) {
	const sessions = useSessionStore((store) => store.sessions);
	const groups = useSessionStore((store) => store.groups);
	const { rules, malformed, suggestions } = state;
	const names = useMemo(() => ruleNames(sessions, groups), [sessions, groups]);
	const repeated = useMemo(() => {
		const groupById = new Map(sessions.map((session) => [session.id, session.groupId ?? null]));
		// A question with a suggestion waiting above does not need a second offer.
		const offered = (suggestions?.candidates ?? []).map(({ rule }) => ({ ...rule, enabled: true }));
		return repeatedAsks(decisions, [...rules, ...offered], (id) => groupById.get(id)).slice(
			0,
			REPEATED_SHOWN
		);
	}, [decisions, rules, sessions, suggestions]);
	const usage = useMemo(() => ruleUsage(decisions), [decisions]);
	const [deleting, setDeleting] = useState<PianolaRule | null>(null);

	return (
		<>
			{onlyWatching && (
				<Notice tone="accent-color">
					Pianola only watches. No rule and no judge answers until you let it keep your agents
					moving.
				</Notice>
			)}
			{state.error && !explained && (
				<FailureNotice
					what="The rules could not be loaded"
					error={state.error}
					action={<PnlButton onClick={() => void state.refresh()}>Try again</PnlButton>}
				/>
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

			{repeated.length > 0 && !malformed && !driving && (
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
								<PnlButton onClick={() => onMakeRule(record, lastAnswer ?? '')}>
									Make a rule
								</PnlButton>
							</li>
						))}
					</ul>
				</Section>
			)}

			{!(state.error && rules.length === 0) && (
				<Section
					title={driving ? 'Exact rules' : 'Rules'}
					action={
						<PnlButton
							kind={rules.length === 0 && !driving ? 'primary' : undefined}
							disabled={malformed || !state.loaded}
							onClick={() => onEdit(newRule(rules), true)}
						>
							<Plus className="w-4 h-4" aria-hidden="true" /> New rule
						</PnlButton>
					}
				>
					<p className="pnl-soft mb-3">
						{malformed
							? 'They are not shown, because their file cannot be read.'
							: driving
								? 'The same answer to the same question, before the instructions are read. Most people need none.'
								: rules.length === 0
									? 'You have none yet. Write one when you notice you keep giving the same answer.'
									: 'Tried from the top. The first rule that fits decides.'}{' '}
						{!driving &&
							'High-risk questions, like deploying, pushing or deleting data, skip all of this and always come to you.'}
					</p>
					<ol className="pnl-chain" hidden={driving && rules.length === 0}>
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
												{describeUsage(used)}
												{!!used?.undelivered && (
													<button
														type="button"
														className="pnl-link pnl-aside"
														onClick={onUndelivered}
													>
														See what was not delivered
													</button>
												)}
											</div>
										</div>
										<div className="pnl-rule-tools">
											<ToggleSwitch
												theme={theme}
												checked={rule.enabled}
												ariaLabel={`Rule on: ${title}`}
												onChange={(enabled) => void state.setRuleEnabled(rule.id, enabled)}
											/>
											<button
												type="button"
												className="pnl-icon ml-2"
												disabled={index === 0}
												aria-label={`Try earlier: ${title}`}
												title="Try earlier"
												onClick={() => void state.moveRule(rule.id, -1)}
											>
												<ArrowUp className="w-4 h-4" />
											</button>
											<button
												type="button"
												className="pnl-icon"
												disabled={index === rules.length - 1}
												aria-label={`Try later: ${title}`}
												title="Try later"
												onClick={() => void state.moveRule(rule.id, 1)}
											>
												<ArrowDown className="w-4 h-4" />
											</button>
											<button
												type="button"
												className="pnl-icon"
												aria-label={`Edit rule: ${title}`}
												title="Edit"
												onClick={() => onEdit(rule, false)}
											>
												<Pencil className="w-4 h-4" />
											</button>
											<button
												type="button"
												className="pnl-icon"
												aria-label={`Delete rule: ${title}`}
												title="Delete"
												onClick={() => setDeleting(rule)}
											>
												<Trash2 className="w-4 h-4" />
											</button>
										</div>
									</div>
								</li>
							);
						})}
						{driving ? (
							<li data-does="auto_answer">
								<div className="font-medium">Everything else goes by your instructions</div>
							</li>
						) : (
							<>
								<JudgeStep
									theme={theme}
									supervisor={supervisor}
									judgeName={judgeName}
									down={judgeDown}
								/>
								<li data-does="you">
									<div className="font-medium">Everything else comes to you</div>
								</li>
							</>
						)}
					</ol>
				</Section>
			)}

			{!driving && (
				<ProfileSuggestion
					suggestions={suggestions}
					judging={supervisor.judge.allowed}
					onApply={async (text) => {
						const saved = await state.applyProfile(text);
						supervisor.refresh();
						return saved;
					}}
				/>
			)}
			{deleting && (
				<ConfirmDialog
					theme={theme}
					title="Delete this rule?"
					confirm="Delete rule"
					onConfirm={() => void state.deleteRule(deleting.id)}
					onClose={() => setDeleting(null)}
				>
					{`"${ruleTitle(deleting)}" is removed for good. The questions it handled go to the next step: another rule that fits, the judge if one is in use, or you. To keep it for later, switch it off instead.`}
				</ConfirmDialog>
			)}
		</>
	);
}
