/** Program asks and stopped plan tasks: the cards that need a decision. */

import { useId, useState } from 'react';
import { formatRelativeTime } from '../../../shared/formatters';
import { ipcErrorMessage } from '../../utils/ipcErrorMessage';
import { FailureNotice, PnlButton } from './controls';
import type { AskRow, StuckTaskRow } from './programs';
import { refreshPianolaFeed } from './usePianolaFeed';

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

/** An open founder ask: decide it, with an optional note, or dismiss it. */
export function AskCard({ ask }: { ask: AskRow }) {
	const [decision, setDecision] = useState('');
	const [note, setNote] = useState('');
	const { busy, error, run } = usePianolaAction();
	const detailId = useId();
	const urgent = ask.severity === 'critical' || ask.severity === 'high';
	const submit = (): void => {
		const chosen = decision.trim();
		if (chosen && !busy)
			void run(() => window.maestro.pianola.resolveAsk(ask.id, chosen, note.trim() || undefined));
	};
	return (
		<article className="pnl-card" aria-labelledby={detailId}>
			<div className="pnl-card-head">
				<strong>{ask.programTitle ?? 'Pianola'}</strong>
				{urgent && <span className="pnl-meta">Urgent</span>}
				<span className="pnl-meta">{formatRelativeTime(ask.since)}</span>
			</div>
			<div id={detailId}>
				<div className="font-medium">{ask.title}</div>
				{ask.detail && <div className="pnl-quote mt-1">{ask.detail}</div>}
				{ask.requestedAction && <p className="pnl-why">{ask.requestedAction}</p>}
			</div>
			<form
				className="pnl-form mt-3"
				onSubmit={(event) => {
					event.preventDefault();
					submit();
				}}
			>
				<div className="pnl-two">
					<input
						className="pnl-field"
						value={decision}
						disabled={busy}
						aria-label={`Your decision on ${ask.title}`}
						placeholder="Your decision"
						onChange={(event) => setDecision(event.target.value)}
					/>
					<input
						className="pnl-field"
						value={note}
						disabled={busy}
						aria-label={`Note for ${ask.title}`}
						placeholder="Note (optional)"
						onChange={(event) => setNote(event.target.value)}
					/>
				</div>
				<div className="pnl-actions !mt-2">
					<PnlButton type="submit" kind="primary" disabled={busy || !decision.trim()}>
						Decide
					</PnlButton>
					<PnlButton
						kind="quiet"
						disabled={busy}
						onClick={() => void run(() => window.maestro.pianola.dismissAsk(ask.id))}
					>
						Dismiss
					</PnlButton>
				</div>
			</form>
			{error && (
				<div className="mt-3">
					<FailureNotice what="That did not work" error={error} />
				</div>
			)}
		</article>
	);
}

/** A plan task that failed or needs review. Either can be sent back; only a failed one can be skipped. */
export function StuckTaskCard({ task }: { task: StuckTaskRow }) {
	const [mode, setMode] = useState<'idle' | 'revise' | 'skip'>('idle');
	const [revision, setRevision] = useState('');
	const { busy, error, run } = usePianolaAction();
	const { planId, taskId } = task;
	const titleId = useId();
	return (
		<article className="pnl-card" aria-labelledby={titleId}>
			<div className="pnl-card-head">
				<strong id={titleId}>{task.title}</strong>
				<span className="pnl-meta">
					{task.kind === 'failed' ? 'Task failed' : 'Task needs review'}
				</span>
				<span className="pnl-meta">{formatRelativeTime(task.since)}</span>
			</div>
			{task.detail && <div className="pnl-quote">{task.detail}</div>}
			{task.programTitle && <div className="pnl-meta">{task.programTitle}</div>}
			{planId && taskId && mode === 'idle' && (
				<div className="pnl-actions mt-3">
					<PnlButton
						disabled={busy}
						onClick={() => void run(() => window.maestro.pianola.revisePlanTask(planId, taskId))}
					>
						Restart
					</PnlButton>
					<PnlButton kind="quiet" disabled={busy} onClick={() => setMode('revise')}>
						Change instructions
					</PnlButton>
					{task.kind === 'failed' && (
						<PnlButton kind="quiet" disabled={busy} onClick={() => setMode('skip')}>
							Skip task
						</PnlButton>
					)}
				</div>
			)}
			{mode === 'revise' && planId && taskId && (
				<form
					className="mt-3"
					onSubmit={(event) => {
						event.preventDefault();
						const prompt = revision.trim();
						if (prompt && !busy)
							void run(() => window.maestro.pianola.revisePlanTask(planId, taskId, prompt));
					}}
				>
					<textarea
						className="pnl-field"
						rows={3}
						autoFocus
						value={revision}
						aria-label={`New instructions for ${task.title}`}
						placeholder="New instructions for this task"
						onChange={(event) => setRevision(event.target.value)}
					/>
					<div className="pnl-actions mt-2">
						<PnlButton type="submit" kind="primary" disabled={busy || !revision.trim()}>
							Restart with these
						</PnlButton>
						<PnlButton kind="quiet" onClick={() => setMode('idle')}>
							Cancel
						</PnlButton>
					</div>
				</form>
			)}
			{mode === 'skip' && planId && taskId && (
				<div className="pnl-actions mt-3">
					<span>Tasks that depend on it stay blocked.</span>
					<PnlButton
						kind="danger"
						disabled={busy}
						onClick={() => void run(() => window.maestro.pianola.skipPlanTask(planId, taskId))}
					>
						Skip it
					</PnlButton>
					<PnlButton kind="quiet" onClick={() => setMode('idle')}>
						Keep it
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
