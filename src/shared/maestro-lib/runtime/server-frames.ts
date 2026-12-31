/**
 * The frames a detached host pushes: runtime events in the shapes the desktop's WebSocket bridge
 * sends, so `createWsMaestroClient` reads a headless host exactly as it reads a desktop.
 *
 * Pure: an event in, frames out, no socket. It is the inverse of what the client does with a frame
 * (`client/bridge-frames.ts` and `ws-client.ts`): a turn event becomes the `process:*` channel the
 * desktop would have raised for `<agentId>-ai-<tabId>`, a run's progress becomes the flat
 * `autorun_state` projection, and an agent change becomes `sessions:lifecycleSync`.
 *
 * Every agent record a host sends goes through `withLiveTabState()` first: the runtime never stores
 * a tab as busy (RT14), so without it a client that attaches mid-turn, or reads an agent rewritten
 * mid-turn, sees a working tab as idle.
 */

import type { AutoRunBroadcastState } from '../../autoRunBroadcast';
import type { AutoRunProgress } from '../autorun/progress';
import type { AutoRunRunEvent } from '../autorun/run-tracker';
import { TRANSCRIPT_CHANGED_CHANNEL, transcriptChangedArgs } from '../client/bridge-frames';
import type {
	AutoRunOutcome,
	MaestroEvent,
	QueuedTurn,
	QueueExit,
	TurnEvent,
} from '../client/types';
import type { GroupChatEvent, GroupChatRecord } from '../groupchat/chat';
import type { AgentRecord, AITabRecord } from '../store/records';

export type Frame = Record<string, unknown>;

/** The agent's tabs with a process running now, and when each started: `MaestroRuntime.liveTabs`. */
export type LiveTabsLookup = (agentId: string) => ReadonlyMap<string, number>;

/** The agent's tabs whose failed turn the host retries now: `MaestroRuntime.retryingTabs`. */
export type RetryingTabsLookup = (agentId: string) => ReadonlySet<string>;

/** Whether the host answers its agents' turns with Auto Drive: `MaestroRuntime.autoDrives`. */
export type AutoDrivesLookup = () => boolean;

/** Whether this headless host drives finished Pianola turns for `agentId`: `MaestroRuntime.pianolaDrives`. */
export type PianolaDrivesLookup = (agentId: string) => boolean;

/**
 * One tab with its live state: busy, with the turn's start time, while a process runs for it, and
 * idle otherwise. A stored `busy` is stale by definition (the process registry is the truth), so it
 * is cleared, along with a start time left from an earlier turn.
 */
function withLiveTab(tab: AITabRecord, startedAt: number | undefined): AITabRecord {
	if (startedAt !== undefined) {
		return tab.state === 'busy' && tab.thinkingStartTime === startedAt
			? tab
			: { ...tab, state: 'busy', thinkingStartTime: startedAt };
	}
	if (tab.state !== 'busy' && tab.thinkingStartTime === undefined) return tab;
	const { thinkingStartTime: _stale, ...rest } = tab;
	return { ...rest, state: 'idle' };
}

/**
 * The record a host sends for an agent: each tab's state from the live process registry, and the
 * agent busy while any of its tabs is. An agent whose stored state is not `busy` (an error) keeps
 * it when nothing runs. With `retrying`, each tab also says whether the host holds its failed turn
 * for a retry (`AITabRecord.retryPending`), so a client leaves that message to the host. With
 * `autoDrives`, the record says the host answers its finished turns (`hostAutoDrives`).
 */
export function withLiveTabState(
	agent: AgentRecord,
	running: ReadonlyMap<string, number>,
	retrying?: ReadonlySet<string>,
	autoDrives = false,
	pianolaDrives?: PianolaDrivesLookup
): AgentRecord {
	const drives = pianolaDrives ? pianolaDrives(agent.id) : undefined;
	const drivesChanged =
		drives !== undefined &&
		(drives ? agent.hostPianolaDrives !== true : agent.hostPianolaDrives === true);
	if (!Array.isArray(agent.aiTabs)) {
		if (!drivesChanged) return agent;
		if (drives) return { ...agent, hostPianolaDrives: true };
		const { hostPianolaDrives: _cleared, ...rest } = agent;
		return rest;
	}
	let changed = false;
	const aiTabs = agent.aiTabs.map((tab) => {
		const live = withLiveTab(tab, running.get(tab.id));
		const next = retrying ? { ...live, retryPending: retrying.has(tab.id) } : live;
		if (next !== tab) changed = true;
		return next;
	});
	const anyBusy = aiTabs.some((tab) => tab.state === 'busy');
	const state = anyBusy ? 'busy' : agent.state === 'busy' ? 'idle' : agent.state;
	if (!changed && state === agent.state && !autoDrives && !drivesChanged) return agent;
	const base =
		drives === false ? (({ hostPianolaDrives: _cleared, ...rest }) => rest)(agent) : agent;
	return {
		...base,
		aiTabs,
		...(state !== undefined ? { state } : {}),
		...(autoDrives ? { hostAutoDrives: true } : {}),
		...(drives ? { hostPianolaDrives: true } : {}),
	};
}

/** One waiting message in `list_queue`'s item shape (the desktop bridge's, and the CLI's output). */
export interface QueuedTurnWire {
	id: string;
	timestamp: number;
	tabId: string;
	type: QueuedTurn['kind'];
	text: string;
	paused: boolean;
	handOver?: boolean;
	handOverSince?: number;
	turnSettings?: QueuedTurn['turnSettings'];
	images?: QueuedTurn['images'];
	readOnly?: boolean;
	/** `QueuedTurn.readOnlyChoice`. */
	readOnlyChoice?: 'sender';
	saveToHistory?: boolean;
	autoDrive?: true;
	originHost?: string;
}

/**
 * One agent's waiting messages in `list_queue`'s item shape, the one the desktop bridge replies
 * with. `queue_changed` carries the same items, so a client reads both with one parser.
 */
export function queuedTurnsToWire(items: readonly QueuedTurn[]): QueuedTurnWire[] {
	return items.map((item) => ({
		id: item.itemId,
		timestamp: item.queuedAt,
		tabId: item.tabId,
		type: item.kind,
		text: item.text,
		paused: item.paused,
		...(item.handOver !== undefined ? { handOver: item.handOver } : {}),
		...(item.handOverSince !== undefined ? { handOverSince: item.handOverSince } : {}),
		...(item.turnSettings ? { turnSettings: item.turnSettings } : {}),
		...(item.images?.length ? { images: item.images } : {}),
		...(item.readOnly !== undefined ? { readOnly: item.readOnly } : {}),
		...(item.readOnlyChoice ? { readOnlyChoice: item.readOnlyChoice } : {}),
		...(item.saveToHistory !== undefined ? { saveToHistory: item.saveToHistory } : {}),
		...(item.autoDrive ? { autoDrive: true as const } : {}),
		...(item.originHost ? { originHost: item.originHost } : {}),
	}));
}

/**
 * An agent's execution queue changed. The desktop's bridge has no frame for this, so it is a
 * headless host's own: `createWsMaestroClient` reads it back into `queue.changed`, and a client
 * that does not know the type ignores it. `namesExits` says this host names how every item leaves
 * its queue (`exit`: started or removed); an older client ignores both fields.
 */
export function queueChangedFrame(
	agentId: string,
	items: readonly QueuedTurn[],
	exit?: QueueExit
): Frame {
	return {
		type: 'queue_changed',
		sessionId: agentId,
		items: queuedTurnsToWire(items),
		namesExits: true,
		...(exit ? { exit: { itemId: exit.itemId, exit: exit.exit } } : {}),
	};
}

/** The desktop's process id for an agent's AI tab, which is what the client parses back. */
export function tabProcessId(agentId: string, tabId: string): string {
	return `${agentId}-ai-${tabId}`;
}

/** A `bridge.event`: the desktop's IPC event channel, carried as a frame. */
function bridgeEvent(channel: string, ...args: unknown[]): Frame {
	return { type: 'bridge.event', channel, args };
}

/** Parsed progress back to the flat shape the host pushes. The inverse of `parseAutoRunProgress`. */
export function progressToWire(progress: AutoRunProgress): AutoRunBroadcastState {
	const { pause, goal } = progress;
	return {
		isRunning: progress.isRunning,
		isStopping: progress.isStopping,
		totalTasks: progress.currentDocTasksTotal,
		completedTasks: progress.currentDocTasksDone,
		currentTaskIndex: progress.currentDocTasksDone,
		totalDocuments: progress.documents.length,
		currentDocumentIndex: progress.currentDocumentIndex,
		totalTasksAcrossAllDocs: progress.tasksTotal,
		completedTasksAcrossAllDocs: progress.tasksDone,
		documents: progress.documents,
		currentDocTasksTotal: progress.currentDocTasksTotal,
		currentDocTasksCompleted: progress.currentDocTasksDone,
		loopEnabled: progress.loopEnabled,
		loopIteration: progress.loopIteration,
		...(progress.startTime !== undefined ? { startTime: progress.startTime } : {}),
		...(progress.initialTasksDone !== undefined
			? { initialCompletedTasks: progress.initialTasksDone }
			: {}),
		...(progress.worktreeBranch ? { worktreeBranch: progress.worktreeBranch } : {}),
		...(progress.turn ? { currentTurn: progress.turn } : {}),
		...(pause
			? {
					errorPaused: true,
					errorMessage: pause.message,
					errorType: pause.type,
					errorRecoverable: pause.recoverable,
					...(pause.taskDescription ? { errorTaskDescription: pause.taskDescription } : {}),
					...(pause.documentIndex !== undefined ? { errorDocumentIndex: pause.documentIndex } : {}),
				}
			: {}),
		...(goal
			? {
					goalMode: true,
					...(goal.text ? { goalText: goal.text } : {}),
					...(goal.exitCriteria ? { goalExitCriteria: goal.exitCriteria } : {}),
					...(goal.percent !== undefined ? { goalProgress: goal.percent } : {}),
					...(goal.rationale ? { goalRationale: goal.rationale } : {}),
					...(goal.iteration !== undefined ? { goalIteration: goal.iteration } : {}),
				}
			: {}),
	};
}

/** The `autorun_state` frame for a run's wire state, or the `null` that clears it. */
export function autoRunStateFrame(agentId: string, state: AutoRunBroadcastState | null): Frame {
	return { type: 'autorun_state', sessionId: agentId, state };
}

/**
 * How a run ended. The desktop's bridge has no frame for this, so it is a headless host's own:
 * `createWsMaestroClient` reads it back into `autorun.ended`, and a client that does not know the
 * type ignores it as it ignores any other.
 */
export function autoRunEndedFrame(agentId: string, outcome: AutoRunOutcome): Frame {
	return { type: 'autorun_ended', sessionId: agentId, outcome };
}

/**
 * What a client folds a tool call from: the desktop's `process:tool-execution` payload, where the
 * call's status rides inside `state`. The runtime's `detail` is that state, minus a status it keeps
 * on the call itself.
 */
function toolPayload(tool: {
	id?: string;
	name: string;
	status: string;
	detail?: unknown;
	parentId?: string;
}): Record<string, unknown> {
	const detail =
		typeof tool.detail === 'object' && tool.detail !== null && !Array.isArray(tool.detail)
			? (tool.detail as Record<string, unknown>)
			: {};
	return {
		toolName: tool.name,
		state: { ...detail, status: tool.status },
		...(tool.id ? { toolCallId: tool.id } : {}),
		...(tool.parentId ? { parentToolUseId: tool.parentId } : {}),
	};
}

/** Remembers which tab turns already reported an error, so an outcome does not report it twice. */
export interface FrameState {
	erroredTurns: Set<string>;
	/** The live tab state agent frames carry. Absent: records go out as stored. */
	liveTabs?: LiveTabsLookup;
	retryingTabs?: RetryingTabsLookup;
	autoDrives?: AutoDrivesLookup;
	pianolaDrives?: PianolaDrivesLookup;
}

export function createFrameState(
	liveTabs?: LiveTabsLookup,
	retryingTabs?: RetryingTabsLookup,
	autoDrives?: AutoDrivesLookup,
	pianolaDrives?: PianolaDrivesLookup
): FrameState {
	return {
		erroredTurns: new Set(),
		...(liveTabs ? { liveTabs } : {}),
		...(retryingTabs ? { retryingTabs } : {}),
		...(autoDrives ? { autoDrives } : {}),
		...(pianolaDrives ? { pianolaDrives } : {}),
	};
}

function turnFrames(agentId: string, tabId: string, event: TurnEvent, state: FrameState): Frame[] {
	const processId = tabProcessId(agentId, tabId);
	const turnKey = `${agentId}\u0000${tabId}`;
	switch (event.kind) {
		case 'user':
			return [
				bridgeEvent('process:user-input', {
					sessionId: agentId,
					tabId,
					inputMode: 'ai',
					entry: event.entry,
				}),
			];
		case 'session':
			return [bridgeEvent('process:session-id', processId, event.providerSessionId)];
		case 'thinking':
			// A third argument, `true`, when the chunk is also answer text (R58); the desktop's own
			// `process:thinking-chunk` carries it the same way.
			return [
				bridgeEvent(
					'process:thinking-chunk',
					processId,
					event.text,
					...(event.answer === true ? [true] : [])
				),
			];
		case 'text':
			return [bridgeEvent('process:data', processId, event.text)];
		case 'tool':
			return [bridgeEvent('process:tool-execution', processId, toolPayload(event.tool))];
		case 'usage':
			return [bridgeEvent('process:usage', processId, event.usage)];
		case 'error':
			state.erroredTurns.add(turnKey);
			return [bridgeEvent('agent:error', processId, event.error)];
		case 'outcome': {
			const frames: Frame[] = [];
			if (event.error && !state.erroredTurns.has(turnKey)) {
				frames.push(bridgeEvent('agent:error', processId, event.error));
			}
			state.erroredTurns.delete(turnKey);
			// A stop reads as a signal exit: the client resolves `interrupted` from it.
			frames.push(
				bridgeEvent(
					'process:exit',
					processId,
					event.exitCode,
					event.outcome === 'interrupted' ? 'SIGINT' : null
				)
			);
			return frames;
		}
		// A transcript that grew outside a turn: the client reads the tab again. (A client's own
		// `gap`, for events it missed, never comes from here.)
		case 'gap':
			return [bridgeEvent(TRANSCRIPT_CHANGED_CHANNEL, ...transcriptChangedArgs(agentId, tabId))];
		// `started` is learned from the first frame.
		case 'started':
			return [];
	}
}

/** A run's progress, output, usage, reasoning, and tool calls: the flat state frame and the run's own batch process. */
function autoRunFrames(agentId: string, run: AutoRunRunEvent): Frame[] {
	switch (run.kind) {
		case 'state':
			return [autoRunStateFrame(agentId, run.state ? progressToWire(run.state) : null)];
		case 'output':
			return [bridgeEvent('process:data', run.processId, run.text)];
		case 'usage':
			return [bridgeEvent('process:usage', run.processId, run.usage)];
		case 'thinking':
			return [bridgeEvent('process:thinking-chunk', run.processId, run.text)];
		case 'tool':
			// The desktop's own `process:tool-execution` payload, which `parseBatchFrame()` reads.
			return [
				bridgeEvent('process:tool-execution', run.processId, {
					toolName: run.toolName,
					...(run.state !== undefined ? { state: run.state } : {}),
					...(run.toolCallId ? { toolCallId: run.toolCallId } : {}),
					timestamp: run.at,
				}),
			];
	}
}

/**
 * A chat as the desktop bridge reports it (`get_group_chats`, `get_group_chat_state`): the inverse
 * of `parseGroupChatRecord`. `topic` is the chat's name, the provider rides as `toolType`, and a
 * line's time is epoch ms, which that parser reads as it reads the desktop's ISO strings.
 */
export function groupChatToWire(chat: GroupChatRecord): Frame {
	return {
		id: chat.id,
		topic: chat.name,
		...(chat.moderatorProvider ? { moderatorAgentId: chat.moderatorProvider } : {}),
		participants: chat.participants.map((participant) => ({
			sessionId: participant.sessionId,
			name: participant.name,
			toolType: participant.provider,
		})),
		messages: chat.lines.map((line) => ({
			id: line.id,
			participantId: line.from,
			participantName: line.from,
			content: line.text,
			timestamp: line.at,
			role: line.from === 'user' ? 'user' : 'assistant',
		})),
		isActive: chat.state !== 'idle',
		state: chat.state,
		archived: chat.archived,
	};
}

/**
 * The `groupChat:*` channel a chat event travels on, in the desktop's own shapes: the inverse of
 * `parseGroupChatFrame`. A `gap` is the client's own signal that it missed events, so none is sent.
 */
function groupChatFrames(chatId: string, event: GroupChatEvent): Frame[] {
	switch (event.kind) {
		case 'message':
			return [
				bridgeEvent('groupChat:message', chatId, {
					timestamp: new Date(event.line.at).toISOString(),
					from: event.line.from,
					content: event.line.text,
				}),
			];
		case 'state':
			return [bridgeEvent('groupChat:stateChange', chatId, event.state)];
		case 'participant':
			return [
				bridgeEvent(
					'groupChat:participantState',
					chatId,
					event.name,
					event.working ? 'working' : 'idle'
				),
			];
		case 'participants':
			return [
				bridgeEvent(
					'groupChat:participantsChanged',
					chatId,
					event.participants.map((participant) => ({
						sessionId: participant.sessionId,
						name: participant.name,
						toolType: participant.provider,
						agentId: participant.provider,
					}))
				),
			];
		case 'gap':
			return [];
	}
}

/**
 * The frames one runtime event becomes. Tab events are left out: every tab change is followed by an
 * `agent.updated` carrying the whole agent, which is what a client reads tabs from.
 */
export function framesForEvent(event: MaestroEvent, state: FrameState): Frame[] {
	switch (event.type) {
		case 'agent.added':
		case 'agent.updated': {
			const agent = state.liveTabs
				? withLiveTabState(
						event.agent,
						state.liveTabs(event.agent.id),
						state.retryingTabs?.(event.agent.id),
						state.autoDrives?.(),
						state.pianolaDrives
					)
				: event.agent;
			return [bridgeEvent('sessions:lifecycleSync', { added: [agent], removedIds: [] })];
		}
		case 'agent.removed':
			return [{ type: 'session_removed', sessionId: event.agentId }];
		case 'settings.changed':
			return [bridgeEvent('settings:externalChange')];
		case 'turn':
			return turnFrames(event.agentId, event.tabId, event.event, state);
		case 'queue.changed':
			return [queueChangedFrame(event.agentId, event.items, event.exit)];
		case 'autorun':
			return autoRunFrames(event.agentId, event.event);
		case 'autorun.ended':
			return [autoRunEndedFrame(event.agentId, event.outcome)];
		case 'history.changed':
			// The frame a desktop's History watcher sends (`history:externalChange`), so a client reads
			// both host kinds the same way.
			return [bridgeEvent('history:externalChange', event.agentId)];
		case 'groupChat':
			return groupChatFrames(event.chatId, event.event);
		default:
			return [];
	}
}
