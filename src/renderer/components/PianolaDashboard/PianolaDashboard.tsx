/**
 * Pianola's workspace: the one home for watching, answering, rules, history and
 * memory. It sits in the pinned Pianola agent, next to its chat.
 *
 * The header answers "is it on, and what does it need from me" on every page.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Pause, Play } from 'lucide-react';
import type { PianolaDecisionRecord } from '../../../shared/pianola/storage';
import type { PianolaRule } from '../../../shared/pianola/types';
import { useSessionStore } from '../../stores/sessionStore';
import { useUIStore, type PianolaPage } from '../../stores/uiStore';
import type { Theme } from '../../types';
import { notifyToast } from '../../stores/notificationStore';
import { Dot, FailureNotice, Notice, PnlButton, type Tone } from './controls';
import { HistoryPage } from './HistoryPage';
import { MemoryPage } from './MemoryPage';
import { countNeeds } from './needs';
import { NeedsYou } from './NeedsYou';
import { derivePortfolio } from './programs';
import { ProgramsPage } from './ProgramsPage';
import { RuleEditor } from './RuleEditor';
import { ruleFromAsk } from './ruleText';
import { RulesPage } from './RulesPage';
import {
	refreshPianolaFeed,
	usePianolaFeedPolling,
	usePianolaFeedStore,
	usePianolaNeeds,
} from './usePianolaFeed';
import { usePianolaRules } from './usePianolaRules';
import { usePianolaSupervisor } from './usePianolaSupervisor';
import {
	deriveWatchOverview,
	explainWatchRefusal,
	type WatchList as WatchListData,
	type WatchOverview,
} from './watch';
import { WatchList } from './WatchList';
import { WatchPicker, WatchPickerDialog } from './WatchPicker';
import './pianola.css';

interface PianolaDashboardProps {
	theme: Theme;
	onJumpToAgent: (sessionId: string, tabId?: string) => void;
}

const STATUS_TONE: Record<WatchOverview['status'], Tone> = {
	none: 'off',
	paused: 'off',
	starting: 'busy',
	on: 'on',
	problem: 'bad',
};

function statusLine(overview: WatchOverview): string {
	const agents = `${overview.agentCount} ${overview.agentCount === 1 ? 'agent' : 'agents'}`;
	switch (overview.status) {
		case 'none':
			return 'Not watching anything yet';
		case 'paused':
			return 'Watching is paused';
		case 'starting':
			return `Starting to watch ${agents}`;
		case 'problem':
			return `Watching ${agents}, with a problem`;
		case 'on':
			return overview.agentCount === 0 ? 'Watching for new agents' : `Watching ${agents}`;
	}
}

export function PianolaDashboard({ theme, onJumpToAgent }: PianolaDashboardProps) {
	usePianolaFeedPolling('open');
	const { decisions, portfolio: snapshot, loaded, error } = usePianolaFeedStore();
	const sessions = useSessionStore((state) => state.sessions);
	const supervisor = usePianolaSupervisor();
	const rules = usePianolaRules();
	const page = useUIStore((state) => state.pianolaPage);
	const refreshRules = rules.refresh;
	useEffect(() => {
		// Suggestions and CLI edits arrive while the workspace stays open.
		if (page === 'rules') void refreshRules();
	}, [page, refreshRules]);
	const setPage = useUIStore((state) => state.setPianolaPage);
	const [picking, setPicking] = useState<{ list?: WatchListData } | null>(null);
	const [editing, setEditing] = useState<{ rule: PianolaRule; isNew: boolean } | null>(null);
	const tabsRef = useRef<HTMLDivElement>(null);

	const portfolio = useMemo(() => derivePortfolio(snapshot, sessions), [snapshot, sessions]);
	const { targets, health, checkpoints, watched } = supervisor;
	const overview = useMemo(
		() => deriveWatchOverview(sessions, { targets, health, checkpoints, watched }),
		[sessions, targets, health, checkpoints, watched]
	);
	const untrackedTabIds = useMemo(
		() =>
			new Set(
				checkpoints.flatMap(
					({ coverage }) =>
						coverage?.tabs.filter((tab) => tab.awaitingTurn).map((tab) => tab.tabId) ?? []
				)
			),
		[checkpoints]
	);
	const needs = usePianolaNeeds(untrackedTabIds);
	const waitingAgentIds = useMemo(
		() =>
			new Set(
				[...needs.questions, ...needs.prompts, ...needs.stopped, ...needs.earlier].map(
					(entry) => entry.agentId
				)
			),
		[needs]
	);

	const openIds = useMemo(() => new Set(needs.questions.map((question) => question.id)), [needs]);

	const waitingCount = countNeeds(needs) + portfolio.asks.length + portfolio.stuckTasks.length;
	const hasPrograms =
		portfolio.programs.length + portfolio.running.length + portfolio.results.length > 0;
	const suggestionCount = rules.suggestions?.candidates?.length ?? 0;
	const pages: { id: PianolaPage; label: string; count?: number }[] = [
		{ id: 'now', label: 'Now', count: waitingCount },
		{ id: 'rules', label: 'Rules', count: suggestionCount },
		{ id: 'history', label: 'History' },
		{ id: 'memory', label: 'Memory' },
		...(hasPrograms ? [{ id: 'programs' as const, label: 'Programs' }] : []),
	];
	const current = pages.some((entry) => entry.id === page) ? page : 'now';

	const makeRule = useCallback(
		(record: PianolaDecisionRecord, answer: string) =>
			setEditing({ rule: ruleFromAsk(record, answer, rules.rules), isNew: true }),
		[rules.rules]
	);
	const editRule = useCallback(
		(rule: PianolaRule, isNew = false) => setEditing({ rule, isNew }),
		[]
	);

	const approveRulesForTasks = async (ids: readonly string[]): Promise<void> => {
		for (const id of ids) {
			const list = targets.find((target) => target.id === id);
			const refused = list && (await supervisor.saveScope(list));
			if (refused)
				notifyToast({
					color: 'red',
					title: 'Rules not approved for tasks',
					message: explainWatchRefusal(refused.reason),
				});
		}
	};

	const onTabKey = (event: KeyboardEvent): void => {
		const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
		if (!step) return;
		event.preventDefault();
		const at = pages.findIndex((entry) => entry.id === current);
		const next = (at + step + pages.length) % pages.length;
		setPage(pages[next].id);
		tabsRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
	};

	const ready = loaded && supervisor.loaded;
	const readError = error ?? supervisor.error;
	const unwatched = overview.status === 'none' && !supervisor.error;
	const needing = `${waitingCount} ${waitingCount === 1 ? 'thing needs' : 'things need'} you`;
	// Asks from programs can arrive before any agent is watched, and they come first.
	const [heading, headTone]: [string, Tone] = !ready
		? ['Loading Pianola', 'busy']
		: supervisor.error && overview.status === 'none'
			? ['Watching status unknown', 'bad']
			: unwatched && waitingCount > 0
				? [needing, 'warn']
				: [statusLine(overview), STATUS_TONE[overview.status]];
	const tasksHeld =
		hasPrograms || portfolio.stuckTasks.length > 0 ? supervisor.rulesChangedFor : [];
	const firstRun = ready && !readError && overview.status === 'none';
	// One list is "the" watch, so its switch belongs next to the status.
	const only =
		overview.lists.length === 1 && overview.chats.length === 0 ? overview.lists[0] : null;
	const needsYou = (
		<NeedsYou
			needs={needs}
			incomplete={!!readError}
			asks={portfolio.asks}
			stuckTasks={portfolio.stuckTasks}
			decisions={decisions}
			rules={rules.rules}
			onOpen={onJumpToAgent}
			onMakeRule={makeRule}
		/>
	);

	return (
		<div data-pianola-dashboard className="pnl flex-1 min-h-0 overflow-y-auto scrollbar-thin">
			<div className="pnl-page">
				<header className="pnl-status">
					<div className="pnl-status-text">
						<h2>
							<Dot tone={headTone} />
							{heading}
						</h2>
						{ready && (!firstRun || waitingCount > 0) && (
							<p className="pnl-soft" role="status">
								{unwatched
									? 'No agent is being watched yet.'
									: waitingCount > 0
										? `${needing}.`
										: readError
											? 'Some of it could not be read, so questions may be missing here.'
											: overview.status === 'paused'
												? 'New questions stay in their chats until you resume.'
												: needs.earlier.length > 0
													? 'Nothing new needs you.'
													: 'Nothing needs you right now.'}
							</p>
						)}
					</div>
					{ready && !firstRun && (
						<div className="pnl-actions">
							{only && (
								<PnlButton
									onClick={() => void supervisor.setEnabled(only.target.id, !only.target.enabled)}
								>
									{only.target.enabled ? (
										<Pause className="w-3.5 h-3.5" aria-hidden="true" />
									) : (
										<Play className="w-3.5 h-3.5" aria-hidden="true" />
									)}
									{only.target.enabled ? 'Pause' : 'Resume'}
								</PnlButton>
							)}
							<PnlButton onClick={() => setPicking({ list: only ?? undefined })}>
								{only || overview.lists.length === 0 ? 'Choose agents' : 'Add a list'}
							</PnlButton>
						</div>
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
							onClick={() => setPage(entry.id)}
						>
							{entry.label}
							{!!entry.count && <span className="pnl-count">{entry.count}</span>}
						</button>
					))}
				</div>

				<div id="pnl-panel" role="tabpanel" aria-labelledby={`pnl-tab-${current}`}>
					{readError && (
						<div className="mb-4">
							<FailureNotice
								what="Some of Pianola's data could not be read, so this may be out of date"
								error={readError}
								action={
									<PnlButton
										onClick={() => {
											void refreshPianolaFeed();
											supervisor.refresh();
										}}
									>
										Try again
									</PnlButton>
								}
							/>
						</div>
					)}
					{tasksHeld.length > 0 && current !== 'history' && current !== 'memory' && (
						<div className="mb-4">
							<Notice
								tone="warning"
								action={
									supervisor.canConfigure && (
										<PnlButton onClick={() => void approveRulesForTasks(tasksHeld)}>
											Approve for tasks
										</PnlButton>
									)
								}
							>
								Your rules changed. Questions already follow the new ones, but planned tasks wait
								until you approve them for tasks too.
								{!supervisor.canConfigure && ' Approve them in the desktop app.'}
							</Notice>
						</div>
					)}
					{current === 'now' && firstRun && (
						<div className="max-w-xl">
							{waitingCount > 0 && <div className="mb-8">{needsYou}</div>}
							<p>
								Pianola keeps an eye on the agents you choose. When one stops to ask you something,
								the question shows up here and you answer it in place.
							</p>
							<p className="pnl-soft mt-2 mb-5">
								It never replies on its own until you write a rule for it.
							</p>
							<h3 className="mb-1">Which agents should it watch?</h3>
							<WatchPicker theme={theme} supervisor={supervisor} onSaved={() => undefined} />
						</div>
					)}
					{current === 'now' && ready && !firstRun && (
						<div className="pnl-now">
							{needsYou}
							<WatchList
								overview={overview}
								waitingAgentIds={waitingAgentIds}
								supervisor={supervisor}
								onOpen={onJumpToAgent}
								onEdit={(list) => setPicking({ list })}
							/>
						</div>
					)}
					{current === 'rules' && (
						<RulesPage
							theme={theme}
							state={rules}
							decisions={decisions}
							onEdit={editRule}
							onOpen={onJumpToAgent}
						/>
					)}
					{current === 'history' && (
						<HistoryPage
							theme={theme}
							decisions={decisions}
							rules={rules.rules}
							programs={snapshot.programs}
							openIds={openIds}
							incomplete={!!readError}
							onOpen={onJumpToAgent}
							onMakeRule={makeRule}
							onEditRule={editRule}
						/>
					)}
					{current === 'memory' && <MemoryPage theme={theme} />}
					{current === 'programs' && <ProgramsPage portfolio={portfolio} onOpen={onJumpToAgent} />}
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
					rules={rules.rules}
					decisions={decisions}
					onSave={rules.saveRule}
					onClose={() => setEditing(null)}
				/>
			)}
		</div>
	);
}
