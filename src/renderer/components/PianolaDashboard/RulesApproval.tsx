/** Planned tasks that wait because the rules changed: what changed, what waits, one approval. */

import { useId, useState } from 'react';
import { ListChecks } from 'lucide-react';
import type { PianolaBriefWaiting } from '../../../shared/pianola/pianola-programs';
import type { PianolaRule } from '../../../shared/pianola/types';
import { useSessionStore } from '../../stores/sessionStore';
import { Kind, Notice, PnlButton } from './controls';
import { ruleChanges, ruleNames, ruleThen, ruleWhen, ruleWhere, type RuleNames } from './ruleText';
import type { PianolaSupervisorState } from './usePianolaSupervisor';
import { explainWatchRefusal } from './watch';

const TASKS_SHOWN = 5;

const sentence = (rule: PianolaRule, names: RuleNames): string =>
	`${rule.enabled ? '' : 'Switched off: '}When ${ruleWhere(rule, names)} ${ruleWhen(rule)}, ${ruleThen(rule)}`;

export function RulesApproval({
	supervisor,
	held,
	rules,
	waiting,
}: {
	supervisor: PianolaSupervisorState;
	/** Lists that need the new approval. */
	held: readonly string[];
	rules: readonly PianolaRule[];
	waiting: readonly PianolaBriefWaiting[];
}) {
	const sessions = useSessionStore((state) => state.sessions);
	const groups = useSessionStore((state) => state.groups);
	const names = ruleNames(sessions, groups);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const titleId = useId();
	const approved = held.map((id) => supervisor.approvedRules[id]).find(Boolean);
	const changes = approved ? ruleChanges(approved, rules) : null;

	const approve = async (): Promise<void> => {
		setBusy(true);
		setError(null);
		for (const id of held) {
			const list = supervisor.targets.find((target) => target.id === id);
			const refused = list && (await supervisor.saveScope(list));
			if (refused) setError(explainWatchRefusal(refused.reason));
		}
		setBusy(false);
	};

	return (
		<article className="pnl-card" aria-labelledby={titleId}>
			<div className="pnl-card-head">
				<Kind tone="warn" icon={ListChecks}>
					Approval
				</Kind>
				<strong id={titleId}>Your rules changed</strong>
			</div>
			<p>
				{waiting.length === 1 ? 'One planned task waits' : `${waiting.length} planned tasks wait`}{' '}
				until you approve the new rules for {waiting.length === 1 ? 'it' : 'them'}. Questions
				already follow the new rules.
			</p>
			<div className="pnl-two mt-3">
				<div>
					<div className="pnl-label">{changes ? 'What changed' : 'Rules they would use'}</div>
					{!changes && (
						<p className="pnl-meta">
							No copy of the rules you approved before was kept, so the difference cannot be shown.
						</p>
					)}
					<ul className="pnl-changes">
						{changes
							? changes.map(({ kind, rule, before }) => {
									const switched =
										!!before &&
										before.enabled !== rule.enabled &&
										sentence({ ...before, enabled: rule.enabled }, names) === sentence(rule, names);
									return (
										<li key={rule.id}>
											{kind === 'changed' &&
											before &&
											sentence(before, names) === sentence(rule, names) ? (
												<>{sentence(rule, names)} (moved or renamed)</>
											) : (
												<>
													{kind !== 'added' && !switched && (
														<del>{sentence(before ?? rule, names)}</del>
													)}
													{kind !== 'removed' && (
														<ins data-switched={switched || undefined}>{sentence(rule, names)}</ins>
													)}
												</>
											)}
										</li>
									);
								})
							: rules.map((rule) => <li key={rule.id}>{sentence(rule, names)}</li>)}
						{!changes && rules.length === 0 && <li>None. Every question comes to you.</li>}
					</ul>
				</div>
				<div>
					<div className="pnl-label">What waits</div>
					<ul className="pnl-changes">
						{waiting.slice(0, TASKS_SHOWN).map((task) => (
							<li key={`${task.planId}:${task.taskId}`}>
								{task.taskTitle} <span className="pnl-meta">({task.planTitle})</span>
							</li>
						))}
						{waiting.length > TASKS_SHOWN && <li>and {waiting.length - TASKS_SHOWN} more</li>}
					</ul>
				</div>
			</div>
			{error && (
				<div className="mt-3">
					<Notice tone="error">Not approved. {error}</Notice>
				</div>
			)}
			<div className="pnl-actions mt-3">
				{supervisor.canConfigure ? (
					<PnlButton kind="primary" disabled={busy} onClick={() => void approve()}>
						{busy ? 'Approving' : 'Approve for these tasks'}
					</PnlButton>
				) : (
					<span className="pnl-soft">Approve them in the desktop app.</span>
				)}
			</div>
		</article>
	);
}
