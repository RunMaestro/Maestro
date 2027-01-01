/** Program decisions and stopped plan tasks: the cards that need the user. */

import { useId, useState } from 'react';
import { ClipboardCheck, Flag, XCircle } from 'lucide-react';
import { formatRelativeTime } from '../../../shared/formatters';
import type { Theme } from '../../types';
import { ipcErrorMessage } from '../../utils/ipcErrorMessage';
import { Markdown } from '../Markdown';
import { ConfirmRow, FailureNotice, Kind, PnlButton } from './controls';
import type { AskRow, StuckTaskRow } from './programs';
import { refreshPianolaFeed } from './usePianolaFeed';

type Open = (agentId: string, tabId?: string) => void;

/** Past this a result or detail is folded behind a disclosure. */
const LONG_RESULT = 260;

const TECHNICAL_PATTERNS =
	/(?:Validation command exited|ASSERTION\b|\bexit(?:ed)?\s+code\b|stack trace|traceback|```|\bCommit:\s*[0-9a-f]{6,}|(?:docs|output|src|dist)\/[^\s]+\.(?:json|ts|tsx|js|log))/i;

/** Pull a short plain-English summary line when a card detail contains dense technical receipts. */
function summarizeDetail(text: string): { summary: string; hasExtra: boolean } {
	const cleaned = text.trim();
	const paragraphs = cleaned
		.split(/\n{2,}/)
		.map((p) => p.trim())
		.filter(Boolean);
	const first = paragraphs[0] ?? cleaned;
	const isTechnical = TECHNICAL_PATTERNS.test(cleaned);
	if (!isTechnical && cleaned.length <= LONG_RESULT) {
		return { summary: cleaned, hasExtra: false };
	}
	if (TECHNICAL_PATTERNS.test(first)) {
		const sentence = first
			.replace(/Validation command exited \d+:\s*/i, '')
			.split(/(?<=[.!?])\s+/)[0];
		return {
			summary:
				sentence.length > 180
					? `${sentence.slice(0, 177).trimEnd()}...`
					: sentence || 'An automated check failed. Open details below to inspect the output.',
			hasExtra: true,
		};
	}
	if (first.length <= LONG_RESULT && paragraphs.length > 1) {
		return { summary: first, hasExtra: true };
	}
	return {
		summary: first.length > LONG_RESULT ? `${first.slice(0, LONG_RESULT - 3).trimEnd()}...` : first,
		hasExtra: true,
	};
}

/**
 * Run a `window.maestro.pianola` mutation, then re-read the feed. A failure
 * stays on the card that caused it.
 */
export function usePianolaAction(): {
	busy: boolean;
	error: string | null;
	run: (action: () => Promise<unknown>) => Promise<void>;
} {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const run = async (action: () => Promise<unknown>): Promise<void> => {
		setBusy(true);
		setError(null);
		try {
			await action();
			await refreshPianolaFeed();
		} catch (cause) {
			setError(ipcErrorMessage(cause));
		} finally {
			setBusy(false);
		}
	};
	return { busy, error, run };
}

/** Said on the card itself, or the answer would look like it sets work in motion. */
function HaltedProgram({ row }: { row: Pick<AskRow, 'halt' | 'programId'> }) {
	const { busy, error, run } = usePianolaAction();
	const { halt, programId } = row;
	if (!halt || !programId) return null;
	const { pianola } = window.maestro;
	return (
		<div className="pnl-halted">
			<span>
				<strong>Program {halt}.</strong> Your choice will be saved, but nothing follows until you{' '}
				{halt === 'paused' ? 'resume' : 'start'} it.
			</span>
			<PnlButton
				disabled={busy}
				onClick={() =>
					void run(() =>
						halt === 'paused'
							? pianola.setProgramStatus(programId, 'active')
							: pianola.superviseProgram(programId)
					)
				}
			>
				{halt === 'paused' ? 'Resume program' : 'Start program'}
			</PnlButton>
			{error && <FailureNotice what="That did not work" error={error} />}
		</div>
	);
}

/** Agent text as Markdown. Raw HTML stays off, so a plain `<name>` is still shown. */
function AskText({ text, theme }: { text: string; theme: Theme }) {
	return (
		<div className="pnl-quote mt-1">
			<Markdown preset="chat" theme={theme} content={text} chatLineBreaks allowRawHtml={false} />
		</div>
	);
}

/** An open request from a program: decide it, with an optional note, or dismiss it. */
export function AskCard({ ask, theme, onOpen }: { ask: AskRow; theme: Theme; onOpen: Open }) {
	const [decision, setDecision] = useState('');
	const [note, setNote] = useState<string | null>(null);
	const [dismissing, setDismissing] = useState(false);
	const { busy, error, run } = usePianolaAction();
	const detailId = useId();
	const urgent = ask.severity === 'critical' || ask.severity === 'high';
	const { agentId } = ask;
	const options = ask.options ?? [];
	const submit = (answer = decision): void => {
		const chosen = answer.trim();
		if (chosen && !busy)
			void run(() =>
				window.maestro.pianola.resolveAsk(ask.id, chosen, note?.trim() || undefined, ask.updatedAt)
			);
	};
	const detailPreview = ask.detail ? summarizeDetail(ask.detail) : null;
	return (
		<article
			className="pnl-card"
			data-severity={urgent ? 'bad' : 'warn'}
			aria-labelledby={detailId}
		>
			<div className="pnl-card-head">
				<Kind tone={urgent ? 'bad' : 'warn'} icon={Flag}>
					{urgent ? 'Urgent decision' : 'Decision'}
				</Kind>
				<strong>{ask.programTitle ?? 'Pianola'}</strong>
				<span className="pnl-meta">{formatRelativeTime(ask.since)}</span>
			</div>
			<div id={detailId}>
				<div className="pnl-ask">{ask.title}</div>
				{(detailPreview || ask.requestedAction) && (
					<div className="pnl-well">
						{detailPreview && <AskText text={detailPreview.summary} theme={theme} />}
						{detailPreview?.hasExtra && ask.detail && (
							<details className="pnl-more mt-2">
								<summary>Show full details</summary>
								<AskText text={ask.detail} theme={theme} />
							</details>
						)}
						{ask.requestedAction && (
							<div className="mt-2 pt-2 border-t border-[var(--pnl-line)]">
								<span className="pnl-meta block">Recommended next step</span>
								<AskText text={ask.requestedAction} theme={theme} />
							</div>
						)}
					</div>
				)}
			</div>
			<HaltedProgram row={ask} />
			{options.length > 0 && (
				<div className="pnl-options" role="group" aria-label={`Answers to ${ask.title}`}>
					{options.map(({ label, value, recommended }) => (
						<PnlButton
							key={value}
							kind={recommended && !urgent ? 'primary' : undefined}
							disabled={busy}
							aria-pressed={urgent ? decision === value : undefined}
							title={`${label}\n${urgent ? 'Select, then press Decide. Records' : 'Records'}: ${value}`}
							// An urgent decision takes a second click, like a high-risk reply in `NeedsYou`.
							onClick={() => (urgent ? setDecision(value) : submit(value))}
						>
							<span className="pnl-truncate">{label}</span>
							{recommended && <span className="flex-none">(Recommended)</span>}
						</PnlButton>
					))}
				</div>
			)}
			<form
				className="pnl-reply"
				onSubmit={(event) => {
					event.preventDefault();
					submit();
				}}
			>
				<div className="min-w-0 flex-1">
					<input
						className="pnl-field"
						value={decision}
						disabled={busy}
						aria-label={`Your decision on ${ask.title}`}
						placeholder={options.length > 0 ? 'Or type another decision' : 'Your decision'}
						onChange={(event) => setDecision(event.target.value)}
					/>
					{note !== null && (
						<input
							className="pnl-field mt-2"
							autoFocus
							value={note}
							disabled={busy}
							aria-label={`Note for ${ask.title}`}
							placeholder="Note"
							onChange={(event) => setNote(event.target.value)}
						/>
					)}
				</div>
				<PnlButton type="submit" kind="primary" disabled={busy || !decision.trim()}>
					Decide
				</PnlButton>
			</form>
			{dismissing ? (
				<ConfirmRow
					confirm="Dismiss it"
					cancel="Keep it here"
					busy={busy}
					onConfirm={() => void run(() => window.maestro.pianola.dismissAsk(ask.id))}
					onCancel={() => setDismissing(false)}
				>
					This closes it without a decision. The program is not told.
				</ConfirmRow>
			) : (
				<div className="pnl-card-foot">
					{agentId && (
						<PnlButton kind="quiet" onClick={() => onOpen(agentId, ask.tabId)}>
							Open chat
						</PnlButton>
					)}
					{note === null && (
						<PnlButton kind="quiet" onClick={() => setNote('')}>
							Add a note
						</PnlButton>
					)}
					<PnlButton
						kind="quiet"
						title="Close this without a decision"
						onClick={() => setDismissing(true)}
					>
						Dismiss
					</PnlButton>
				</div>
			)}
			{error && (
				<div className="mt-3">
					<FailureNotice what="That did not work" error={error} />
				</div>
			)}
		</article>
	);
}

/**
 * A plan task that failed or waits for a review: what came out, who did it, and the
 * ways on. Only a review can be approved, and only a failed task can be skipped.
 */
export function StuckTaskCard({ task, onOpen }: { task: StuckTaskRow; onOpen: Open }) {
	const failed = task.kind === 'failed';
	const [mode, setMode] = useState<'idle' | 'revise' | 'restart' | 'skip'>('idle');
	// A failed task starts over from its instructions. A reviewed one keeps them and
	// gets the requested changes added.
	const [revision, setRevision] = useState(failed ? (task.prompt ?? '') : '');
	const [expanded, setExpanded] = useState(false);
	const { busy, error, run } = usePianolaAction();
	const { planId, taskId, agentId, result, awaitingChecks } = task;
	const titleId = useId();
	const long = !!result && result.length > LONG_RESULT;
	const restart = (prompt?: string): void => {
		if (planId && taskId && !busy)
			void run(() => window.maestro.pianola.revisePlanTask(planId, taskId, prompt));
	};
	const openResult = agentId && (
		<PnlButton kind={failed ? 'quiet' : undefined} onClick={() => onOpen(agentId, task.tabId)}>
			{failed ? 'Open chat' : 'Open the work'}
		</PnlButton>
	);
	const detailSummary = task.detail ? summarizeDetail(task.detail) : null;
	const resultSummary = result ? summarizeDetail(result) : null;
	const isTechnicalDetail = !!task.detail && TECHNICAL_PATTERNS.test(task.detail);
	return (
		<article className="pnl-card" data-severity={failed ? 'bad' : 'warn'} aria-labelledby={titleId}>
			<div className="pnl-card-head">
				{failed ? (
					<Kind tone="bad" icon={XCircle}>
						Task failed
					</Kind>
				) : (
					<Kind tone="warn" icon={ClipboardCheck}>
						Ready for review
					</Kind>
				)}
				<strong id={titleId}>{task.title}</strong>
				<span className="pnl-meta">{formatRelativeTime(task.since)}</span>
			</div>
			<div className="pnl-meta">
				{[
					task.agentName ? `${failed ? 'Run' : 'Finished'} by ${task.agentName}` : '',
					task.programTitle ? `in ${task.programTitle}` : '',
				]
					.filter(Boolean)
					.join(' ')}
			</div>
			{detailSummary && (
				<div className="pnl-well mt-2">
					<p className="m-0 text-sm">
						{isTechnicalDetail
							? 'An automated check did not pass. You can inspect the full output below or retry with updated instructions.'
							: detailSummary.summary}
					</p>
					{(isTechnicalDetail || detailSummary.hasExtra) && task.detail && (
						<details className="pnl-more mt-2">
							<summary>Show technical output</summary>
							<div className="pnl-quote text-xs mt-1.5">{task.detail}</div>
						</details>
					)}
				</div>
			)}
			{result && resultSummary ? (
				<div className="pnl-result">
					<div className="pnl-meta mb-1">Latest update from {task.agentName ?? 'the agent'}</div>
					<div className="pnl-quote" data-clamped={(long && !expanded) || undefined}>
						{expanded || !resultSummary.hasExtra ? result : resultSummary.summary}
					</div>
					{(long || resultSummary.hasExtra) && (
						<PnlButton
							kind="quiet"
							className="mt-1 -ml-2"
							onClick={() => setExpanded((value) => !value)}
						>
							{expanded ? 'Show less' : 'Show full output'}
						</PnlButton>
					)}
				</div>
			) : (
				!task.detail && (
					<p className="pnl-soft mt-1">
						{agentId
							? 'No closing note was left. Open the chat to review what happened.'
							: 'This agent is no longer available, so there is no closing output.'}
					</p>
				)
			)}
			{awaitingChecks && (
				<p className="pnl-why">
					{awaitingChecks.length > 0
						? `It still has to pass: ${awaitingChecks.join(', ')}. When that passes, this closes by itself.`
						: 'It has open findings. When they are settled, this closes by itself.'}
				</p>
			)}
			<HaltedProgram row={task} />
			{planId && taskId && mode === 'idle' && (
				<div className="pnl-actions mt-3">
					{!failed && !awaitingChecks && (
						<PnlButton
							kind="primary"
							disabled={busy}
							title="Accept it as it is, so the tasks after it can start"
							onClick={() => void run(() => window.maestro.pianola.approvePlanTask(planId, taskId))}
						>
							Approve
						</PnlButton>
					)}
					{!failed && openResult}
					<PnlButton disabled={busy} onClick={() => setMode('revise')}>
						{failed ? 'Change and restart' : 'Ask for changes'}
					</PnlButton>
					<PnlButton
						kind="quiet"
						disabled={busy}
						onClick={() => (failed ? restart() : setMode('restart'))}
					>
						Restart
					</PnlButton>
					{failed && (
						<PnlButton kind="quiet" disabled={busy} onClick={() => setMode('skip')}>
							Skip task
						</PnlButton>
					)}
					{failed && openResult}
				</div>
			)}
			{mode === 'revise' && (
				<form
					className="mt-3"
					onSubmit={(event) => {
						event.preventDefault();
						const text = revision.trim();
						if (!text) return;
						restart(
							failed || !task.prompt
								? text
								: `${task.prompt}\n\nChanges asked for after a review of the first result:\n${text}`
						);
					}}
				>
					<label>
						<span className="pnl-label">
							{failed ? 'Instructions for the next try' : 'What should be different?'}
						</span>
						<textarea
							className="pnl-field"
							rows={3}
							autoFocus
							value={revision}
							onChange={(event) => setRevision(event.target.value)}
						/>
					</label>
					<div className="pnl-actions mt-2">
						<PnlButton type="submit" kind="primary" disabled={busy || !revision.trim()}>
							{failed ? 'Restart with these' : 'Send it back'}
						</PnlButton>
						<PnlButton kind="quiet" onClick={() => setMode('idle')}>
							Cancel
						</PnlButton>
					</div>
				</form>
			)}
			{mode === 'restart' && (
				<ConfirmRow
					confirm="Restart task"
					cancel="Keep the result"
					busy={busy}
					onConfirm={() => restart()}
					onCancel={() => setMode('idle')}
				>
					The task runs again from its first instructions. Files it changed stay as they are.
				</ConfirmRow>
			)}
			{mode === 'skip' && planId && taskId && (
				<ConfirmRow
					confirm="Skip task"
					cancel="Keep it"
					danger
					busy={busy}
					onConfirm={() => void run(() => window.maestro.pianola.skipPlanTask(planId, taskId))}
					onCancel={() => setMode('idle')}
				>
					Tasks that depend on it stay blocked.
				</ConfirmRow>
			)}
			{error && (
				<div className="mt-3">
					<FailureNotice what="That did not work" error={error} />
				</div>
			)}
		</article>
	);
}
