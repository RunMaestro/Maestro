/** The agents Pianola is watching, each with what it is doing right now. */

import type { ReactNode } from 'react';
import { openConfirmModal } from '../../stores/modalStore';
import { Dot, Notice, PnlButton, Section, type Tone } from './controls';
import type { PianolaSupervisorState, WatchedAgentRow } from './usePianolaSupervisor';
import type {
	WatchedAgent,
	WatchedAgentState,
	WatchList as WatchListData,
	WatchOverview,
} from './watch';

const AGENT_STATE: Record<WatchedAgentState, { tone: Tone; label: string }> = {
	working: { tone: 'busy', label: 'Working' },
	idle: { tone: 'on', label: 'Idle' },
	joining: { tone: 'off', label: 'Joins on its next message' },
	problem: { tone: 'bad', label: 'Problem' },
	paused: { tone: 'off', label: 'Paused' },
};

function AgentRow({
	agent,
	waiting,
	onOpen,
}: {
	agent: WatchedAgent;
	/** It has an open question, which outranks whatever else it is doing. */
	waiting: boolean;
	onOpen: (agentId: string) => void;
}) {
	const { tone, label } = waiting
		? ({ tone: 'warn', label: 'Needs you' } as const)
		: AGENT_STATE[agent.state];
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
						{agent.problem ?? label}
						{agent.worktrees > 0 &&
							`, with ${agent.worktrees} ${agent.worktrees === 1 ? 'worktree' : 'worktrees'}`}
					</span>
				</span>
			</button>
		</li>
	);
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
	const failing = row.enabled && (row.state === 'failed' || row.state === 'backing-off');
	return (
		<li>
			<button
				type="button"
				className="pnl-agent card-button"
				onClick={() => onOpen(row.agentId, row.tabId)}
			>
				<Dot tone={failing ? 'bad' : row.enabled ? 'on' : 'off'} />
				<span className="min-w-0">
					<span className="block pnl-agent-name">{row.agentName}</span>
					<span className="block pnl-meta pnl-truncate">
						{failing
							? (row.lastError ?? 'Restarting after an error')
							: row.enabled
								? 'One chat'
								: 'One chat, paused'}
					</span>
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

export function WatchList({
	overview,
	waitingAgentIds,
	supervisor,
	onOpen,
	onEdit,
}: {
	overview: WatchOverview;
	waitingAgentIds: ReadonlySet<string>;
	supervisor: PianolaSupervisorState;
	onOpen: (agentId: string, tabId?: string) => void;
	onEdit: (list: WatchListData) => void;
}) {
	const { lists, chats } = overview;
	// With one list its controls sit in the page header; more need their own.
	const several = lists.length > 1;
	const listTools = (list: WatchListData): ReactNode =>
		several ? (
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
				<PnlButton
					kind="quiet"
					onClick={() =>
						openConfirmModal(
							`Stop watching everything in "${list.target.selection?.label}"? Your rules and history stay.`,
							() => void supervisor.unwatch(list.target.id)
						)
					}
				>
					Remove
				</PnlButton>
			</div>
		) : null;

	return (
		<div>
			{lists.map((list) => (
				<Section
					key={list.target.id}
					title={several ? (list.target.selection?.label ?? 'Watching') : 'Watching'}
					action={listTools(list)}
				>
					{list.problem && (
						<div className="mb-2">
							<Notice
								tone="error"
								action={
									list.target.selection?.mode === 'agents-and-groups' ? (
										<PnlButton
											onClick={() =>
												void supervisor
													.setEnabled(list.target.id, false)
													.then(() => supervisor.setEnabled(list.target.id, true))
											}
										>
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
									waiting={waitingAgentIds.has(agent.agentId)}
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
		</div>
	);
}
