/**
 * Pianola's one signature visual element: the piano roll.
 * Each notch represents a real decision recorded by Pianola, colored by outcome.
 * Renders compact in the command header and full-width at the top of History.
 */

import { useMemo } from 'react';
import { explainDecision } from '../../../shared/pianola/decision-explain';
import type { PianolaDecisionRecord } from '../../../shared/pianola/storage';
import { formatRelativeTime } from '../../../shared/formatters';
import {
	filterHistory,
	HISTORY_FILTER_OUTCOMES,
	type HistoryFilter,
	type HistoryRow,
} from './history';

export type RollOutcome = 'handled' | 'waiting' | 'failed' | 'quiet';

interface RollNotch {
	id: string;
	at: number;
	outcome: RollOutcome;
	title: string;
}

function classifyDecision(record: PianolaDecisionRecord): RollOutcome {
	const { outcome } = explainDecision(record);
	if (outcome === 'failed' || outcome === 'unconfirmed') return 'failed';
	if (
		outcome === 'waiting' ||
		outcome === 'moved-on' ||
		outcome === 'deciding' ||
		outcome === 'dismissed'
	) {
		return 'waiting';
	}
	if (
		outcome === 'answered-by-rule' ||
		outcome === 'answered-by-pianola' ||
		outcome === 'answered-by-you'
	) {
		return 'handled';
	}
	return 'quiet';
}

function buildNotches(
	decisions: readonly PianolaDecisionRecord[],
	limit: number,
	sinceMs?: number,
	rows?: readonly HistoryRow[]
): {
	notches: RollNotch[];
	totalInWindow: number;
	handled: number;
	waiting: number;
	failed: number;
	quiet: number;
} {
	const cutoff = sinceMs ? Date.now() - sinceMs : 0;
	const inWindow = decisions
		.map((record) => ({
			record,
			at: Date.parse(record.timestamp) || 0,
		}))
		.filter(({ at }) => at >= cutoff)
		.sort((a, b) => a.at - b.at);

	let handled = 0;
	let waiting = 0;
	let failed = 0;
	let quiet = 0;
	if (rows && !sinceMs) {
		handled = filterHistory(rows, 'answered', '').length;
		waiting = filterHistory(rows, 'yours', '').length;
		failed = filterHistory(rows, 'undelivered', '').length;
		quiet = filterHistory(rows, 'ignored', '').length;
	} else {
		for (const { record } of inWindow) {
			const { outcome } = explainDecision(record);
			if (HISTORY_FILTER_OUTCOMES.answered.includes(outcome)) handled += 1;
			if (HISTORY_FILTER_OUTCOMES.yours.includes(outcome)) waiting += 1;
			if (HISTORY_FILTER_OUTCOMES.undelivered.includes(outcome)) failed += 1;
			if (HISTORY_FILTER_OUTCOMES.ignored.includes(outcome)) quiet += 1;
		}
	}

	const sourceItems =
		rows && !sinceMs
			? [...rows]
					.sort((a, b) => a.at - b.at)
					.slice(-limit)
					.map((row) => ({ record: row.record, at: row.at }))
			: inWindow.slice(-limit);

	const notches: RollNotch[] = sourceItems.map(({ record, at }) => {
		const outcome = classifyDecision(record);
		const topic = record.classification.topic || record.classification.questionText || 'Decision';
		return {
			id: record.id,
			at,
			outcome,
			title: `${topic} (${formatRelativeTime(at)})`,
		};
	});
	return {
		notches,
		totalInWindow: rows && !sinceMs ? rows.length : inWindow.length,
		handled,
		waiting,
		failed,
		quiet,
	};
}

export function PianoRoll({
	decisions,
	rows,
	variant,
	activeFilter,
	onOpenHistory,
	onSelectFilter,
}: {
	decisions: readonly PianolaDecisionRecord[];
	rows?: readonly HistoryRow[];
	variant: 'compact' | 'full';
	activeFilter?: HistoryFilter;
	onOpenHistory?: () => void;
	onSelectFilter?: (filter: HistoryFilter) => void;
}) {
	const limit = variant === 'compact' ? 28 : 64;
	const windowMs = variant === 'compact' ? 86_400_000 : undefined;
	const { notches, totalInWindow, handled, waiting, failed, quiet } = useMemo(
		() => buildNotches(decisions, limit, windowMs, rows),
		[decisions, limit, windowMs, rows]
	);

	if (totalInWindow === 0) return null;

	const summaryParts = [
		handled > 0 ? `${handled} handled` : '',
		waiting > 0 ? `${waiting} asked you` : '',
		failed > 0 ? `${failed} failed` : '',
		quiet > 0 ? `${quiet} no action` : '',
	].filter(Boolean);
	const summaryLabel = `${totalInWindow} recent ${totalInWindow === 1 ? 'decision' : 'decisions'}: ${summaryParts.join(', ')}`;

	if (variant === 'compact') {
		return (
			<button
				type="button"
				className="pnl-roll-compact"
				aria-label={`Decision roll: ${summaryLabel}. Open history.`}
				title={summaryLabel}
				onClick={onOpenHistory}
			>
				<span className="pnl-roll-track" aria-hidden="true">
					{notches.map((notch) => (
						<span key={notch.id} className="pnl-roll-notch" data-outcome={notch.outcome} />
					))}
				</span>
				<span className="pnl-roll-count">{totalInWindow} / 24h</span>
			</button>
		);
	}

	return (
		<section className="pnl-roll-panel" aria-label={`Decision timeline: ${summaryLabel}`}>
			<div className="pnl-roll-panel-head">
				<span className="pnl-roll-panel-title">Decision roll</span>
				<div className="pnl-roll-legend" role="group" aria-label="Filter by outcome">
					<button
						type="button"
						className="pnl-roll-legend-item"
						data-outcome="handled"
						aria-pressed={activeFilter === 'answered'}
						onClick={() => onSelectFilter?.(activeFilter === 'answered' ? 'all' : 'answered')}
					>
						<span className="pnl-roll-swatch" aria-hidden="true" />
						<span>{handled} handled</span>
					</button>
					<button
						type="button"
						className="pnl-roll-legend-item"
						data-outcome="waiting"
						aria-pressed={activeFilter === 'yours'}
						onClick={() => onSelectFilter?.(activeFilter === 'yours' ? 'all' : 'yours')}
					>
						<span className="pnl-roll-swatch" aria-hidden="true" />
						<span>{waiting} asked you</span>
					</button>
					{failed > 0 && (
						<button
							type="button"
							className="pnl-roll-legend-item"
							data-outcome="failed"
							aria-pressed={activeFilter === 'undelivered'}
							onClick={() =>
								onSelectFilter?.(activeFilter === 'undelivered' ? 'all' : 'undelivered')
							}
						>
							<span className="pnl-roll-swatch" aria-hidden="true" />
							<span>{failed} failed</span>
						</button>
					)}
					{quiet > 0 && (
						<button
							type="button"
							className="pnl-roll-legend-item"
							data-outcome="quiet"
							aria-pressed={activeFilter === 'ignored'}
							onClick={() => onSelectFilter?.(activeFilter === 'ignored' ? 'all' : 'ignored')}
						>
							<span className="pnl-roll-swatch" aria-hidden="true" />
							<span>{quiet} no action</span>
						</button>
					)}
				</div>
			</div>
			<div className="pnl-roll-strip" aria-hidden="true">
				{notches.map((notch) => (
					<span
						key={notch.id}
						className="pnl-roll-bar"
						data-outcome={notch.outcome}
						title={notch.title}
					/>
				))}
			</div>
		</section>
	);
}
