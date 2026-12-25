/** Every decision Pianola made: what was asked, what came of it, and why. */

import { useMemo, useState } from 'react';
import { stripMarkdown } from '../../../shared/markdown';
import type { PianolaOutcome } from '../../../shared/pianola/decision-explain';
import { highRiskEvidence } from '../../../shared/pianola/pianola-risk';
import type { PianolaProgram } from '../../../shared/pianola/pianola-programs';
import type { PianolaDecisionRecord } from '../../../shared/pianola/storage';
import type { PianolaRule } from '../../../shared/pianola/types';
import { formatRelativeTime } from '../../../shared/formatters';
import { usePagination } from '../../hooks/ui/usePagination';
import { useSessionStore } from '../../stores/sessionStore';
import type { Theme } from '../../types';
import { FilterInput } from '../ui/FilterInput';
import { Pager } from '../ui/Pager';
import { SegmentedControl } from '../ui/SegmentedControl';
import { Dot, PnlButton, type Tone } from './controls';
import { deriveHistory, filterHistory, type HistoryFilter, type HistoryRow } from './history';
import { ruleTitle } from './ruleText';

const PAGE_SIZE = 40;

const OUTCOMES: Record<PianolaOutcome, { label: string; tone: Tone }> = {
	waiting: { label: 'Waiting for you', tone: 'warn' },
	unconfirmed: { label: 'Not confirmed', tone: 'bad' },
	deciding: { label: 'Pianola is deciding', tone: 'busy' },
	'answered-by-rule': { label: 'Rule answered', tone: 'on' },
	'answered-by-you': { label: 'You answered', tone: 'on' },
	'answered-by-pianola': { label: 'Pianola answered', tone: 'on' },
	'moved-on': { label: 'Sent to you', tone: 'off' },
	failed: { label: 'Not delivered', tone: 'bad' },
	dismissed: { label: 'Dismissed', tone: 'off' },
	ignored: { label: 'Ignored', tone: 'off' },
	'dry-run': { label: 'Dry run', tone: 'off' },
};

function LogEntry({
	row,
	onOpen,
	onMakeRule,
	onEditRule,
}: {
	row: HistoryRow;
	onOpen: (agentId: string, tabId?: string) => void;
	onMakeRule: (record: PianolaDecisionRecord, answer: string) => void;
	onEditRule: (rule: PianolaRule) => void;
}) {
	const { record, rule } = row;
	const { classification } = record;
	const question = classification.questionText ?? classification.topic;
	const { label, tone } = OUTCOMES[row.outcome];
	const mention = classification.risk === 'high' ? highRiskEvidence(question) : null;
	if (row.loop)
		return (
			<li className="flex items-baseline gap-3 px-1 py-2">
				<span className="min-w-0 flex-1 pnl-truncate">
					{row.loop.programTitle}: {row.loop.action}
				</span>
				<span className="pnl-meta">{formatRelativeTime(row.at)}</span>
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
						<span className="pnl-meta">{row.agentName}</span>
					</span>
					<span className="pnl-meta" title={new Date(row.at).toLocaleString()}>
						{formatRelativeTime(row.at)}
					</span>
				</summary>
				<div className="pnl-log-body">
					<p>
						{row.why}
						{mention && ` It mentions "${mention}".`}
					</p>
					{question !== classification.topic && (
						<div>
							<div className="pnl-meta">What {row.agentName} said</div>
							<div className="pnl-quote">{stripMarkdown(question)}</div>
						</div>
					)}
					{row.sent && (
						<div>
							<div className="pnl-meta">What was sent</div>
							<div className="pnl-quote">{row.sent}</div>
						</div>
					)}
					{record.error && (
						<details className="pnl-more">
							<summary>Technical details</summary>
							<code className="pnl-detail">{record.error}</code>
						</details>
					)}
					<div className="pnl-actions -ml-2">
						{row.canOpen && (
							<PnlButton kind="quiet" onClick={() => onOpen(record.agentId, record.tabId)}>
								Open chat
							</PnlButton>
						)}
						{rule ? (
							<PnlButton kind="quiet" title={ruleTitle(rule)} onClick={() => onEditRule(rule)}>
								Open the rule
							</PnlButton>
						) : (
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
	onOpen,
	onMakeRule,
	onEditRule,
}: {
	theme: Theme;
	decisions: readonly PianolaDecisionRecord[];
	rules: readonly PianolaRule[];
	programs: readonly PianolaProgram[];
	/** Decisions "Needs you" still lists. */
	openIds: ReadonlySet<string>;
	/** The log could not be read, so an empty one proves nothing. */
	incomplete: boolean;
	onOpen: (agentId: string, tabId?: string) => void;
	onMakeRule: (record: PianolaDecisionRecord, answer: string) => void;
	onEditRule: (rule: PianolaRule) => void;
}) {
	const sessions = useSessionStore((store) => store.sessions);
	const [filter, setFilter] = useState<HistoryFilter>('all');
	const [query, setQuery] = useState('');
	const rows = useMemo(
		() => deriveHistory(decisions, sessions, { rules, programs, openIds }),
		[decisions, sessions, rules, programs, openIds]
	);
	const shown = useMemo(() => filterHistory(rows, filter, query), [rows, filter, query]);
	const pager = usePagination(shown, PAGE_SIZE, `${filter}:${query}`);

	if (rows.length === 0)
		return incomplete ? null : (
			<p className="pnl-soft">
				Nothing here yet. Every question Pianola sees from a watched agent is recorded with what it
				did and why.
			</p>
		);
	return (
		<>
			<div className="pnl-toolbar">
				<SegmentedControl
					theme={theme}
					ariaLabel="Show"
					value={filter}
					onChange={setFilter}
					options={[
						{ value: 'all', label: 'All' },
						{ value: 'yours', label: 'Sent to you' },
						{ value: 'answered', label: 'Answered' },
						{ value: 'ignored', label: 'Ignored' },
					]}
				/>
				<div className="min-w-0 flex-1 basis-48">
					<FilterInput
						theme={theme}
						value={query}
						onChange={setQuery}
						placeholder="Search asks and agents"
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
				<ul className="pnl-rows">
					{pager.pageItems.map((row) => (
						<LogEntry
							key={row.id}
							row={row}
							onOpen={onOpen}
							onMakeRule={onMakeRule}
							onEditRule={onEditRule}
						/>
					))}
				</ul>
			)}
		</>
	);
}
