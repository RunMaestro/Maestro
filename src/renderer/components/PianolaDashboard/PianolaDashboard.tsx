/**
 * Pianola's workspace: the one home for watching, answering, rules, history and
 * memory. It sits in the pinned Pianola agent, next to its chat.
 *
 * The header answers "is it on, and what does it need from me" on every page.
 */

import {
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
	type KeyboardEvent,
	type ReactNode,
} from 'react';
import { MoreHorizontal, Pause, Play, RotateCw } from 'lucide-react';
import type { PianolaDecisionRecord } from '../../../shared/pianola/storage';
import type { PianolaRule } from '../../../shared/pianola/types';
import { formatRelativeTime } from '../../../shared/formatters';
import { useSessionStore } from '../../stores/sessionStore';
import { useUIStore, type PianolaPage } from '../../stores/uiStore';
import type { Theme } from '../../types';
import { Dot, FailureNotice, PnlButton } from './controls';
import { DamagedFiles, useDamagedFiles } from './DamagedFiles';
import { deriveHistory, recentActivity, type HistoryFilter } from './history';
import { HistoryPage } from './HistoryPage';
import { MemoryPage } from './MemoryPage';
import { NeedsYou } from './NeedsYou';
import { ProgramsPage } from './ProgramsPage';
import { RuleEditor } from './RuleEditor';
import { RulesApproval } from './RulesApproval';
import { ruleFromAsk } from './ruleText';
import { RulesPage } from './RulesPage';
import type { SupervisorKind } from './supervisorState';
import {
	refreshPianolaFeed,
	usePianolaFeedPolling,
	usePianolaFeedStore,
	usePianolaStatus,
} from './usePianolaFeed';
import { usePianolaRules } from './usePianolaRules';
import { usePianolaSupervisor } from './usePianolaSupervisor';
import type { WatchList as WatchListData } from './watch';
import { restartList, WatchList } from './WatchList';
import { WatchPicker, WatchPickerDialog } from './WatchPicker';
import './pianola.css';

interface PianolaDashboardProps {
	theme: Theme;
	onJumpToAgent: (sessionId: string, tabId?: string) => void;
}

const DAY_MS = 86_400_000;
/** After this, waiting quietly is no longer an answer. */
const SLOW_LOAD_MS = 5000;

/** What an empty "Needs you" means. Only a working watch may call it good news. */
function describeNothing(kind: SupervisorKind, unread: boolean): string {
	if (unread || kind === 'unknown')
		return 'Pianola cannot tell whether an agent is waiting. Check your chats until this is fixed.';
	switch (kind) {
		case 'stopped':
		case 'restarting':
			return 'Nothing was waiting when watching stopped. Check your chats for newer questions.';
		case 'paused':
			return 'Nothing was waiting when you paused. Newer questions wait in their chats.';
		case 'starting':
			return 'No question found so far. Pianola is still starting.';
		default:
			return 'Nothing is waiting. When a watched agent stops to ask you something, the question shows up here and you can answer it in place.';
	}
}

/** Shapes of what is coming, and no number or name that could be wrong. */
function Loading({ onRetry }: { onRetry: () => void }) {
	const [slow, setSlow] = useState(false);
	useEffect(() => {
		const timer = setTimeout(() => setSlow(true), SLOW_LOAD_MS);
		return () => clearTimeout(timer);
	}, []);
	return (
		<div className="pnl-loading">
			<div className="pnl-now" aria-hidden="true">
				<div className="pnl-stack">
					<div className="pnl-ghost" data-shape="card" />
					<div className="pnl-ghost" data-shape="card" />
				</div>
				<div className="pnl-stack">
					<div className="pnl-ghost" />
					<div className="pnl-ghost" />
					<div className="pnl-ghost" />
				</div>
			</div>
			{slow && (
				<div className="pnl-actions" role="status">
					<span>Still loading. The connection is slow.</span>
					<PnlButton onClick={onRetry}>Try again</PnlButton>
				</div>
			)}
		</div>
	);
}

export function PianolaDashboard({ theme, onJumpToAgent }: PianolaDashboardProps) {
	usePianolaFeedPolling('open');
	const { decisions, portfolio: snapshot, loaded, error } = usePianolaFeedStore();
	const sessions = useSessionStore((state) => state.sessions);
	const supervisor = usePianolaSupervisor();
	const { state, overview, judgeDown, needs, portfolio, tasksHeld, count } = usePianolaStatus();
	const rules = usePianolaRules();
	const page = useUIStore((store) => store.pianolaPage);
	const setPage = useUIStore((store) => store.setPianolaPage);
	const refreshRules = rules.refresh;
	useEffect(() => {
		// Suggestions and CLI edits arrive while the workspace stays open.
		if (page === 'rules') void refreshRules();
	}, [page, refreshRules]);
	const [picking, setPicking] = useState<{ list?: WatchListData } | null>(null);
	const [editing, setEditing] = useState<{
		rule: PianolaRule;
		isNew: boolean;
		source?: PianolaDecisionRecord;
	} | null>(null);
	const [filter, setFilter] = useState<HistoryFilter>('all');
	const [focusId, setFocusId] = useState<string>();
	const [toolsOpen, setToolsOpen] = useState(false);
	const tabsRef = useRef<HTMLDivElement>(null);

	const damaged = useDamagedFiles(
		[error, supervisor.error, rules.error, rules.malformed].join('\n')
	);
	const refreshAll = (): void => {
		void refreshPianolaFeed();
		void refreshRules();
		void damaged.check();
		supervisor.refresh();
	};

	const openIds = useMemo(() => new Set(needs.questions.map((question) => question.id)), [needs]);
	const activity = useMemo(
		() =>
			recentActivity(
				deriveHistory(decisions, sessions, { rules: rules.rules, openIds }),
				Date.now() - DAY_MS
			),
		[decisions, sessions, rules.rules, openIds]
	);

	const hasPrograms =
		portfolio.programs.length + portfolio.running.length + portfolio.results.length > 0;
	const suggestionCount = rules.suggestions?.candidates?.length ?? 0;
	const pages: { id: PianolaPage; label: string; count?: number }[] = [
		{ id: 'now', label: 'Now', count },
		{ id: 'rules', label: 'Rules', count: suggestionCount },
		{ id: 'history', label: 'History' },
		{ id: 'memory', label: 'Memory' },
		...(hasPrograms ? [{ id: 'programs' as const, label: 'Programs' }] : []),
	];
	const current = pages.some((entry) => entry.id === page) ? page : 'now';
	const goTo = (next: PianolaPage): void => {
		setFocusId(undefined);
		setPage(next);
	};
	const showHistory = (next: HistoryFilter): void => {
		setFilter(next);
		goTo('history');
	};

	const makeRule = useCallback(
		(record: PianolaDecisionRecord, answer: string) =>
			setEditing({ rule: ruleFromAsk(record, answer, rules.rules), isNew: true, source: record }),
		[rules.rules]
	);
	const editRule = useCallback(
		(rule: PianolaRule, isNew = false) => setEditing({ rule, isNew }),
		[]
	);

	const onTabKey = (event: KeyboardEvent): void => {
		const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
		if (!step) return;
		event.preventDefault();
		const at = pages.findIndex((entry) => entry.id === current);
		const next = (at + step + pages.length) % pages.length;
		goTo(pages[next].id);
		tabsRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
	};

	const ready = loaded && state.kind !== 'loading';
	const readError = error ?? supervisor.error;
	const unwatched = ready && state.kind === 'none';
	// One list is "the" watch, so its switch belongs next to the status.
	const only =
		overview.lists.length === 1 && overview.chats.length === 0 ? overview.lists[0] : null;
	const judges = new Set(overview.lists.flatMap(({ target }) => target.managerAgentId ?? []));
	const judgeName =
		(judges.size === 1 && sessions.find((session) => judges.has(session.id))?.name) || 'Pianola';

	const checked = supervisor.checkpoints.flatMap(({ coverage }) =>
		coverage?.status !== 'paused' && coverage?.censusAt ? [coverage.censusAt] : []
	);
	const isWatching =
		state.kind === 'watching' || state.kind === 'signed-out' || state.kind === 'partly';
	const did = [
		activity.byRules > 0 ? `${activity.byRules} answered by rules` : '',
		activity.judged > 0 ? `${activity.judged} answered by the judge` : '',
		activity.undelivered > 0 ? `${activity.undelivered} not delivered` : '',
		activity.ignored > 0 ? `${activity.ignored} left alone by a rule` : '',
	].filter(Boolean);

	// Starting again would fail the same way until the file is repaired.
	const unreadable = damaged.files.some((file) => file.id === 'decisions');
	const primary: ReactNode = only &&
		state.kind === 'stopped' &&
		only.restartable &&
		!unreadable && (
			<PnlButton kind="primary" onClick={() => void restartList(supervisor, only)}>
				<RotateCw className="w-3.5 h-3.5" aria-hidden="true" />
				Restart
			</PnlButton>
		);
	const resume: ReactNode = only && state.kind === 'paused' && (
		<PnlButton kind="primary" onClick={() => void supervisor.setEnabled(only.target.id, true)}>
			<Play className="w-3.5 h-3.5" aria-hidden="true" />
			Resume
		</PnlButton>
	);

	const needsYou = (
		<NeedsYou
			needs={needs}
			count={count}
			idleText={describeNothing(state.kind, !!readError)}
			asks={portfolio.asks}
			stuckTasks={portfolio.stuckTasks}
			approval={
				tasksHeld.length > 0 && (
					<RulesApproval
						supervisor={supervisor}
						held={tasksHeld}
						rules={rules.rules}
						waiting={portfolio.waiting}
					/>
				)
			}
			decisions={decisions}
			rules={rules.rules}
			focusId={focusId}
			onOpen={onJumpToAgent}
			onMakeRule={makeRule}
			onEditRule={editRule}
		/>
	);

	return (
		<div data-pianola-dashboard className="pnl flex-1 min-h-0 overflow-y-auto scrollbar-thin">
			<div className="pnl-page">
				<header className="pnl-status" data-state={state.kind}>
					<div className="pnl-status-text">
						<h2 role="status">
							<Dot tone={ready ? state.tone : 'busy'} />
							{ready ? state.headline : 'Loading Pianola'}
						</h2>
						{ready && state.detail && <p className="pnl-soft">{state.detail}</p>}
						{ready && isWatching && !error && (
							<p className="pnl-meta">
								{checked.length > 0 &&
									`Checked ${formatRelativeTime(Math.min(...checked), { includeSeconds: true })}. `}
								{did.length > 0 && (
									<button
										type="button"
										className="pnl-link"
										onClick={() => showHistory(activity.undelivered > 0 ? 'undelivered' : 'all')}
									>
										In the last 24 hours: {did.join(', ')}
									</button>
								)}
							</p>
						)}
					</div>
					{ready && !unwatched && state.kind !== 'unknown' && (
						<>
							{primary || resume}
							<PnlButton
								className="pnl-tools-toggle"
								aria-label="Watching options"
								aria-expanded={toolsOpen}
								aria-controls="pnl-tools"
								onClick={() => setToolsOpen((open) => !open)}
							>
								<MoreHorizontal className="w-4 h-4" aria-hidden="true" />
								Options
							</PnlButton>
							<div
								id="pnl-tools"
								className="pnl-actions pnl-tools"
								data-open={toolsOpen || undefined}
							>
								{only?.target.enabled && state.kind !== 'stopped' && (
									<PnlButton onClick={() => void supervisor.setEnabled(only.target.id, false)}>
										<Pause className="w-3.5 h-3.5" aria-hidden="true" />
										Pause
									</PnlButton>
								)}
								<PnlButton onClick={() => setPicking({ list: only ?? undefined })}>
									{only || overview.lists.length === 0 ? 'Choose agents' : 'Add a list'}
								</PnlButton>
							</div>
						</>
					)}
				</header>

				<div
					ref={tabsRef}
					className="pnl-tabs"
					role="tablist"
					aria-label="Pianola"
					onKeyDown={onTabKey}
				>
					{pages.map((entry) => (
						<button
							key={entry.id}
							type="button"
							role="tab"
							id={`pnl-tab-${entry.id}`}
							className="pnl-tab"
							aria-selected={entry.id === current}
							aria-controls="pnl-panel"
							tabIndex={entry.id === current ? 0 : -1}
							onClick={() => goTo(entry.id)}
						>
							{entry.label}
							{!!entry.count && ready && <span className="pnl-count">{entry.count}</span>}
						</button>
					))}
				</div>

				<div id="pnl-panel" role="tabpanel" aria-labelledby={`pnl-tab-${current}`}>
					{current !== 'memory' && (
						<DamagedFiles
							theme={theme}
							files={damaged.files}
							canRepair={supervisor.canConfigure || !!supervisor.error}
							onChanged={refreshAll}
						/>
					)}
					{current !== 'memory' && readError && damaged.files.length === 0 && (
						<div className="mb-5">
							<FailureNotice
								what="Some of Pianola's data could not be read, so this may be out of date"
								error={readError}
								action={<PnlButton onClick={refreshAll}>Try again</PnlButton>}
							/>
						</div>
					)}
					{!ready && current !== 'memory' && <Loading onRetry={refreshAll} />}
					{current === 'now' && unwatched && (
						<div className="max-w-xl">
							{count > 0 && <div className="mb-8">{needsYou}</div>}
							<p>
								Pianola keeps an eye on the agents you choose. When one stops to ask you something,
								the question shows up here and you answer it in place.
							</p>
							<p className="pnl-soft mt-2 mb-5">
								It replies by itself only where you allowed it: when a rule of yours fits, or from a
								decision profile once you have one. High-risk questions always come to you.
							</p>
							{supervisor.canConfigure && <h3 className="mb-1">Which agents should it watch?</h3>}
							<WatchPicker theme={theme} supervisor={supervisor} onSaved={() => undefined} />
						</div>
					)}
					{current === 'now' && ready && !unwatched && (
						<div className="pnl-now">
							{needsYou}
							<WatchList
								theme={theme}
								overview={overview}
								known={state.kind !== 'unknown' && !readError}
								tasks={portfolio.stuckTasks}
								needs={needs}
								supervisor={supervisor}
								onOpen={onJumpToAgent}
								onEdit={(list) => setPicking({ list })}
							/>
						</div>
					)}
					{current === 'rules' && ready && (
						<RulesPage
							theme={theme}
							state={rules}
							supervisor={supervisor}
							judgeName={judgeName}
							judgeDown={judgeDown}
							explained={damaged.files.length > 0 || !!readError}
							decisions={decisions}
							onEdit={editRule}
							onMakeRule={makeRule}
							onUndelivered={() => showHistory('undelivered')}
							onOpen={onJumpToAgent}
						/>
					)}
					{current === 'history' && ready && (
						<HistoryPage
							theme={theme}
							decisions={decisions}
							rules={rules.rules}
							programs={snapshot.programs}
							openIds={openIds}
							incomplete={!!readError}
							filter={filter}
							onFilter={setFilter}
							onAnswer={(id) => {
								goTo('now');
								setFocusId(id);
							}}
							onOpen={onJumpToAgent}
							onMakeRule={makeRule}
							onEditRule={editRule}
						/>
					)}
					{current === 'memory' && <MemoryPage theme={theme} />}
					{current === 'programs' && ready && (
						<ProgramsPage
							portfolio={portfolio}
							onShowNeeds={() => goTo('now')}
							onOpen={onJumpToAgent}
						/>
					)}
				</div>
			</div>

			{picking && (
				<WatchPickerDialog
					theme={theme}
					supervisor={supervisor}
					target={picking.list?.target}
					onClose={() => setPicking(null)}
				/>
			)}
			{editing && (
				<RuleEditor
					key={editing.rule.id}
					theme={theme}
					rule={editing.rule}
					isNew={editing.isNew}
					source={editing.source}
					rules={rules.rules}
					decisions={decisions}
					onSave={rules.saveRule}
					onClose={() => setEditing(null)}
				/>
			)}
		</div>
	);
}
