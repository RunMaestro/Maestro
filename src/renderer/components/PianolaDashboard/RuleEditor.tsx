/**
 * Write or change one rule. The form reads as a sentence, and the lower half
 * says what the rule will and will not do, replaying questions that already happened.
 */

import { useMemo, useState } from 'react';
import { stripMarkdown } from '../../../shared/markdown';
import type { PianolaDecisionRecord } from '../../../shared/pianola/storage';
import { offeredAnswers } from '../../../shared/pianola/pianola-awaiting-detector';
import { matchHasNarrowingPredicate } from '../../../shared/pianola/pianola-policy';
import type { PianolaRule, PianolaSignalKind } from '../../../shared/pianola/types';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import { useSessionStore } from '../../stores/sessionStore';
import type { Theme } from '../../types';
import { Modal } from '../ui/Modal';
import { SegmentedControl } from '../ui/SegmentedControl';
import { Dot, PnlButton } from './controls';
import { choicesFor } from './needs';
import {
	previewRule,
	ruleNames,
	ruleThen,
	ruleWhen,
	ruleWhere,
	ruleWillNot,
	type RulePreviewRow,
} from './ruleText';
import { pickableAgents } from './watch';

const PREVIEW_ROWS = 5;

/** Scope and its id travel as one select value. */
const whereValue = (rule: PianolaRule): string =>
	rule.scope === 'global' ? 'global' : `${rule.scope}:${rule.scopeId ?? ''}`;

function PreviewList({
	title,
	rows,
	tone,
}: {
	title: string;
	rows: RulePreviewRow[];
	tone: 'on' | 'warn' | 'off';
}) {
	if (rows.length === 0) return null;
	return (
		<div className="mt-3">
			<div className="font-medium">{title}</div>
			<ul className="pnl-rows">
				{rows.slice(0, PREVIEW_ROWS).map((row) => (
					<li key={row.record.id} className="flex items-baseline gap-2 py-1.5">
						<Dot tone={tone} />
						<span className="min-w-0 flex-1 break-words">
							{stripMarkdown(row.record.classification.topic)}
						</span>
						<span className="pnl-meta shrink-0">
							{[row.note, row.count > 1 ? `${row.count} times` : ''].filter(Boolean).join(', ')}
						</span>
					</li>
				))}
			</ul>
			{rows.length > PREVIEW_ROWS && (
				<p className="pnl-meta">and {rows.length - PREVIEW_ROWS} more</p>
			)}
		</div>
	);
}

export function RuleEditor({
	theme,
	rule: initial,
	isNew,
	source,
	rules,
	decisions,
	onSave,
	onClose,
}: {
	theme: Theme;
	rule: PianolaRule;
	isNew: boolean;
	/** The question a new rule starts from. */
	source?: PianolaDecisionRecord;
	/** Every saved rule, to show when an earlier one gets there first. */
	rules: readonly PianolaRule[];
	decisions: readonly PianolaDecisionRecord[];
	/** Resolves to whether it was saved; the dialog stays open when it was not. */
	onSave: (rule: PianolaRule) => Promise<boolean>;
	onClose: () => void;
}) {
	const sessions = useSessionStore((state) => state.sessions);
	const groups = useSessionStore((state) => state.groups);
	const [rule, setRule] = useState(initial);
	// One phrase per line: a comma is part of plenty of questions.
	const [phrases, setPhrases] = useState((initial.match.topicIncludes ?? []).join('\n'));
	const [anyAsk, setAnyAsk] = useState(!isNew && !initial.match.topicIncludes?.length);
	const [saving, setSaving] = useState(false);

	const draft = useMemo((): PianolaRule => {
		const { topicIncludes: _words, ...match } = rule.match;
		const words = phrases
			.split('\n')
			.map((line) => line.trim())
			.filter(Boolean);
		const next: PianolaRule = {
			...rule,
			match:
				match.exactQuestion || anyAsk || words.length === 0
					? match
					: { ...match, topicIncludes: words },
			answer: rule.action === 'auto_answer' ? rule.answer?.trim() : undefined,
			description: rule.description?.trim() || undefined,
		};
		if (next.answer === undefined) delete next.answer;
		if (next.description === undefined) delete next.description;
		if (next.scope === 'global') delete next.scopeId;
		return next;
	}, [rule, phrases, anyAsk]);

	const names = useMemo(() => ruleNames(sessions, groups), [sessions, groups]);
	const groupOf = useMemo(() => {
		const byId = new Map(sessions.map((session) => [session.id, session.groupId ?? null]));
		return (id: string) => byId.get(id);
	}, [sessions]);
	const preview = useMemo(
		// A reply still to be written must not make the rule look like it fits nothing.
		() => previewRule({ ...draft, answer: draft.answer || '...' }, rules, decisions, groupOf),
		[draft, rules, decisions, groupOf]
	);

	const answers = draft.action === 'auto_answer';
	const missing =
		draft.scope !== 'global' && !draft.scopeId
			? 'Choose where this rule applies.'
			: !draft.match.exactQuestion && !anyAsk && !draft.match.topicIncludes
				? 'Add the words a question has to contain.'
				: answers && !matchHasNarrowingPredicate(draft.match)
					? 'Limit the risk or the kind of question, so this rule cannot answer everything.'
					: answers && !draft.answer
						? 'Write the reply Pianola should send.'
						: null;

	const choices = source
		? choicesFor(
				source.classification.questionText ?? source.classification.topic,
				(
					source.lifecycle?.guard.nativeQuestion?.options ??
					offeredAnswers(source.classification.questionText ?? '')
				).map((option) => stripMarkdown(option)),
				false
			)
		: [];
	const kinds = rule.match.kinds;
	const setMatch = (match: PianolaRule['match']): void =>
		setRule((current) => ({ ...current, match }));
	const agents = pickableAgents(sessions);
	const projects = [...new Set(agents.map((agent) => agent.cwd).filter(Boolean))];
	const where = whereValue(rule);
	const known = new Set([
		'global',
		...agents.map((agent) => `agent:${agent.id}`),
		...groups.map((group) => `group:${group.id}`),
		...projects.map((path) => `project:${path}`),
	]);
	const maxRisk = rule.match.maxRisk === 'low' ? 'low' : 'medium';

	const save = async (): Promise<void> => {
		if (missing || saving) return;
		setSaving(true);
		const saved = await onSave({ ...draft, updatedAt: Date.now() });
		setSaving(false);
		if (saved) onClose();
	};

	return (
		<Modal
			theme={theme}
			title={isNew ? 'New rule' : 'Edit rule'}
			priority={MODAL_PRIORITIES.PIANOLA_RULE_EDITOR}
			zIndex={MODAL_PRIORITIES.PIANOLA_RULE_EDITOR}
			onClose={onClose}
			portal
			width={940}
			maxHeight="90vh"
			contentClassName="pnl-dialog p-5 overflow-y-auto flex-1"
			footer={
				<div className="pnl-dialog pnl-actions w-full">
					<span className="pnl-meta flex-1" role="status">
						{missing}
					</span>
					<PnlButton onClick={onClose}>Cancel</PnlButton>
					<PnlButton kind="primary" disabled={!!missing || saving} onClick={() => void save()}>
						{saving ? 'Saving' : 'Save rule'}
					</PnlButton>
				</div>
			}
		>
			<div className="pnl-editor">
				<div className="pnl-form">
					{source && (
						<div className="pnl-result !mt-0">
							<div className="pnl-meta">
								The question you start from, rated {source.classification.risk} risk
							</div>
							<div className="pnl-quote">{stripMarkdown(source.classification.topic)}</div>
						</div>
					)}
					<label>
						<span className="pnl-label">When</span>
						<select
							className="pnl-field"
							value={where}
							onChange={(event) => {
								const [scope, ...id] = event.target.value.split(':');
								setRule((current) => ({
									...current,
									scope: scope as PianolaRule['scope'],
									scopeId: id.join(':') || undefined,
								}));
							}}
						>
							<option value="global">Any watched agent</option>
							{!known.has(where) && <option value={where}>{ruleWhere(rule, names)}</option>}
							<optgroup label="One agent">
								{agents.map((agent) => (
									<option key={agent.id} value={`agent:${agent.id}`}>
										{agent.name}
									</option>
								))}
							</optgroup>
							{groups.length > 0 && (
								<optgroup label="One group">
									{groups.map((group) => (
										<option key={group.id} value={`group:${group.id}`}>
											{group.name}
										</option>
									))}
								</optgroup>
							)}
							<optgroup label="One project folder">
								{projects.map((path) => (
									<option key={path} value={`project:${path}`}>
										{path}
									</option>
								))}
							</optgroup>
						</select>
					</label>

					{rule.match.exactQuestion ? (
						<div>
							<span className="pnl-label">asks exactly this</span>
							<div className="pnl-card pnl-quote">{rule.match.exactQuestion}</div>
							<PnlButton
								kind="quiet"
								className="mt-1 -ml-2"
								onClick={() => {
									const { exactQuestion: _exact, ...match } = rule.match;
									setMatch(match);
									setPhrases(
										rule.match.exactQuestion?.split('\n').find((line) => line.trim()) ?? ''
									);
									setAnyAsk(false);
								}}
							>
								Match by words instead
							</PnlButton>
						</div>
					) : (
						<div>
							<label>
								<span className="pnl-label">asks something that contains</span>
								<textarea
									className="pnl-field"
									rows={Math.min(5, Math.max(2, phrases.split('\n').length))}
									value={phrases}
									disabled={anyAsk}
									placeholder="run the full test suite"
									onChange={(event) => setPhrases(event.target.value)}
								/>
							</label>
							<div className="flex flex-wrap items-center justify-between gap-x-4">
								<span className="pnl-meta">
									{isNew &&
									phrases.trim() === (initial.match.topicIncludes ?? []).join('\n').trim() &&
									phrases.trim().length > 40
										? 'This is the whole question, so other wording will not match. Shorten it to the part that stays the same.'
										: 'One phrase per line. Any of them is enough.'}
								</span>
								<label className="pnl-check !items-center">
									<input
										type="checkbox"
										checked={anyAsk}
										onChange={(event) => setAnyAsk(event.target.checked)}
									/>
									<span>Any question at all</span>
								</label>
							</div>
						</div>
					)}

					<div className="pnl-two">
						<div>
							<span className="pnl-label">Highest risk it may handle</span>
							<SegmentedControl
								theme={theme}
								ariaLabel="Highest risk this rule covers"
								value={maxRisk}
								onChange={(value) => setMatch({ ...rule.match, maxRisk: value })}
								options={[
									{ value: 'low', label: 'Low only' },
									{ value: 'medium', label: 'Low or medium' },
								]}
							/>
						</div>
						<label>
							<span className="pnl-label">Kind of question</span>
							<select
								className="pnl-field"
								value={kinds?.length === 1 ? kinds[0] : 'any'}
								onChange={(event) => {
									const { kinds: _kinds, ...match } = rule.match;
									setMatch(
										event.target.value === 'any'
											? match
											: { ...match, kinds: [event.target.value as PianolaSignalKind] }
									);
								}}
							>
								<option value="any">Any kind</option>
								<option value="question">An open question</option>
								<option value="blocked">A choice, permission or plan review</option>
							</select>
						</label>
					</div>

					<div>
						<span className="pnl-label">Pianola should</span>
						<SegmentedControl
							theme={theme}
							ariaLabel="What Pianola does"
							value={rule.action}
							onChange={(action) => setRule((current) => ({ ...current, action }))}
							options={[
								{ value: 'auto_answer', label: 'Answer it' },
								{ value: 'escalate', label: 'Bring it to me' },
								{ value: 'ignore', label: 'Do nothing' },
							]}
						/>
						{rule.action === 'ignore' && (
							<p className="pnl-why">
								Nothing is sent and you are not told. The agent keeps waiting. It is noted in
								History.
							</p>
						)}
						{answers && choices.length > 0 && (
							<div className="pnl-options" role="group" aria-label="Replies this question had">
								{choices.map(({ text }) => (
									<PnlButton
										key={text}
										aria-pressed={rule.answer === text}
										title={text}
										onClick={() => setRule((current) => ({ ...current, answer: text }))}
									>
										<span className="pnl-truncate">{text}</span>
									</PnlButton>
								))}
							</div>
						)}
						{answers && (
							<textarea
								className="pnl-field mt-3"
								rows={2}
								value={rule.answer ?? ''}
								aria-label="Reply to send"
								placeholder="The reply, sent word for word"
								onChange={(event) =>
									setRule((current) => ({ ...current, answer: event.target.value }))
								}
							/>
						)}
					</div>

					<label>
						<span className="pnl-label">Name (optional)</span>
						<input
							className="pnl-field"
							value={rule.description ?? ''}
							placeholder="How this rule shows up in History"
							onChange={(event) =>
								setRule((current) => ({ ...current, description: event.target.value }))
							}
						/>
					</label>
				</div>
				<div className="pnl-editor-preview" role="region" aria-label="What this rule will do">
					<div className="pnl-card" aria-live="polite">
						<div className="pnl-label">What this rule will do</div>
						<p>
							When {ruleWhere(draft, names)} {ruleWhen(draft)}, Pianola will {ruleThen(draft)}
						</p>
						{ruleWillNot(draft).length > 0 && (
							<div className="mt-3">
								<div className="font-medium">
									{answers ? 'It will not answer' : 'These still come to you'}
								</div>
								<ul className="pnl-bullets">
									{ruleWillNot(draft).map((limit) => (
										<li key={limit}>{limit}</li>
									))}
								</ul>
							</div>
						)}
						{preview.length === 0 ? (
							<p className="pnl-soft mt-3">No question in your history fits this wording yet.</p>
						) : (
							<>
								<PreviewList
									title={
										answers
											? 'From your history, it would have answered'
											: draft.action === 'ignore'
												? 'From your history, it would have done nothing about'
												: 'From your history, it would have brought you'
									}
									tone={answers ? 'on' : 'off'}
									rows={preview.filter((row) =>
										draft.action === 'escalate'
											? row.verdict === 'yours'
											: row.verdict === 'answers' || row.verdict === 'ignores'
									)}
								/>
								{draft.action !== 'escalate' && (
									<PreviewList
										title="Still not by this rule"
										tone="warn"
										rows={preview.filter(
											(row) => row.verdict === 'yours' || row.verdict === 'other-rule'
										)}
									/>
								)}
							</>
						)}
					</div>
				</div>
			</div>
		</Modal>
	);
}
