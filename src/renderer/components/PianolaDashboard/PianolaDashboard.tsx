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
import {
	CheckCircle2,
	ChevronRight,
	MoreHorizontal,
	Pause,
	PauseCircle,
	Play,
	RotateCw,
} from 'lucide-react';
import type { PianolaDecisionRecord } from '../../../shared/pianola/storage';
import type { PianolaRule } from '../../../shared/pianola/types';
import { formatRelativeTime } from '../../../shared/formatters';
import { useSessionStore } from '../../stores/sessionStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { notifyToast } from '../../stores/notificationStore';
import { useUIStore, type PianolaPage } from '../../stores/uiStore';
import { ipcErrorMessage } from '../../utils/ipcErrorMessage';
import type { Theme } from '../../types';
import { Dot, FailureNotice, PnlButton } from './controls';
import { DamagedFiles, useDamagedFiles } from './DamagedFiles';
import { deriveHistory, recentActivity, type HistoryFilter } from './history';
import { HistoryPage } from './HistoryPage';
import { MemoryPage } from './MemoryPage';
import { Instructions, useInstructions } from './Instructions';
import { NeedsYou } from './NeedsYou';
import { PianoRoll } from './PianoRoll';
import { StartPage } from './StartPage';
import type { PianolaPrStatus } from '../../../main/pianola/pianola-pr-watch';
import { Away, Finished, Goals, Moving, OpenPullRequests, OutcomeBox } from './Work';
import { Reader, ReaderProblem } from './Reader';
import { ProgramsPage } from './ProgramsPage';
import { RuleEditor } from './RuleEditor';
import { RulesApproval } from './RulesApproval';
import { ruleFromAsk } from './ruleText';
import { RulesPage } from './RulesPage';
import {
	cannotRead,
	refreshPianolaFeed,
	usePianolaFeedPolling,
	usePianolaFeedStore,
	usePianolaStatus,
} from './usePianolaFeed';
import { usePianolaRules } from './usePianolaRules';
import { usePianolaSupervisor } from './usePianolaSupervisor';
import type { WatchList as WatchListData } from './watch';
import { restartList, WatchList } from './WatchList';
import { WatchPickerDialog } from './WatchPicker';
import './pianola.css';

interface PianolaDashboardProps {
	theme: Theme;
	onJumpToAgent: (sessionId: string, tabId?: string) => void;
}

const DAY_MS = 86_400_000;
/** After this, waiting quietly is no longer an answer. */
const SLOW_LOAD_MS = 5000;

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
	const autoFixEnabled = useSettingsStore((state) => state.pianolaAutoFixEnabled);
	const setAutoFixEnabled = useSettingsStore((state) => state.setPianolaAutoFixEnabled);
	const supervisor = usePianolaSupervisor();
	const status = usePianolaStatus();
	const { state, overview, coverage, driving, held, judgeDown, needs, portfolio, tasksHeld } =
		status;
	const { entries, chats, away } = status;
	const instructions = useInstructions();
	const [offering, setOffering] = useState(false);
	useEffect(() => {
		if (driving) setOffering(false);
	}, [driving]);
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
	const [sweeping, setSweeping] = useState(false);
	const [sweepMessage, setSweepMessage] = useState<string | null>(null);
	const [openPrs, setOpenPrs] = useState<PianolaPrStatus[]>([]);
	const [fixingPrs, setFixingPrs] = useState(false);
	const tabsRef = useRef<HTMLDivElement>(null);

	const mountedRef = useRef(true);
	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	const prRequestGenRef = useRef(0);
	const prFixGenRef = useRef(0);
	const refreshPrStatus = useCallback(async (fix = false): Promise<void> => {
		if (!window.maestro.pianola.getPrStatus) return;
		const gen = ++prRequestGenRef.current;
		const fixGen = fix ? ++prFixGenRef.current : 0;
		if (fix) setFixingPrs(true);
		try {
			const res = await window.maestro.pianola.getPrStatus(fix ? { fix: true } : undefined);
			if (!mountedRef.current) return;
			if (gen === prRequestGenRef.current) {
				setOpenPrs(res.prs);
			}
			if (fix && fixGen === prFixGenRef.current) {
				const parts: string[] = [];
				if (res.dispatchedFixes.length > 0) {
					parts.push(
						`Dispatched CI fix prompts for ${res.dispatchedFixes.map((f) => `PR #${f.prNumber}`).join(', ')}.`
					);
				}
				if (res.skippedFixes && res.skippedFixes.length > 0) {
					parts.push(
						res.skippedFixes.map((s) => `PR #${s.prNumber} skipped: ${s.reason}.`).join(' ')
					);
				}
				if (parts.length > 0) {
					setSweepMessage(parts.join(' '));
				} else if (!res.prs.some((pr) => pr.checksFailed > 0)) {
					setSweepMessage('No failing PRs needed a CI fix dispatch.');
				} else {
					setSweepMessage('Could not dispatch CI fixes for failing PRs.');
				}
			}
		} catch (err) {
			if (fix && mountedRef.current && fixGen === prFixGenRef.current) {
				notifyToast({
					color: 'red',
					title: 'Could not dispatch CI fix',
					message: ipcErrorMessage(err),
				});
			}
		} finally {
			if (fix && mountedRef.current && fixGen === prFixGenRef.current) setFixingPrs(false);
		}
	}, []);

	useEffect(() => {
		if (!driving) {
			prRequestGenRef.current += 1;
			prFixGenRef.current += 1;
			setOpenPrs([]);
			setFixingPrs(false);
			return;
		}
		void refreshPrStatus(false);
		const timer = setInterval(() => void refreshPrStatus(false), 60_000);
		return () => {
			prRequestGenRef.current += 1;
			prFixGenRef.current += 1;
			clearInterval(timer);
		};
	}, [driving, refreshPrStatus]);

	const runSweep = useCallback(async (): Promise<void> => {
		if (!supervisor.sweepWaiting || sweeping) return;
		setSweeping(true);
		setSweepMessage(null);
		try {
			const result = await supervisor.sweepWaiting();
			await refreshPianolaFeed();
			const errorNote = result.errors?.length
				? ` (${result.errors.length} unreadable chat${result.errors.length === 1 ? '' : 's'} skipped)`
				: '';
			setSweepMessage(
				result.queued > 0
					? `Queued ${result.queued} waiting chat${result.queued === 1 ? '' : 's'} for Pianola.${errorNote}`
					: `${result.reason ?? 'No pre-existing waiting chats needed sweeping.'}${errorNote}`
			);
		} finally {
			setSweeping(false);
		}
	}, [supervisor, sweeping]);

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
		{ id: 'now', label: 'Now' },
		{ id: 'rules', label: 'Instructions', count: suggestionCount },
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
	const unread = driving && supervisor.loaded && cannotRead(supervisor.reader);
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
		activity.judged > 0 ? `${activity.judged} answered automatically` : '',
		activity.undelivered > 0 ? `${activity.undelivered} not delivered` : '',
		activity.ignored > 0 ? `${activity.ignored} skipped by rule` : '',
	].filter(Boolean);

	// Starting again would fail the same way until the file is repaired.
	const unreadable = damaged.files.some((file) => file.id === 'decisions');
	const restartableLists = overview.lists.filter((list) => list.restartable);
	const primary: ReactNode = state.kind === 'stopped' &&
		restartableLists.length > 0 &&
		!unreadable && (
			<PnlButton
				kind="primary"
				onClick={() =>
					void Promise.all(restartableLists.map((list) => restartList(supervisor, list)))
				}
			>
				<RotateCw className="w-3.5 h-3.5" aria-hidden="true" />
				Restart
			</PnlButton>
		);
	const pausedLists = overview.lists.filter((list) => !list.target.enabled);
	const resume: ReactNode = state.kind === 'paused' && pausedLists.length > 0 && (
		<PnlButton
			kind="primary"
			onClick={() =>
				void Promise.all(pausedLists.map((list) => supervisor.setEnabled(list.target.id, true)))
			}
		>
			<Play className="w-3.5 h-3.5" aria-hidden="true" />
			Resume
		</PnlButton>
	);
	const activeLists = overview.lists.filter((list) => list.target.enabled);

	const nothing = readError
		? 'Pianola cannot tell whether an agent waits. Check your chats until this is fixed.'
		: state.kind === 'paused' || state.kind === 'stopped' || state.kind === 'restarting'
			? ''
			: driving
				? 'All clear. Pianola is handling routine turns automatically.'
				: 'Nothing needs you.';
	const included = [
		`${overview.agentCount} ${overview.agentCount === 1 ? 'agent' : 'agents'}`,
		...(coverage.leftOut.length > 0 ? [`${coverage.leftOut.length} left out`] : []),
		...(coverage.mode === 'everything' && coverage.seenOnly.length > 0
			? [`${coverage.seenOnly.length} on another machine`]
			: []),
	].join(', ');

	const canSwitchMode =
		ready &&
		!unwatched &&
		state.kind !== 'unknown' &&
		state.kind !== 'stopped' &&
		supervisor.canConfigure &&
		overview.lists.length > 0;
	const currentMode: 'autopilot' | 'watch' | 'paused' | 'rules' =
		state.kind === 'paused'
			? 'paused'
			: driving
				? 'autopilot'
				: held === 'only-watch'
					? 'watch'
					: 'rules';
	const switchMode = (next: 'autopilot' | 'watch' | 'paused'): void => {
		if (next === currentMode) return;
		if (next === 'paused') {
			void Promise.all(activeLists.map((list) => supervisor.setEnabled(list.target.id, false)));
			return;
		}
		const shouldResume = state.kind === 'paused' && pausedLists.length > 0;
		const resumePaused = (): Promise<unknown> =>
			shouldResume
				? Promise.all(pausedLists.map((list) => supervisor.setEnabled(list.target.id, true)))
				: Promise.resolve();
		if (next === 'autopilot') {
			void resumePaused().then(() => supervisor.setDrive(true));
		} else {
			void supervisor.setDrive(false).then((refusal) => {
				if (!refusal) return resumePaused();
			});
		}
	};

	const showSweepBanner =
		current === 'now' &&
		ready &&
		!unwatched &&
		!offering &&
		driving &&
		supervisor.canConfigure &&
		!!supervisor.sweepWaiting &&
		needs.earlier.length > 0;

	const scrollToSection = (id: string): void => {
		if (current !== 'now') goTo('now');
		requestAnimationFrame(() => {
			const el = document.getElementById(id);
			if (el) {
				if (el instanceof HTMLDetailsElement) el.open = true;
				el.scrollIntoView({ behavior: 'smooth', block: 'start' });
			}
		});
	};

	const hasRightRail =
		portfolio.goals.length > 0 || openPrs.length > 0 || chats.finished.length > 0;

	const handledToday = activity.byRules + activity.judged;

	const coverageSection = (
		<div className="pnl-coverage-box">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<details id="pnl-sec-coverage" className="pnl-who min-w-0 flex-1">
					<summary>
						<ChevronRight className="w-3.5 h-3.5" aria-hidden="true" />
						<span>Watching {included}</span>
					</summary>
					<WatchList
						theme={theme}
						overview={overview}
						coverage={coverage}
						known={state.kind !== 'unknown' && !readError}
						tasks={portfolio.stuckTasks}
						needs={needs}
						supervisor={supervisor}
						onOpen={onJumpToAgent}
						onEdit={(list) => setPicking({ list })}
					/>
				</details>
				{driving && supervisor.canConfigure && supervisor.sweepWaiting && !showSweepBanner && (
					<PnlButton kind="quiet" disabled={sweeping} onClick={() => void runSweep()}>
						{sweeping ? 'Sweeping...' : 'Sweep waiting'}
					</PnlButton>
				)}
			</div>
		</div>
	);

	return (
		<div data-pianola-dashboard className="pnl flex-1 min-h-0">
			<div className="pnl-scroll scrollbar-thin">
				<div className="pnl-header" data-unwatched={unwatched || undefined}>
					<header className="pnl-status" data-state={state.kind} hidden={unwatched}>
						<div className="pnl-status-text">
							<div className="pnl-status-title-row">
								<h2 role="status">
									<Dot tone={!ready ? 'busy' : unread ? 'warn' : state.tone} />
									{!ready
										? 'Loading Pianola'
										: unread
											? 'Finished turns wait to be read'
											: state.headline}
								</h2>
								{ready && !unwatched && (
									<PianoRoll
										decisions={decisions}
										variant="compact"
										onOpenHistory={() => goTo('history')}
									/>
								)}
							</div>
							{ready && state.detail && <p className="pnl-status-sub">{state.detail}</p>}
						</div>
						{ready && !unwatched && state.kind !== 'unknown' && (
							<div className="pnl-status-controls">
								{primary || (!canSwitchMode && resume)}
								{canSwitchMode && (
									<div
										className="pnl-mode-switch"
										role="group"
										aria-label="Pianola mode"
										data-testid="pnl-mode-switch"
									>
										<button
											type="button"
											className="pnl-mode-btn"
											aria-pressed={currentMode === 'autopilot'}
											title="Pianola reads finished turns, answers routine questions, and keeps agents moving."
											onClick={() => switchMode('autopilot')}
										>
											Autopilot
										</button>
										<button
											type="button"
											className="pnl-mode-btn"
											aria-pressed={currentMode === 'watch'}
											title="Watch agents and surface escalations without sending automatic replies."
											onClick={() => switchMode('watch')}
										>
											Watch
										</button>
										<button
											type="button"
											className="pnl-mode-btn"
											aria-pressed={currentMode === 'paused'}
											title="Pause all Pianola monitoring."
											onClick={() => switchMode('paused')}
										>
											Paused
										</button>
									</div>
								)}
								{(!canSwitchMode || coverage.mode !== 'everything') && (
									<>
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
											{!canSwitchMode && activeLists.length > 0 && state.kind !== 'stopped' && (
												<PnlButton
													onClick={() =>
														void Promise.all(
															activeLists.map((list) =>
																supervisor.setEnabled(list.target.id, false)
															)
														)
													}
												>
													<Pause className="w-3.5 h-3.5" aria-hidden="true" />
													Pause
												</PnlButton>
											)}
											{coverage.mode !== 'everything' && supervisor.canConfigure && (
												<PnlButton kind="primary" onClick={() => setOffering(true)}>
													Monitor all
												</PnlButton>
											)}
											{coverage.mode !== 'everything' && (
												<PnlButton onClick={() => setPicking({ list: only ?? undefined })}>
													{only || overview.lists.length === 0 ? 'Choose agents' : 'Add a list'}
												</PnlButton>
											)}
										</div>
									</>
								)}
							</div>
						)}
					</header>

					{ready && !unwatched && !offering && (
						<div className="pnl-pulse-strip" role="group" aria-label="Live fleet pulse">
							<button
								type="button"
								className="pnl-pulse-btn"
								data-tone="warn"
								data-active={entries.length > 0 || undefined}
								data-zero={entries.length === 0 || undefined}
								onClick={() => scrollToSection('pnl-sec-needs')}
							>
								<Dot tone={entries.length > 0 ? 'warn' : 'off'} />
								<strong>{entries.length}</strong>
								<span>{entries.length === 1 ? 'needs you' : 'need you'}</span>
							</button>
							<button
								type="button"
								className="pnl-pulse-btn"
								data-tone="busy"
								data-active={chats.moving.length > 0 || undefined}
								data-zero={chats.moving.length === 0 || undefined}
								onClick={() => scrollToSection('pnl-sec-moving')}
							>
								<Dot tone={chats.moving.length > 0 ? 'busy' : 'off'} />
								<strong>{chats.moving.length}</strong>
								<span>working</span>
							</button>
							<button
								type="button"
								className="pnl-pulse-btn"
								data-tone="on"
								data-active={chats.finished.length > 0 || undefined}
								data-zero={chats.finished.length === 0 || undefined}
								onClick={() => scrollToSection('pnl-sec-finished')}
							>
								<Dot tone={chats.finished.length > 0 ? 'on' : 'off'} />
								<strong>{chats.finished.length}</strong>
								<span>ready to ship</span>
							</button>
							<button
								type="button"
								className="pnl-pulse-btn"
								data-zero={overview.agentCount === 0 || undefined}
								onClick={() => scrollToSection('pnl-sec-coverage')}
							>
								<strong>{overview.agentCount}</strong>
								<span>watched</span>
							</button>
							<span className="pnl-pulse-spacer" aria-hidden="true" />
							{isWatching && !error && (
								<span className="pnl-pulse-fresh">
									{did.length > 0 ? (
										<button
											type="button"
											className="pnl-link"
											onClick={() => showHistory(activity.undelivered > 0 ? 'undelivered' : 'all')}
										>
											24h: {did.join(', ')}
										</button>
									) : checked.length > 0 ? (
										`Checked ${formatRelativeTime(Math.min(...checked), { includeSeconds: true })}`
									) : null}
								</span>
							)}
						</div>
					)}

					<div
						ref={tabsRef}
						className="pnl-tabs"
						role="tablist"
						aria-label="Pianola"
						onKeyDown={onTabKey}
					>
						{pages.map((entry) => {
							const badge =
								entry.id === 'now'
									? entries.length > 0
										? entries.length
										: undefined
									: entry.count;
							return (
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
									{!!badge && ready && <span className="pnl-count">{badge}</span>}
								</button>
							);
						})}
					</div>
				</div>

				<div
					id="pnl-panel"
					className="pnl-page-body"
					role="tabpanel"
					aria-labelledby={`pnl-tab-${current}`}
				>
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
					{current === 'now' && ready && (unwatched || offering) && (
						<StartPage
							key={instructions.saved ? 'ready' : 'loading'}
							theme={theme}
							status={status}
							supervisor={supervisor}
							instructions={instructions}
							onOpen={onJumpToAgent}
							onCancel={offering ? () => setOffering(false) : undefined}
						/>
					)}
					{current === 'now' && ready && !unwatched && !offering && (
						<div className="pnl-deck" data-has-rail={hasRightRail ? 'true' : undefined}>
							<div className="pnl-deck-main">
								{away && <Away away={away} onOpen={onJumpToAgent} />}
								{driving && <ReaderProblem reader={supervisor.reader} />}
								{showSweepBanner && (
									<div className="pnl-offer" data-testid="pnl-sweep-banner">
										<p>
											{needs.earlier.length === 1
												? '1 waiting chat from before Autopilot.'
												: `${needs.earlier.length} waiting chats from before Autopilot.`}{' '}
											Sweep to handle {needs.earlier.length === 1 ? 'it' : 'them'} now.
										</p>
										<PnlButton kind="primary" disabled={sweeping} onClick={() => void runSweep()}>
											{sweeping ? 'Sweeping...' : 'Sweep waiting chats'}
										</PnlButton>
									</div>
								)}
								{sweepMessage && (
									<p className="pnl-meta" role="status">
										{sweepMessage}
									</p>
								)}
								{!driving &&
									held !== 'only-watch' &&
									state.kind !== 'paused' &&
									supervisor.canConfigure &&
									!readError && (
										<div className="pnl-offer">
											<p>
												Pianola answers only what your rules cover right now. Turn on Autopilot to
												handle other routine questions automatically.
											</p>
											<PnlButton kind="primary" onClick={() => setOffering(true)}>
												Turn on Autopilot
											</PnlButton>
										</div>
									)}
								<div id="pnl-sec-needs">
									{entries.length > 0 ? (
										<NeedsYou
											theme={theme}
											entries={entries}
											approval={
												<RulesApproval
													supervisor={supervisor}
													held={tasksHeld}
													rules={rules.rules}
													waiting={portfolio.waiting}
												/>
											}
											decisions={decisions}
											rules={rules.rules}
											focusId={focusId}
											onOpen={onJumpToAgent}
											onMakeRule={makeRule}
											onEditRule={editRule}
										/>
									) : (
										nothing && (
											<div
												className="pnl-all-clear"
												data-tone={state.kind === 'paused' ? 'off' : 'on'}
											>
												<span className="pnl-all-clear-icon" aria-hidden="true">
													{state.kind === 'paused' ? (
														<PauseCircle className="w-4 h-4" />
													) : (
														<CheckCircle2 className="w-4 h-4" />
													)}
												</span>
												<div>
													<h3>Nothing needs your decision</h3>
													<p>
														{nothing}
														{handledToday > 0
															? ` Handled ${handledToday} routine ${handledToday === 1 ? 'turn' : 'turns'} in the last 24 hours.`
															: ''}
													</p>
												</div>
											</div>
										)
									)}
								</div>
								<div id="pnl-sec-moving">
									<Moving chats={chats} onOpen={onJumpToAgent} />
								</div>
								{!hasRightRail && coverageSection}
							</div>

							{hasRightRail && (
								<aside className="pnl-deck-rail" aria-label="Fleet progress and coverage">
									<Goals goals={portfolio.goals} sessions={sessions} onOpen={onJumpToAgent} />
									<OpenPullRequests
										prs={openPrs}
										fixing={fixingPrs}
										autoFixEnabled={autoFixEnabled}
										onEnableAutoFix={() => {
											void setAutoFixEnabled(true)
												.then(() =>
													setSweepMessage(
														'Automatic repairs enabled for failing PR CI checks and task plans.'
													)
												)
												.catch((err: unknown) =>
													notifyToast({
														color: 'red',
														title: 'Pianola',
														message: `Could not enable automatic repairs: ${ipcErrorMessage(err)}`,
													})
												);
										}}
										onFixFailing={() => void refreshPrStatus(true)}
										onOpen={onJumpToAgent}
									/>
									<div id="pnl-sec-finished">
										<Finished chats={chats} onOpen={onJumpToAgent} />
									</div>
									{coverageSection}
								</aside>
							)}
						</div>
					)}
					{current === 'rules' && ready && (
						<div className="pnl-stack">
							<div className="pnl-instructions-grid">
								<Instructions
									state={instructions}
									decisions={decisions}
									driven={driving ? sessions.filter(({ id }) => coverage.seen.has(id)) : []}
									canEdit={supervisor.canConfigure}
								/>
								{driving && <Reader supervisor={supervisor} decisions={decisions} />}
							</div>
							<RulesPage
								theme={theme}
								state={rules}
								supervisor={supervisor}
								judgeName={judgeName}
								judgeDown={judgeDown}
								driving={driving}
								onlyWatching={held === 'only-watch'}
								explained={damaged.files.length > 0 || !!readError}
								decisions={decisions}
								onEdit={editRule}
								onMakeRule={makeRule}
								onUndelivered={() => showHistory('undelivered')}
								onOpen={onJumpToAgent}
							/>
						</div>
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
							held={held}
							onShowNeeds={() => goTo('now')}
							onOpen={onJumpToAgent}
						/>
					)}
				</div>
			</div>

			{current === 'now' && ready && driving && !offering && (
				<div className="pnl-composer scrollbar-thin">
					<OutcomeBox />
				</div>
			)}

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
