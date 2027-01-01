/** What is moving and what got finished: the quiet half of the page. */

import { useState } from 'react';
import { formatRelativeTime, formatTimestamp } from '../../../shared/formatters';
import type {
	PianolaBriefGoal,
	PianolaBriefGoalTask,
} from '../../../shared/pianola/pianola-programs';
import type { PianolaPrStatus } from '../../../main/pianola/pianola-pr-watch';
import type { Session } from '../../types';
import { useOptionalGitBranch } from '../../contexts/GitStatusContext';
import { enqueuePromptForTab } from '../../services/queuedPrompt';
import { useSessionStore } from '../../stores/sessionStore';
import { useUIStore } from '../../stores/uiStore';
import { isImeComposing } from '../../utils/ime';
import { getActiveTab } from '../../utils/tabHelpers';
import { awaySentences, type AwaySummary } from './away';
import { ChangeAnswer } from './ChangeAnswer';
import { Dot, Notice, PnlButton, Section } from './controls';
import type { DecidedForYou, DrivingData, FinishedChat, MovingChat } from './driving';
import { clearAway } from './usePianolaFeed';
import { useMergeReviewed } from './useMergeReviewed';

type Open = (agentId: string, tabId?: string) => void;

/** Rows before the rest waits behind one line. */
const MOVING_SHOWN = 12;
const FINISHED_SHOWN = 6;

export function Away({ away, onOpen }: { away: AwaySummary; onOpen: Open }) {
	return (
		<section className="pnl-away" aria-label="While you were away">
			<p>
				<span className="pnl-meta">
					While you were away, {formatTimestamp(away.from)} to {formatTimestamp(away.to)}.{' '}
				</span>
				{awaySentences(away).map(({ chats, text }, index) => (
					<span key={index}>
						{chats.map((chat, at) => (
							<span key={chat.tabId}>
								{at > 0 && (text.startsWith('and ') || at < chats.length - 1 ? ', ' : ' and ')}
								<button
									type="button"
									className="pnl-link"
									onClick={() => onOpen(chat.agentId, chat.tabId)}
								>
									{chat.name}
								</button>
							</span>
						))}{' '}
						{text}{' '}
					</span>
				))}
			</p>
			<PnlButton kind="quiet" onClick={clearAway}>
				Clear
			</PnlButton>
		</section>
	);
}

const PHASE_LABEL: Record<MovingChat['phase'], string> = {
	reading: 'Reading',
	steering: 'Steering',
	working: 'Working',
};

function describeMoving({ reading, told, steps }: MovingChat): string {
	if (reading) return 'Evaluating the finished turn';
	if (!told) return 'Running autonomously';
	return `Told it: ${told.replace(/\s+/g, ' ')}${steps > 1 ? ` (${steps} steps)` : ''}`;
}

export function Moving({ chats: { moving }, onOpen }: { chats: DrivingData; onOpen: Open }) {
	const [all, setAll] = useState(false);
	const gitBranch = useOptionalGitBranch();
	if (moving.length === 0) return null;
	return (
		<Section title={`Working now (${moving.length})`}>
			<ul className="pnl-rows">
				{moving.slice(0, all ? undefined : MOVING_SHOWN).map((chat) => {
					const branch = chat.branch || gitBranch?.getBranchInfo(chat.agentId)?.branch;
					return (
						<li key={chat.tabId}>
							<button
								type="button"
								className="pnl-work"
								onClick={() => onOpen(chat.agentId, chat.tabId)}
							>
								<span className="pnl-work-head">
									<Dot tone={chat.phase === 'reading' ? 'warn' : 'busy'} />
									<strong>{chat.agentName}</strong>
									<span className="pnl-pill" data-tone={chat.phase === 'reading' ? 'warn' : 'on'}>
										{PHASE_LABEL[chat.phase]}
									</span>
									{branch && <span className="pnl-pill pnl-pill-muted">{branch}</span>}
									{chat.steps > 0 && (
										<span className="pnl-meta">
											{chat.steps} {chat.steps === 1 ? 'step' : 'steps'}
										</span>
									)}
									<span className="pnl-meta ml-auto">{formatRelativeTime(chat.since)}</span>
								</span>
								<span>{chat.goal}</span>
								<small>{describeMoving(chat)}</small>
							</button>
						</li>
					);
				})}
			</ul>
			{moving.length > MOVING_SHOWN && (
				<PnlButton kind="quiet" onClick={() => setAll((value) => !value)}>
					{all ? 'Show fewer' : `${moving.length - MOVING_SHOWN} more`}
				</PnlButton>
			)}
		</Section>
	);
}

/** One choice Pianola made. "Change" tells the agent, and Pianola the next time. */
function Decided({ choice, chat }: { choice: DecidedForYou; chat: FinishedChat }) {
	const [changing, setChanging] = useState(false);
	return (
		<div>
			<p>
				<span className="pnl-meta">Decided for you: </span>
				{choice.question} <span className="pnl-soft">{choice.changed ?? choice.took}</span>
				{choice.changed && <span className="pnl-meta"> Changed by you.</span>}
				{!changing && !choice.changed && (
					<>
						{' '}
						<button
							type="button"
							className="pnl-link"
							aria-label={`Change: ${choice.question}`}
							onClick={() => setChanging(true)}
						>
							Change
						</button>
					</>
				)}
			</p>
			{changing && (
				<ChangeAnswer
					id={choice.id}
					question={choice.question}
					tell={chat}
					onClose={() => setChanging(false)}
				/>
			)}
		</div>
	);
}

const PR_CHECK_LABEL: Record<NonNullable<FinishedChat['prChecks']>, string> = {
	pass: 'CI passing',
	fail: 'CI failing',
	pending: 'CI running',
};

export function Finished({ chats: { finished }, onOpen }: { chats: DrivingData; onOpen: Open }) {
	const [all, setAll] = useState(false);
	const gitBranch = useOptionalGitBranch();
	if (finished.length === 0) return null;
	return (
		<Section title="Ready to ship">
			<ul className="pnl-rows">
				{finished.slice(0, all ? undefined : FINISHED_SHOWN).map((chat) => {
					const branch = chat.branch || gitBranch?.getBranchInfo(chat.agentId)?.branch;
					return (
						<li key={chat.id}>
							<button
								type="button"
								className="pnl-work"
								title={chat.reason}
								onClick={() => onOpen(chat.agentId, chat.tabId)}
							>
								<span className="pnl-work-head">
									<strong>{chat.agentName}</strong>
									{branch && <span className="pnl-pill pnl-pill-muted">{branch}</span>}
									{chat.proof && (
										<span className="pnl-pill" data-tone="on">
											{chat.proof.replace(/`/g, '')}
										</span>
									)}
									{chat.diffSummary && (
										<span className="pnl-pill pnl-pill-muted">{chat.diffSummary}</span>
									)}
									{chat.prChecks && (
										<span
											className="pnl-pill"
											data-tone={
												chat.prChecks === 'pass' ? 'on' : chat.prChecks === 'fail' ? 'bad' : 'warn'
											}
										>
											{chat.prNumber ? `PR #${chat.prNumber} · ` : ''}
											{PR_CHECK_LABEL[chat.prChecks]}
										</span>
									)}
								</span>
								<span>{chat.goal}</span>
								<small>
									{!chat.proof && (chat.unchecked ? 'Done, no check on record · ' : 'Done · ')}
									{formatRelativeTime(chat.at)}
								</small>
							</button>
							{chat.prUrl && /^https?:\/\//i.test(chat.prUrl) && (
								<div className="pnl-decided">
									<a
										className="pnl-link"
										href={chat.prUrl}
										target="_blank"
										rel="noopener noreferrer"
									>
										Open PR {chat.prNumber ? `#${chat.prNumber}` : ''}
									</a>
								</div>
							)}
							{chat.repaired && (
								<div className="pnl-decided">
									<p>
										<span className="pnl-meta">Repaired on the way: </span>
										{chat.repaired}
									</p>
								</div>
							)}
							{chat.decided.length > 0 && (
								<div className="pnl-decided" role="group" aria-label="Decided for you">
									{chat.decided.map((choice) => (
										<Decided key={choice.id} choice={choice} chat={chat} />
									))}
								</div>
							)}
						</li>
					);
				})}
			</ul>
			{finished.length > FINISHED_SHOWN && (
				<PnlButton kind="quiet" onClick={() => setAll((value) => !value)}>
					{all ? 'Show fewer' : `${finished.length - FINISHED_SHOWN} more`}
				</PnlButton>
			)}
		</Section>
	);
}

const GOAL_TASK_TONE: Record<PianolaBriefGoalTask['status'], 'on' | 'warn' | 'bad' | undefined> = {
	done: 'on',
	running: 'on',
	fixing: 'warn',
	needs_review: 'warn',
	failed: 'bad',
	blocked: 'bad',
	pending: undefined,
	skipped: undefined,
};

const GOAL_TASK_LABEL: Record<PianolaBriefGoalTask['status'], string> = {
	done: 'Done',
	running: 'Running',
	fixing: 'Fixing',
	needs_review: 'Review',
	failed: 'Failed',
	blocked: 'Blocked',
	pending: 'Queued',
	skipped: 'Skipped',
};

/** Live Goal DAG cards for active and recently completed multi-step plans on Now. */
export function Goals({
	goals,
	sessions,
	onOpen,
}: {
	goals: readonly PianolaBriefGoal[];
	sessions: readonly Session[];
	onOpen: Open;
}) {
	const { mergingId, busy, mergeError, mergeWarning, mergedIds, handleMergeReviewed } =
		useMergeReviewed();
	const [expandedGoals, setExpandedGoals] = useState<Record<string, boolean>>({});
	if (goals.length === 0) return null;
	const nameById = new Map(sessions.map((session) => [session.id, session.name]));

	return (
		<Section title={`Active goals (${goals.length})`}>
			{mergeError && (
				<p className="pnl-meta mb-2" role="alert">
					{mergeError}
				</p>
			)}
			{mergeWarning && <Notice tone="warning">{mergeWarning}</Notice>}
			<div className="pnl-stack">
				{goals.map((goal) => {
					const hasFailures = goal.tasks.some(
						(task) => task.status === 'failed' || task.status === 'blocked'
					);
					const allSucceeded = goal.complete && goal.done === goal.total;
					const goalTone = allSucceeded ? 'on' : goal.complete && hasFailures ? 'bad' : 'warn';
					const goalLabel = allSucceeded
						? 'Complete'
						: goal.complete && hasFailures && goal.done === 0
							? 'Failed'
							: `${goal.done}/${goal.total} done`;
					const pct =
						goal.total > 0 ? Math.min(100, Math.round((goal.done / goal.total) * 100)) : 0;
					const isExpanded = !!expandedGoals[goal.id];
					const doneTasks = goal.tasks.filter((t) => t.status === 'done' || t.status === 'skipped');
					const activeTasks = goal.tasks.filter(
						(t) => t.status !== 'done' && t.status !== 'skipped'
					);
					const shouldFoldDone =
						!isExpanded && goal.tasks.length > 4 && activeTasks.length > 0 && doneTasks.length > 1;
					const visibleTasks = shouldFoldDone ? activeTasks : goal.tasks;
					return (
						<article key={goal.id} className="pnl-card pnl-goal">
							<div className="pnl-card-head">
								<strong>{goal.title}</strong>
								<span className="pnl-pill" data-tone={goalTone}>
									{goalLabel}
								</span>
								<span className="pnl-meta">
									{formatRelativeTime(
										goal.complete && goal.completedAt ? goal.completedAt : goal.createdAt
									)}
								</span>
							</div>
							{goal.total > 0 && (
								<div className="pnl-progress" aria-hidden="true">
									<div
										className="pnl-progress-fill"
										data-tone={goalTone}
										style={{ width: `${pct}%` }}
									/>
								</div>
							)}
							<ul className="pnl-goal-tasks">
								{visibleTasks.map((task) => {
									const agentName = task.agentId ? nameById.get(task.agentId) : undefined;
									const canJump = !!task.agentId && nameById.has(task.agentId);
									const isMerged = task.merged || (task.runId ? mergedIds[task.runId] : false);
									const canMerge =
										!isMerged &&
										task.canMergeReviewed &&
										!!task.runId &&
										typeof window.maestro.pianola.mergeReviewed === 'function';
									const hasMeta = !!agentName || isMerged || canMerge || canJump;
									return (
										<li key={task.id} className="pnl-goal-task">
											<div className="pnl-goal-task-top">
												<span className="pnl-pill" data-tone={GOAL_TASK_TONE[task.status]}>
													{GOAL_TASK_LABEL[task.status]}
												</span>
												<span className="pnl-goal-task-title">{task.title}</span>
											</div>
											{hasMeta && (
												<div className="pnl-goal-task-meta">
													{agentName && <span className="pnl-meta pnl-truncate">{agentName}</span>}
													<span className="pnl-actions ml-auto">
														{isMerged && (
															<span className="pnl-pill" data-tone="on">
																Merged
															</span>
														)}
														{canMerge && (
															<PnlButton
																kind="primary"
																disabled={busy}
																onClick={() => void handleMergeReviewed(task.runId!)}
															>
																{mergingId === task.runId ? 'Merging...' : 'Merge reviewed'}
															</PnlButton>
														)}
														{canJump && (
															<button
																type="button"
																className="pnl-link pnl-goal-jump"
																onClick={() => onOpen(task.agentId!, task.tabId)}
															>
																Open
															</button>
														)}
													</span>
												</div>
											)}
										</li>
									);
								})}
							</ul>
							{(shouldFoldDone ||
								(isExpanded &&
									goal.tasks.length > 4 &&
									activeTasks.length > 0 &&
									doneTasks.length > 1)) && (
								<div className="mt-2">
									<PnlButton
										kind="quiet"
										className="-ml-2"
										onClick={() =>
											setExpandedGoals((prev) => ({ ...prev, [goal.id]: !isExpanded }))
										}
									>
										{isExpanded
											? 'Hide completed steps'
											: `Show ${doneTasks.length} completed ${doneTasks.length === 1 ? 'step' : 'steps'}`}
									</PnlButton>
								</div>
							)}
						</article>
					);
				})}
			</div>
		</Section>
	);
}

/** Live open pull requests on active driven branches, with 1-click CI fix dispatch. */
export function OpenPullRequests({
	prs,
	fixing,
	autoFixEnabled,
	onEnableAutoFix,
	onFixFailing,
	onOpen,
}: {
	prs: readonly PianolaPrStatus[];
	fixing: boolean;
	autoFixEnabled?: boolean;
	onEnableAutoFix?: () => void;
	onFixFailing: () => void;
	onOpen: Open;
}) {
	if (prs.length === 0) return null;
	const hasFailing = prs.some((pr) => pr.checksFailed > 0);
	return (
		<Section
			title="Open pull requests"
			action={
				hasFailing ? (
					<div className="pnl-actions">
						{autoFixEnabled === false && onEnableAutoFix && (
							<PnlButton kind="quiet" onClick={onEnableAutoFix}>
								Enable auto-fix CI
							</PnlButton>
						)}
						<PnlButton kind="primary" disabled={fixing} onClick={onFixFailing}>
							{fixing ? 'Dispatching...' : 'Fix failing CI'}
						</PnlButton>
					</div>
				) : undefined
			}
		>
			<ul className="pnl-rows">
				{prs.map((pr) => (
					<li key={`${pr.cwd}#${pr.number}`}>
						<div className="pnl-work">
							<span className="pnl-work-head">
								<strong>
									PR #{pr.number} · {pr.agentName}
								</strong>
								<span className="pnl-pill pnl-pill-muted">{pr.branch}</span>
								<span
									className="pnl-pill"
									data-tone={
										pr.readyToMerge
											? 'on'
											: pr.checksFailed > 0
												? 'bad'
												: pr.checksPending > 0
													? 'warn'
													: undefined
									}
								>
									{pr.readyToMerge
										? `Ready to merge (${pr.checksPassed} checks)`
										: pr.checksFailed > 0
											? `${pr.checksFailed} failing`
											: pr.checksPending > 0
												? `${pr.checksPending} running`
												: `${pr.checksPassed} passed`}
								</span>
							</span>
							{pr.failedChecks.length > 0 && <small>Failing: {pr.failedChecks.join(', ')}</small>}
							<span className="pnl-actions mt-1">
								{/^https?:\/\//i.test(pr.url) && (
									<a className="pnl-link" href={pr.url} target="_blank" rel="noopener noreferrer">
										View PR
									</a>
								)}
								<button
									type="button"
									className="pnl-link"
									onClick={() => onOpen(pr.agentId, pr.tabId)}
								>
									Open chat
								</button>
							</span>
						</div>
					</li>
				))}
			</ul>
		</Section>
	);
}

/** Give Pianola an outcome. It goes to its own chat, which plans it, starts it and reports. */
export function OutcomeBox() {
	const [text, setText] = useState('');
	const [sent, setSent] = useState<'sent' | 'failed' | null>(null);
	const setPianolaView = useUIStore((store) => store.setPianolaView);
	const send = (): void => {
		const wanted = text.trim();
		const pianola = useSessionStore.getState().sessions.find((session) => session.isPianola);
		const tab = pianola && getActiveTab(pianola);
		if (!wanted) return;
		const taken =
			!!tab &&
			!!enqueuePromptForTab({
				sessionId: pianola.id,
				tabId: tab.id,
				text: `Get this done: ${wanted}`,
				typed: wanted,
				expandCommands: false,
			});
		setSent(taken ? 'sent' : 'failed');
		if (taken) setText('');
	};
	return (
		<form
			className="pnl-outcome"
			onSubmit={(event) => {
				event.preventDefault();
				send();
			}}
		>
			<div className="pnl-reply">
				<textarea
					className="pnl-field"
					rows={1}
					value={text}
					aria-label="What do you want done?"
					placeholder="Tell Pianola what to get done..."
					onChange={(event) => {
						setText(event.target.value);
						setSent(null);
					}}
					onKeyDown={(event) => {
						if (event.key !== 'Enter' || event.shiftKey || isImeComposing(event)) return;
						event.preventDefault();
						send();
					}}
				/>
				<PnlButton type="submit" kind="primary" disabled={!text.trim()}>
					Get it done
				</PnlButton>
			</div>
			{sent === 'sent' && (
				<p className="pnl-soft mt-2" role="status">
					Pianola plans it and starts.{' '}
					<button type="button" className="pnl-link" onClick={() => setPianolaView('chat')}>
						Watch it in the chat
					</button>
				</p>
			)}
			{sent === 'failed' && (
				<div className="mt-2">
					<Notice tone="error">Pianola's chat is closed. Open its Chat tab, then try again.</Notice>
				</div>
			)}
		</form>
	);
}
