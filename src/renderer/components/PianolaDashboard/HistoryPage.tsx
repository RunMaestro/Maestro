/** Every decision Pianola made: what was asked, what came of it, and why. */

import { useMemo, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { stripMarkdown } from '../../../shared/markdown';
import type { PianolaOutcome } from '../../../shared/pianola/decision-explain';
import type { PianolaProgram } from '../../../shared/pianola/pianola-programs';
import type { PianolaDecisionRecord } from '../../../shared/pianola/storage';
import type { PianolaRule } from '../../../shared/pianola/types';
import { usePagination } from '../../hooks/ui/usePagination';
import { useSessionStore } from '../../stores/sessionStore';
import type { Theme } from '../../types';
import { FilterInput } from '../ui/FilterInput';
import { Pager } from '../ui/Pager';
import { SegmentedControl } from '../ui/SegmentedControl';
import { ChangeAnswer } from './ChangeAnswer';
import { Dot, PnlButton, type Tone } from './controls';
import { deriveHistory, filterHistory, type HistoryFilter, type HistoryRow } from './history';
import { PianoRoll } from './PianoRoll';
import { explainHighRisk } from './riskText';
import { ruleTitle } from './ruleText';

const PAGE_SIZE = 40;

const OUTCOMES: Record<PianolaOutcome, { label: string; tone: Tone }> = {
	waiting: { label: 'Waiting for you', tone: 'warn' },
	unconfirmed: { label: 'Not confirmed', tone: 'bad' },
	deciding: { label: 'Evaluating', tone: 'busy' },
	'answered-by-rule': { label: 'Rule answered', tone: 'on' },
	'answered-by-you': { label: 'You answered', tone: 'on' },
	'answered-by-pianola': { label: 'Pianola answered', tone: 'on' },
	finished: { label: 'Finished', tone: 'on' },
	'moved-on': { label: 'Sent to you', tone: 'off' },
	failed: { label: 'Not delivered', tone: 'bad' },
	dismissed: { label: 'Dismissed', tone: 'off' },
	ignored: { label: 'No action taken', tone: 'off' },
	'dry-run': { label: 'Dry run', tone: 'off' },
};

const clock = (at: number): string =>
	new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/** "Today", "Yesterday", then the date. */
function dayOf(at: number): string {
	const today = new Date();
	const day = new Date(at);
	const midnight = (date: Date): number =>
		new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
	const ago = Math.round((midnight(today) - midnight(day)) / 86_400_000);
	if (ago === 0) return 'Today';
	if (ago === 1) return 'Yesterday';
	return day.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' });
}

function LogEntry({
	row,
	waiting,
	onAnswer,
	onOpen,
	onMakeRule,
	onEditRule,
}: {
	row: HistoryRow;
	/** "Only you" still lists it, so it can be answered there. */
	waiting: boolean;
	onAnswer: (id: string) => void;
	onOpen: (agentId: string, tabId?: string) => void;
	onMakeRule: (record: PianolaDecisionRecord, answer: string) => void;
	onEditRule: (rule: PianolaRule) => void;
}) {
	const { record, rule } = row;
	const { classification } = record;
	const question = classification.questionText ?? classification.topic;
	const { label, tone } = row.unaccounted
		? ({ label: 'Check this one', tone: 'warn' } as const)
		: OUTCOMES[row.outcome];
	const highRisk = classification.risk === 'high' && !record.drive;
	const [changing, setChanging] = useState(false);
	if (row.loop)
		return (
			<li className="flex items-baseline gap-3 px-1 py-2">
				<span className="min-w-0 flex-1 pnl-truncate">
					{row.loop.programTitle}: {row.loop.action}
				</span>
				<span className="pnl-meta">{clock(row.at)}</span>
			</li>
		);
	return (
		<li>
			<details className="pnl-log">
				<summary>
					<span className="pnl-log-outcome">
						<Dot tone={tone} />
						{label}
					</span>
					<span className="pnl-log-ask">
						<span className="block pnl-truncate">
							{stripMarkdown(classification.topic || question)}
						</span>
						{row.reply && (
							<span className="block pnl-soft pnl-truncate">
								{row.unaccounted
									? 'High risk, and no answer is on record. Open the chat to see what happened.'
									: row.reply}
							</span>
						)}
						<span className="pnl-meta">{row.agentName}</span>
					</span>
					<span className="pnl-log-when pnl-meta" title={new Date(row.at).toLocaleString()}>
						{clock(row.at)}
						<ChevronRight className="w-4 h-4" aria-hidden="true" />
					</span>
				</summary>
				<div className="pnl-log-body">
					<div>
						<div className="pnl-meta">Why</div>
						{/* The rating explains itself; the general sentence would only repeat it. */}
						{!(highRisk && /reads as high risk/.test(row.why)) && `${row.why} `}
						{highRisk && explainHighRisk(question)}
						{row.outcome === 'failed' &&
							(row.movedOn
								? ' The chat has moved on since, so it was not sent again.'
								: ' It is under Only you.')}
					</div>
					{question !== classification.topic && (
						<div>
							<div className="pnl-meta mb-1">What {row.agentName} asked</div>
							<div className="pnl-well pnl-quote">{stripMarkdown(question)}</div>
						</div>
					)}
					{row.sent && (
						<div>
							<div className="pnl-meta mb-1">Reply sent</div>
							<div className="pnl-well pnl-quote">{row.sent}</div>
						</div>
					)}
					{record.drive?.changed && (
						<div>
							<div className="pnl-meta mb-1">Preference updated</div>
							<div className="pnl-well pnl-quote">{record.drive.changed}</div>
						</div>
					)}
					{changing && (
						<ChangeAnswer
							id={record.id}
							question={record.drive?.decided ?? question}
							onClose={() => setChanging(false)}
						/>
					)}
					{record.error && (
						<details className="pnl-more">
							<summary>Technical details</summary>
							<code className="pnl-detail">{record.error}</code>
						</details>
					)}
					<div className="pnl-actions -ml-2">
						{waiting && (
							<PnlButton className="ml-2" onClick={() => onAnswer(row.id)}>
								{row.outcome === 'unconfirmed' ? 'Show it under Only you' : 'Answer it'}
							</PnlButton>
						)}
						{row.canOpen && (
							<PnlButton kind="quiet" onClick={() => onOpen(record.agentId, record.tabId)}>
								Open chat
							</PnlButton>
						)}
						{record.drive?.outcome === 'send' && !record.drive.changed && !changing && (
							<PnlButton kind="quiet" onClick={() => setChanging(true)}>
								Answer differently next time
							</PnlButton>
						)}
						{rule ? (
							<PnlButton kind="quiet" title={ruleTitle(rule)} onClick={() => onEditRule(rule)}>
								Open the rule
							</PnlButton>
						) : (
							!record.drive &&
							classification.risk !== 'high' &&
							classification.kind !== 'none' && (
								<PnlButton kind="quiet" onClick={() => onMakeRule(record, row.sent ?? '')}>
									Make a rule
								</PnlButton>
							)
						)}
					</div>
				</div>
			</details>
		</li>
	);
}

export function HistoryPage({
	theme,
	decisions,
	rules,
	programs,
	openIds,
	incomplete,
	filter,
	onFilter,
	onAnswer,
	onOpen,
	onMakeRule,
	onEditRule,
}: {
	theme: Theme;
	decisions: readonly PianolaDecisionRecord[];
	rules: readonly PianolaRule[];
	programs: readonly PianolaProgram[];
	/** Decisions "Only you" still lists. */
	openIds: ReadonlySet<string>;
	/** The log could not be read, so an empty one proves nothing. */
	incomplete: boolean;
	filter: HistoryFilter;
	onFilter: (filter: HistoryFilter) => void;
	/** Go to the card that takes the answer. */
	onAnswer: (id: string) => void;
	onOpen: (agentId: string, tabId?: string) => void;
	onMakeRule: (record: PianolaDecisionRecord, answer: string) => void;
	onEditRule: (rule: PianolaRule) => void;
}) {
	const sessions = useSessionStore((store) => store.sessions);
	const [query, setQuery] = useState('');
	const rows = useMemo(
		() => deriveHistory(decisions, sessions, { rules, programs, openIds }),
		[decisions, sessions, rules, programs, openIds]
	);
	const shown = useMemo(() => filterHistory(rows, filter, query), [rows, filter, query]);
	const undelivered = useMemo(() => filterHistory(rows, 'undelivered', '').length, [rows]);
	const pager = usePagination(shown, PAGE_SIZE, `${filter}:${query}`);

	const days = new Map<string, HistoryRow[]>();
	for (const row of pager.pageItems) {
		const day = dayOf(row.at);
		days.set(day, [...(days.get(day) ?? []), row]);
	}

	if (rows.length === 0)
		return incomplete ? null : (
			<div className="pnl-all-clear" data-tone="off">
				<div>
					<h3>No decisions recorded yet</h3>
					<p>
						Once Pianola handles or escalates a turn, every decision appears here on your timeline.
					</p>
				</div>
			</div>
		);
	return (
		<>
			<PianoRoll
				decisions={decisions}
				rows={rows}
				variant="full"
				activeFilter={filter}
				onSelectFilter={onFilter}
			/>
			<div className="pnl-toolbar">
				<SegmentedControl
					theme={theme}
					ariaLabel="Show"
					value={filter}
					onChange={onFilter}
					options={[
						{ value: 'all', label: 'All' },
						{ value: 'yours', label: 'To you' },
						{ value: 'answered', label: 'Answered' },
						{
							value: 'undelivered',
							label: undelivered > 0 ? `Not delivered (${undelivered})` : 'Not delivered',
						},
						{ value: 'ignored', label: 'No action' },
					]}
				/>
				<div className="min-w-0 flex-1 basis-48">
					<FilterInput
						theme={theme}
						value={query}
						onChange={setQuery}
						placeholder="Search questions, replies and agents"
						width="100%"
					/>
				</div>
				{pager.isPaginated && (
					<Pager
						theme={theme}
						page={pager.page}
						totalPages={pager.totalPages}
						onPrev={pager.prevPage}
						onNext={pager.nextPage}
						canGoPrev={pager.canGoPrev}
						canGoNext={pager.canGoNext}
						ariaLabel="History pages"
					/>
				)}
			</div>
			{shown.length === 0 ? (
				<p className="pnl-soft">Nothing matches.</p>
			) : (
				[...days].map(([day, entries]) => (
					<section key={day} className="pnl-day" aria-label={day}>
						<h3>{day}</h3>
						<ul className="pnl-rows">
							{entries.map((row) => (
								<LogEntry
									key={row.id}
									row={row}
									waiting={openIds.has(row.id)}
									onAnswer={onAnswer}
									onOpen={onOpen}
									onMakeRule={onMakeRule}
									onEditRule={onEditRule}
								/>
							))}
						</ul>
					</section>
				))
			)}
		</>
	);
}
