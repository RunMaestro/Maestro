/**
 * What Pianola proposes from the answers the user already gave: exact rules, a
 * decision profile, and learned rules that later answers disagree with. Nothing
 * here is active until the user accepts it.
 */

import { useState } from 'react';
import type {
	PianolaHumanDecisionEvidence,
	PianolaSuggestionCandidate,
	PianolaSuggestionReview,
	PianolaSuggestionsFile,
} from '../../../shared/pianola/storage';
import type { PianolaRule } from '../../../shared/pianola/types';
import { formatRelativeTime } from '../../../shared/formatters';
import { PnlButton, Section } from './controls';
import { ruleThen, ruleTitle, ruleWhen, ruleWhere, type RuleNames } from './ruleText';

type Open = (agentId: string, tabId?: string) => void;

function Evidence({
	evidence,
	names,
	onOpen,
}: {
	evidence: PianolaHumanDecisionEvidence[];
	names: RuleNames;
	onOpen: Open;
}) {
	return (
		<ul className="pnl-rows">
			{evidence.map((source) => (
				<li key={source.answerMessageId} className="flex flex-wrap items-baseline gap-x-3 py-1.5">
					<span className="min-w-0 flex-1 break-words">
						You answered "{source.answer}" to {names.agent(source.agentId) ?? 'a closed agent'}
					</span>
					<span className="pnl-meta">{formatRelativeTime(source.answeredAt)}</span>
					{names.chat(source.tabId) && (
						<PnlButton kind="quiet" onClick={() => onOpen(source.agentId, source.tabId)}>
							Open chat
						</PnlButton>
					)}
				</li>
			))}
		</ul>
	);
}

function Candidate({
	candidate,
	rejectedBefore,
	names,
	onReview,
	onOpen,
}: {
	candidate: PianolaSuggestionCandidate;
	rejectedBefore: boolean;
	names: RuleNames;
	onReview: (review: PianolaSuggestionReview) => Promise<boolean>;
	onOpen: Open;
}) {
	const [answer, setAnswer] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const review = async (operation: 'accept' | 'edit' | 'reject'): Promise<void> => {
		const base = {
			candidateId: candidate.id,
			evidenceFingerprint: candidate.evidenceFingerprint,
		};
		setBusy(true);
		await onReview(
			operation === 'edit'
				? { ...base, operation, rule: { ...candidate.rule, answer: answer?.trim() } }
				: { ...base, operation }
		);
		setBusy(false);
	};
	return (
		<article className="pnl-card">
			<p>
				When {ruleWhere(candidate.rule, names)} {ruleWhen(candidate.rule)},{' '}
				{ruleThen(candidate.rule)}
			</p>
			<p className="pnl-meta mt-1">
				You gave this answer {candidate.sampleCount} times.
				{rejectedBefore && ' You turned down an earlier version of it.'}
			</p>
			{answer !== null && (
				<label className="block mt-3">
					<span className="pnl-label">Reply to send</span>
					<input
						className="pnl-field"
						autoFocus
						value={answer}
						onChange={(event) => setAnswer(event.target.value)}
					/>
				</label>
			)}
			<div className="pnl-actions mt-3">
				{answer === null ? (
					<>
						<PnlButton kind="primary" disabled={busy} onClick={() => void review('accept')}>
							Turn on
						</PnlButton>
						<PnlButton disabled={busy} onClick={() => setAnswer(candidate.rule.answer ?? '')}>
							Change the reply
						</PnlButton>
						<PnlButton kind="quiet" disabled={busy} onClick={() => void review('reject')}>
							Not this one
						</PnlButton>
					</>
				) : (
					<>
						<PnlButton
							kind="primary"
							disabled={busy || !answer.trim()}
							onClick={() => void review('edit')}
						>
							Turn on with this reply
						</PnlButton>
						<PnlButton kind="quiet" onClick={() => setAnswer(null)}>
							Cancel
						</PnlButton>
					</>
				)}
			</div>
			<details className="pnl-more mt-2">
				<summary>Where this comes from</summary>
				<Evidence evidence={candidate.evidence} names={names} onOpen={onOpen} />
			</details>
		</article>
	);
}

export function Suggestions({
	suggestions,
	rules,
	names,
	onReview,
	onEditRule,
	onOpen,
}: {
	suggestions: PianolaSuggestionsFile | null;
	rules: readonly PianolaRule[];
	names: RuleNames;
	onReview: (review: PianolaSuggestionReview) => Promise<boolean>;
	onEditRule: (rule: PianolaRule) => void;
	onOpen: Open;
}) {
	const candidates = suggestions?.candidates ?? [];
	// A disagreement only matters while the rule it is about still answers.
	const conflicts = (suggestions?.conflicts ?? []).flatMap((conflict) => {
		const rule = rules.find((entry) => entry.id === conflict.ruleId && entry.enabled);
		return rule ? [{ conflict, rule }] : [];
	});
	if (candidates.length + conflicts.length === 0) return null;
	return (
		<Section title="Suggested from your answers">
			<div className="pnl-stack">
				{conflicts.map(({ conflict, rule }) => (
					<article key={`${conflict.ruleId}:${conflict.approvedAt}`} className="pnl-card">
						<p>
							Your rule "{ruleTitle(rule)}" replies "{rule.answer}", but you have answered
							differently since.
						</p>
						<Evidence evidence={conflict.evidence} names={names} onOpen={onOpen} />
						<div className="pnl-actions mt-2">
							<PnlButton onClick={() => onEditRule(rule)}>Review the rule</PnlButton>
						</div>
					</article>
				))}
				{candidates.map((candidate) => (
					<Candidate
						key={candidate.id}
						candidate={candidate}
						rejectedBefore={(suggestions?.rejections ?? []).some(
							(entry) => entry.candidateId === candidate.id
						)}
						names={names}
						onReview={onReview}
						onOpen={onOpen}
					/>
				))}
			</div>
		</Section>
	);
}

/** A refreshed summary of how the user decides, offered when it changed. */
export function ProfileSuggestion({
	suggestions,
	judging,
	onApply,
}: {
	suggestions: PianolaSuggestionsFile | null;
	/** Judge answers are switched on, so saving a profile puts it to use. */
	judging: boolean;
	onApply: (text: string) => Promise<boolean>;
}) {
	const profile = suggestions?.proposedProfile?.trim() ?? '';
	if (!profile || profile === suggestions?.previousProfile?.trim()) return null;
	return (
		<Section
			title={suggestions?.previousProfile ? 'New decision profile' : 'Suggested decision profile'}
			action={
				<PnlButton onClick={() => void onApply(suggestions?.proposedProfile ?? '')}>
					Use this profile
				</PnlButton>
			}
		>
			<p className="pnl-soft">
				A summary of how you tend to answer.{' '}
				{judging
					? 'Once you use it, low and medium risk questions no rule fits may be answered from it without asking you.'
					: 'Judge answers are switched off above, so using it changes nothing for now.'}
			</p>
			<details className="pnl-more mt-1">
				<summary>Read it first</summary>
				<pre className="mt-2 whitespace-pre-wrap font-[inherit] select-text">{profile}</pre>
			</details>
		</Section>
	);
}
