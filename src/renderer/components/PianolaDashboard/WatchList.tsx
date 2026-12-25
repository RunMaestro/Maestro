/** The agents Pianola covers, each with what it is doing and whether it is really watched. */

import { useState, type ReactNode } from 'react';
import type { Theme } from '../../types';
import { ConfirmDialog, Dot, Notice, PnlButton, Section, type Tone } from './controls';
import type { NeedsData } from './needs';
import type { StuckTaskRow } from './programs';
import type { PianolaSupervisorState, WatchedAgentRow } from './usePianolaSupervisor';
import {
	chatIsWatched,
	type WatchedAgent,
	type WatchList as WatchListData,
	type WatchOverview,
} from './watch';

/** What the user has to do with an agent outranks whatever else it is doing. */
function describeAgent(
	agent: WatchedAgent,
	needs: NeedsData,
	tasks: readonly StuckTaskRow[]
): { tone: Tone; label: string } {
	const { agentId } = agent;
	const waits = [
		...needs.questions,
		...needs.unaccounted,
		...needs.prompts,
		...needs.earlier,
		...tasks,
	].filter((entry) => entry.agentId === agentId).length;
	if (needs.stopped.some(({ chats }) => chats.some((c) => c.agentId === agentId && c.signedOut)))
		return { tone: 'bad', label: 'Signed out' };
	if (needs.stopped.some(({ chats }) => chats.some((chat) => chat.agentId === agentId)))
		return { tone: 'bad', label: 'Stopped on an error' };
	// The Left Bar shows it working, so this list does too, and adds what waits.
	if (waits > 0 && agent.state === 'working')
		return { tone: 'busy', label: `Working, ${waits} waiting for you` };
	if (waits > 0) return { tone: 'warn', label: 'Needs you' };
	if (agent.state === 'problem') return { tone: 'bad', label: 'Chat could not be read' };
	if (needs.queuedAgentIds.has(agentId))
		return { tone: 'busy', label: 'Working, your reply is queued' };
	if (agent.state === 'working') return { tone: 'busy', label: 'Working' };
	if (needs.unansweredAgentIds.has(agentId))
		return { tone: 'warn', label: 'Still waits for a reply' };
	return { tone: 'idle', label: 'Idle' };
}

function AgentRow({
	agent,
	needs,
	tasks,
	known,
	onOpen,
}: {
	agent: WatchedAgent;
	needs: NeedsData;
	tasks: readonly StuckTaskRow[];
	known: boolean;
	onOpen: (agentId: string) => void;
}) {
	const { tone, label }: { tone: Tone; label: string } = known
		? describeAgent(agent, needs, tasks)
		: { tone: 'off', label: 'Unknown' };
	return (
		<li>
			<button
				type="button"
				className="pnl-agent card-button"
				title={agent.problem ?? `Open ${agent.name}`}
				onClick={() => onOpen(agent.agentId)}
			>
				<Dot tone={tone} />
				<span className="min-w-0">
					<span className="block pnl-agent-name">{agent.name}</span>
					<span className="block pnl-meta pnl-truncate">
						{label}
						{known && !agent.watched && ', not watched'}
						{agent.worktrees > 0 &&
							`, with ${agent.worktrees} ${agent.worktrees === 1 ? 'worktree' : 'worktrees'}`}
					</span>
				</span>
			</button>
		</li>
	);
}

function describeChat(row: WatchedAgentRow): { tone: Tone; label: string } {
	if (!row.enabled) return { tone: 'off', label: 'One chat, paused' };
	if (chatIsWatched(row)) return { tone: 'on', label: 'One chat' };
	if (row.state === 'failed')
		return { tone: 'bad', label: 'Not watched. It stopped after errors.' };
	if (row.state === 'backing-off')
		return { tone: 'warn', label: 'Not watched. Starting again after an error.' };
	return { tone: 'busy', label: 'Starting' };
}

/** One chat watched on its own, from `maestro-cli pianola supervise watch`. */
function ChatWatchRow({
	row,
	supervisor,
	onOpen,
}: {
	row: WatchedAgentRow;
	supervisor: PianolaSupervisorState;
	onOpen: (agentId: string, tabId?: string) => void;
}) {
	const { tone, label } = describeChat(row);
	return (
		<li>
			<button
				type="button"
				className="pnl-agent card-button"
				title={row.lastError}
				onClick={() => onOpen(row.agentId, row.tabId)}
			>
				<Dot tone={tone} />
				<span className="min-w-0">
					<span className="block pnl-agent-name">{row.agentName}</span>
					<span className="block pnl-meta pnl-truncate">{label}</span>
				</span>
			</button>
			<div className="pnl-actions">
				<PnlButton
					kind="quiet"
					onClick={() => void supervisor.setEnabled(row.targetId, !row.enabled)}
				>
					{row.enabled ? 'Pause' : 'Resume'}
				</PnlButton>
				<PnlButton kind="quiet" onClick={() => void supervisor.unwatch(row.targetId)}>
					Stop watching
				</PnlButton>
			</div>
		</li>
	);
}

/** Stop and start one list, for the button that follows a failure. */
export const restartList = (
	supervisor: Pick<PianolaSupervisorState, 'setEnabled'>,
	{ target }: WatchListData
): Promise<void> =>
	supervisor.setEnabled(target.id, false).then(() => supervisor.setEnabled(target.id, true));

export function WatchList({
	theme,
	overview,
	known,
	needs,
	tasks,
	supervisor,
	onOpen,
	onEdit,
}: {
	theme: Theme;
	overview: WatchOverview;
	/** The registry could be read. Otherwise nobody knows who is watched. */
	known: boolean;
	needs: NeedsData;
	/** Tasks that wait for the user, by the agent that ran them. */
	tasks: readonly StuckTaskRow[];
	supervisor: PianolaSupervisorState;
	onOpen: (agentId: string, tabId?: string) => void;
	onEdit: (list: WatchListData) => void;
}) {
	const { lists, chats } = overview;
	const [removing, setRemoving] = useState<WatchListData | null>(null);
	// With one list the header says what is wrong and has the button for it.
	const several = lists.length + chats.length > 1;
	const listTools = (list: WatchListData): ReactNode =>
		lists.length > 1 ? (
			<div className="pnl-actions">
				<PnlButton kind="quiet" onClick={() => onEdit(list)}>
					Edit
				</PnlButton>
				<PnlButton
					kind="quiet"
					onClick={() => void supervisor.setEnabled(list.target.id, !list.target.enabled)}
				>
					{list.target.enabled ? 'Pause' : 'Resume'}
				</PnlButton>
				<PnlButton kind="quiet" onClick={() => setRemoving(list)}>
					Remove
				</PnlButton>
			</div>
		) : null;

	return (
		<div>
			{lists.map((list) => (
				<Section
					key={list.target.id}
					title={
						lists.length > 1
							? (list.target.selection?.label ?? 'Agents')
							: known && (list.agents.some((agent) => agent.watched) || list.agents.length === 0)
								? 'Watching'
								: 'Chosen agents'
					}
					action={listTools(list)}
				>
					{list.problem && (several || list.health === 'partly') && (
						<div className="mb-2">
							<Notice
								tone={list.health === 'stopped' ? 'error' : 'warning'}
								action={
									!several ? undefined : list.restartable ? (
										<PnlButton onClick={() => void restartList(supervisor, list)}>
											Restart
										</PnlButton>
									) : (
										<PnlButton onClick={() => onEdit(list)}>Choose agents</PnlButton>
									)
								}
							>
								{list.problem}
							</Notice>
						</div>
					)}
					{list.agents.length === 0 ? (
						<p className="pnl-soft">
							{list.includesNewAgents
								? 'No agents yet. New ones join as you create them.'
								: 'None of the chosen agents exist any more.'}
						</p>
					) : (
						<ul className="pnl-rows">
							{list.agents.map((agent) => (
								<AgentRow
									key={agent.agentId}
									agent={agent}
									needs={needs}
									tasks={tasks}
									known={known}
									onOpen={onOpen}
								/>
							))}
						</ul>
					)}
					{list.includesNewAgents && list.agents.length > 0 && (
						<p className="pnl-meta mt-2">New agents join on their own.</p>
					)}
				</Section>
			))}
			{chats.length > 0 && (
				<Section title="Watched chats">
					<ul className="pnl-rows">
						{chats.map((row) => (
							<ChatWatchRow key={row.targetId} row={row} supervisor={supervisor} onOpen={onOpen} />
						))}
					</ul>
				</Section>
			)}
			{removing && (
				<ConfirmDialog
					theme={theme}
					title={`Remove "${removing.target.selection?.label ?? 'this list'}"?`}
					confirm="Remove list"
					onConfirm={() => void supervisor.unwatch(removing.target.id)}
					onClose={() => setRemoving(null)}
				>
					Its agents are no longer watched. They keep working, and your rules and history stay.
				</ConfirmDialog>
			)}
		</div>
	);
}
