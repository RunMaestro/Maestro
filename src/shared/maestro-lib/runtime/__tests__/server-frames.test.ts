import { describe, expect, it } from 'vitest';

import { parseAutoRunProgress } from '../../autorun/progress';
import {
	parseProcessFrame,
	parseTranscriptChangedFrame,
	TRANSCRIPT_CHANGED_CHANNEL,
} from '../../client/bridge-frames';
import type { MaestroEvent, QueuedTurn, TurnEvent } from '../../client/types';
import {
	makeGroupChatLine,
	parseGroupChatFrame,
	parseGroupChatRecord,
	type GroupChatEvent,
	type GroupChatRecord,
} from '../../groupchat/chat';
import type { AgentRecord } from '../../store/records';
import {
	createFrameState,
	framesForEvent,
	groupChatToWire,
	progressToWire,
	queueChangedFrame,
	queuedTurnsToWire,
	tabProcessId,
	withLiveTabState,
	type Frame,
} from '../server-frames';

const turn = (event: TurnEvent): MaestroEvent => ({
	type: 'turn',
	agentId: 'a1',
	tabId: 't1',
	event,
});

/** Run a frame through the client's own parser, as the TUI would. */
function parsed(frame: Frame) {
	return parseProcessFrame(frame.channel as string, frame.args as unknown[]);
}

describe('progressToWire', () => {
	it('round-trips through the client parser', () => {
		const progress = parseAutoRunProgress({
			isRunning: true,
			isStopping: false,
			totalTasks: 3,
			completedTasks: 1,
			currentTaskIndex: 1,
			documents: ['one', 'two'],
			currentDocumentIndex: 1,
			currentDocTasksTotal: 3,
			currentDocTasksCompleted: 1,
			totalTasksAcrossAllDocs: 5,
			completedTasksAcrossAllDocs: 2,
			loopEnabled: true,
			loopIteration: 2,
			startTime: 99,
			worktreeBranch: 'wt',
			currentTurn: { model: 'claude-opus-5-6', effort: 'high' },
			errorPaused: true,
			errorMessage: 'rate limited',
			errorType: 'rate_limit',
			errorRecoverable: true,
			errorTaskDescription: 'task',
			errorDocumentIndex: 1,
		});
		expect(progress).not.toBeNull();
		expect(parseAutoRunProgress(progressToWire(progress!))).toEqual(progress);
	});

	it('round-trips a goal run', () => {
		const progress = parseAutoRunProgress({
			isRunning: true,
			totalTasks: 0,
			completedTasks: 0,
			currentTaskIndex: 0,
			goalMode: true,
			goalText: 'Refresh the receipts',
			goalExitCriteria: 'Every receipt matches its source',
			goalProgress: 40,
			goalRationale: 'half way',
			goalIteration: 2,
		});
		expect(progress!.goal).toMatchObject({
			text: 'Refresh the receipts',
			exitCriteria: 'Every receipt matches its source',
		});
		expect(parseAutoRunProgress(progressToWire(progress!))).toEqual(progress);
	});
});

describe('framesForEvent', () => {
	it('sends a turn event as the process channel the client parses back', () => {
		const state = createFrameState();
		const id = tabProcessId('a1', 't1');
		const at = 1;

		const text = framesForEvent(turn({ kind: 'text', at, text: 'hello' }), state);
		expect(parsed(text[0])).toEqual({
			target: { kind: 'tab', agentId: 'a1', tabId: 't1' },
			frame: { kind: 'stream', event: { kind: 'text', text: 'hello' } },
		});

		// Parity R58: a thinking chunk that is also answer text keeps the flag across the wire.
		const answer = framesForEvent(
			turn({ kind: 'thinking', at, text: 'Part', answer: true }),
			state
		);
		expect(answer[0].args).toEqual([id, 'Part', true]);
		expect(parsed(answer[0])?.frame).toEqual({
			kind: 'stream',
			event: { kind: 'thinking', text: 'Part', answer: true },
		});
		const reasoning = framesForEvent(turn({ kind: 'thinking', at, text: 'Hmm' }), state);
		expect(reasoning[0].args).toEqual([id, 'Hmm']);

		const tool = framesForEvent(
			turn({
				kind: 'tool',
				at,
				tool: { id: 'c1', name: 'Read', status: 'completed', detail: { input: { path: 'x' } } },
			}),
			state
		);
		expect(parsed(tool[0])?.frame).toEqual({
			kind: 'stream',
			event: {
				kind: 'tool',
				tool: {
					name: 'Read',
					status: 'completed',
					id: 'c1',
					detail: { input: { path: 'x' }, status: 'completed' },
				},
			},
		});

		const session = framesForEvent(turn({ kind: 'session', at, providerSessionId: 'p1' }), state);
		expect(session[0]).toMatchObject({ channel: 'process:session-id', args: [id, 'p1'] });
	});

	it('ends a turn with an exit, and a stop reads as a signal', () => {
		const state = createFrameState();
		const done = framesForEvent(
			turn({ kind: 'outcome', at: 1, outcome: 'completed', exitCode: 0 }),
			state
		);
		expect(parsed(done[0])?.frame).toEqual({ kind: 'exit', exitCode: 0, signal: null });

		const stopped = framesForEvent(
			turn({ kind: 'outcome', at: 2, outcome: 'interrupted', exitCode: null }),
			state
		);
		expect(parsed(stopped[0])?.frame).toEqual({ kind: 'exit', exitCode: null, signal: 'SIGINT' });
	});

	it('reports an outcome error once', () => {
		const state = createFrameState();
		const error = { type: 'auth_expired', message: 'x', recoverable: true, timestamp: 1 } as never;
		const seen = framesForEvent(turn({ kind: 'error', at: 1, error }), state);
		expect(seen).toHaveLength(1);
		const ended = framesForEvent(
			turn({ kind: 'outcome', at: 2, outcome: 'crashed', exitCode: 1, error }),
			state
		);
		expect(ended.map((frame) => frame.channel)).toEqual(['process:exit']);

		// An error only the outcome carries is still said, before the exit.
		const lone = framesForEvent(
			turn({ kind: 'outcome', at: 3, outcome: 'crashed', exitCode: 1, error }),
			createFrameState()
		);
		expect(lone.map((frame) => frame.channel)).toEqual(['agent:error', 'process:exit']);
	});

	it('says nothing for a turn start or a tab change', () => {
		const state = createFrameState();
		expect(framesForEvent(turn({ kind: 'started', at: 1 }), state)).toEqual([]);
		expect(
			framesForEvent({ type: 'tab.updated', agentId: 'a1', tab: { id: 't1' } }, state)
		).toEqual([]);
	});

	it('sends a gap (a tab written outside a turn) as the frame that tells a client to read the tab again (M13)', () => {
		const frames = framesForEvent(turn({ kind: 'gap', at: 1 }), createFrameState());
		expect(frames).toHaveLength(1);
		expect(frames[0].channel).toBe(TRANSCRIPT_CHANGED_CHANNEL);
		const args = frames[0].args as unknown[];
		expect(args).toEqual([tabProcessId('a1', 't1'), 'a1', 't1']);
		expect(parseTranscriptChangedFrame(args)).toEqual({ kind: 'tab', agentId: 'a1', tabId: 't1' });
		// Not a process frame: an older client, which streams only those, ignores it.
		expect(parseProcessFrame(TRANSCRIPT_CHANGED_CHANNEL, args)).toBeNull();
	});

	it("names a tab whose id holds '-ai-' by its own ids, never by splitting the process id (M13)", () => {
		const [frame] = framesForEvent(
			{ ...turn({ kind: 'gap', at: 1 }), tabId: 't-ai-1' } as MaestroEvent,
			createFrameState()
		);
		expect(parseTranscriptChangedFrame(frame.args as unknown[])).toEqual({
			kind: 'tab',
			agentId: 'a1',
			tabId: 't-ai-1',
		});
		// A frame with only the process id (no ids beside it) still parses as before.
		expect(parseTranscriptChangedFrame([tabProcessId('a1', 't1')])).toEqual({
			kind: 'tab',
			agentId: 'a1',
			tabId: 't1',
		});
		expect(parseTranscriptChangedFrame([42])).toBeNull();
	});

	it('pushes an agent as a lifecycle upsert and a removal as session_removed', () => {
		const state = createFrameState();
		const agent = { id: 'a1', name: 'Alpha', toolType: 'claude-code' };
		expect(framesForEvent({ type: 'agent.updated', agent }, state)).toEqual([
			{
				type: 'bridge.event',
				channel: 'sessions:lifecycleSync',
				args: [{ added: [agent], removedIds: [] }],
			},
		]);
		expect(framesForEvent({ type: 'agent.removed', agentId: 'a1' }, state)).toEqual([
			{ type: 'session_removed', sessionId: 'a1' },
		]);
	});

	it('says on an agent record that the host answers its turns, only while it does', () => {
		const agent = { id: 'a1', name: 'Alpha', toolType: 'claude-code', aiTabs: [{ id: 't1' }] };
		const sent = (autoDrives: boolean) =>
			framesForEvent(
				{ type: 'agent.updated', agent },
				createFrameState(
					() => new Map(),
					undefined,
					() => autoDrives
				)
			)[0];
		expect(sent(true)).toMatchObject({ args: [{ added: [{ hostAutoDrives: true }] }] });
		expect(JSON.stringify(sent(false))).not.toContain('hostAutoDrives');
	});

	it('pushes a run as autorun_state, output, and usage on its batch process', () => {
		const state = createFrameState();
		const progress = parseAutoRunProgress({
			isRunning: true,
			totalTasks: 1,
			completedTasks: 0,
			currentTaskIndex: 0,
		});
		const [frame] = framesForEvent(
			{ type: 'autorun', agentId: 'a1', event: { kind: 'state', at: 1, state: progress } },
			state
		);
		expect(frame).toMatchObject({ type: 'autorun_state', sessionId: 'a1' });
		expect(
			framesForEvent(
				{ type: 'autorun', agentId: 'a1', event: { kind: 'state', at: 2, state: null } },
				state
			)[0]
		).toEqual({ type: 'autorun_state', sessionId: 'a1', state: null });
		expect(
			framesForEvent(
				{
					type: 'autorun',
					agentId: 'a1',
					event: { kind: 'output', at: 3, processId: 'a1-batch-5', text: 'ticking' },
				},
				state
			)[0]
		).toEqual({ type: 'bridge.event', channel: 'process:data', args: ['a1-batch-5', 'ticking'] });
	});

	it("sends a run's reasoning and tool calls on the desktop's own channels", () => {
		const state = createFrameState();
		expect(
			framesForEvent(
				{
					type: 'autorun',
					agentId: 'a1',
					event: { kind: 'thinking', at: 3, processId: 'a1-batch-5', text: 'Reading first' },
				},
				state
			)
		).toEqual([
			{
				type: 'bridge.event',
				channel: 'process:thinking-chunk',
				args: ['a1-batch-5', 'Reading first'],
			},
		]);
		const toolState = { status: 'running', input: { file_path: '/w/a.ts' } };
		expect(
			framesForEvent(
				{
					type: 'autorun',
					agentId: 'a1',
					event: {
						kind: 'tool',
						at: 4,
						processId: 'a1-batch-5',
						toolName: 'Read',
						state: toolState,
						toolCallId: 'c1',
					},
				},
				state
			)
		).toEqual([
			{
				type: 'bridge.event',
				channel: 'process:tool-execution',
				args: [
					'a1-batch-5',
					{ toolName: 'Read', state: toolState, toolCallId: 'c1', timestamp: 4 },
				],
			},
		]);
	});

	it('pushes how a run ended as autorun_ended, so a remote client is told too', () => {
		const outcome = { status: 'error', reason: 'ENOSPC' } as const;
		expect(
			framesForEvent({ type: 'autorun.ended', agentId: 'a1', at: 4, outcome }, createFrameState())
		).toEqual([{ type: 'autorun_ended', sessionId: 'a1', outcome }]);
	});

	// L31: the frame a desktop's History watcher sends, so a client reads both host kinds alike.
	it('pushes a History write as the history:externalChange a desktop host sends', () => {
		expect(framesForEvent({ type: 'history.changed', agentId: 'a1' }, createFrameState())).toEqual([
			{ type: 'bridge.event', channel: 'history:externalChange', args: ['a1'] },
		]);
	});
});

describe('withLiveTabState', () => {
	const agent = (overrides: Partial<AgentRecord> = {}): AgentRecord => ({
		id: 'a1',
		name: 'Alpha',
		toolType: 'claude-code',
		state: 'idle',
		aiTabs: [
			{ id: 't1', state: 'idle' },
			{ id: 't2', state: 'idle' },
		],
		...overrides,
	});

	it('marks a running tab busy with its start time, and the agent busy', () => {
		const live = withLiveTabState(agent(), new Map([['t1', 500]]));
		expect(live.state).toBe('busy');
		expect(live.aiTabs).toEqual([
			{ id: 't1', state: 'busy', thinkingStartTime: 500 },
			{ id: 't2', state: 'idle' },
		]);
	});

	it('clears a stored busy tab and a stale start time when nothing runs', () => {
		const live = withLiveTabState(
			agent({
				state: 'busy',
				aiTabs: [
					{ id: 't1', state: 'busy', thinkingStartTime: 1 },
					{ id: 't2', state: 'idle', thinkingStartTime: 2 },
				],
			}),
			new Map()
		);
		expect(live.state).toBe('idle');
		expect(live.aiTabs).toEqual([
			{ id: 't1', state: 'idle' },
			{ id: 't2', state: 'idle' },
		]);
	});

	it('replaces an older start time on a tab that runs again', () => {
		const live = withLiveTabState(
			agent({ aiTabs: [{ id: 't1', state: 'busy', thinkingStartTime: 1 }] }),
			new Map([['t1', 9]])
		);
		expect(live.aiTabs).toEqual([{ id: 't1', state: 'busy', thinkingStartTime: 9 }]);
	});

	it('returns the same record when nothing changes', () => {
		const idle = agent();
		expect(withLiveTabState(idle, new Map())).toBe(idle);
		const busy = agent({
			state: 'busy',
			aiTabs: [{ id: 't1', state: 'busy', thinkingStartTime: 7 }],
		});
		expect(withLiveTabState(busy, new Map([['t1', 7]]))).toBe(busy);
		const tabless: AgentRecord = { id: 'a1', name: 'Alpha', toolType: 'claude-code' };
		expect(withLiveTabState(tabless, new Map([['t1', 7]]))).toBe(tabless);
	});

	it('says of every tab whether the host retries its failed turn', () => {
		const live = withLiveTabState(agent(), new Map(), new Set(['t2']));
		expect(live.aiTabs).toEqual([
			{ id: 't1', state: 'idle', retryPending: false },
			{ id: 't2', state: 'idle', retryPending: true },
		]);
	});

	it('keeps a stored state other than busy when nothing runs, and overrides it while a tab runs', () => {
		const errored = agent({ state: 'error' });
		expect(withLiveTabState(errored, new Map())).toBe(errored);
		expect(withLiveTabState(errored, new Map([['t2', 3]])).state).toBe('busy');
	});
});

describe('queue frames', () => {
	const items: QueuedTurn[] = [
		{ itemId: 'q1', tabId: 't1', queuedAt: 10, kind: 'message', text: 'next', paused: false },
		{ itemId: 'q2', tabId: 't2', queuedAt: 20, kind: 'command', text: '/go', paused: true },
	];
	const wire = [
		{ id: 'q1', timestamp: 10, tabId: 't1', type: 'message', text: 'next', paused: false },
		{ id: 'q2', timestamp: 20, tabId: 't2', type: 'command', text: '/go', paused: true },
	];

	it("projects waiting messages in list_queue's item shape", () => {
		expect(queuedTurnsToWire(items)).toEqual(wire);
	});

	it('carries the read-only and save to History choices, so a Move Back keeps them (#2195)', () => {
		const chosen: QueuedTurn = {
			...items[0],
			readOnly: true,
			readOnlyChoice: 'sender',
			saveToHistory: false,
		};
		expect(queuedTurnsToWire([chosen])).toEqual([
			{ ...wire[0], readOnly: true, readOnlyChoice: 'sender', saveToHistory: false },
		]);
	});

	it('sends a queue.changed as a queue_changed frame', () => {
		expect(queueChangedFrame('a1', items)).toEqual({
			type: 'queue_changed',
			sessionId: 'a1',
			items: wire,
			namesExits: true,
		});
		expect(
			framesForEvent({ type: 'queue.changed', agentId: 'a1', items: [] }, createFrameState())
		).toEqual([{ type: 'queue_changed', sessionId: 'a1', items: [], namesExits: true }]);
	});

	it('names how an item left the queue: started or removed (M14)', () => {
		for (const exit of ['started', 'removed'] as const) {
			expect(
				framesForEvent(
					{
						type: 'queue.changed',
						agentId: 'a1',
						items: [],
						namesExits: true,
						exit: { itemId: 'q1', exit },
					},
					createFrameState()
				)
			).toEqual([
				{
					type: 'queue_changed',
					sessionId: 'a1',
					items: [],
					namesExits: true,
					exit: { itemId: 'q1', exit },
				},
			]);
		}
	});
});

describe('framesForEvent live tab state', () => {
	it('lays the live tab state over an agent push when the state has liveTabs', () => {
		const lookups: string[] = [];
		const state = createFrameState((agentId) => {
			lookups.push(agentId);
			return new Map([['t1', 42]]);
		});
		const agent: AgentRecord = {
			id: 'a1',
			name: 'Alpha',
			toolType: 'claude-code',
			state: 'idle',
			aiTabs: [{ id: 't1', state: 'idle' }],
		};
		for (const type of ['agent.added', 'agent.updated'] as const) {
			const [frame] = framesForEvent({ type, agent }, state);
			const [sync] = frame.args as Array<{ added: AgentRecord[] }>;
			expect(sync.added[0]).toMatchObject({
				state: 'busy',
				aiTabs: [{ id: 't1', state: 'busy', thinkingStartTime: 42 }],
			});
		}
		expect(lookups).toEqual(['a1', 'a1']);
		// The stored record is not touched.
		expect(agent.aiTabs?.[0].state).toBe('idle');
	});
});

describe('group chats', () => {
	const chat: GroupChatRecord = {
		id: 'c1',
		name: 'Release review',
		moderatorProvider: 'claude-code',
		participants: [{ sessionId: 's-a', name: 'Alpha', provider: 'codex' }],
		state: 'agent-working',
		working: ['Alpha'],
		archived: false,
		lines: [
			makeGroupChatLine('user', 'Ship it?', 1_000),
			makeGroupChatLine('Alpha', 'Yes.', 2_000),
		],
	};

	it('projects a chat the way the desktop bridge reports it, and the client reads it back', () => {
		const read = parseGroupChatRecord(groupChatToWire(chat));

		expect(read).toMatchObject({
			id: 'c1',
			name: 'Release review',
			moderatorProvider: 'claude-code',
			state: 'agent-working',
			archived: false,
			participants: chat.participants,
		});
		// The lines survive with the same identity, so a snapshot and a push of one line agree.
		expect(read?.lines.map((line) => line.id)).toEqual(chat.lines.map((line) => line.id));
	});

	it('marks the user’s lines as the user’s and everyone else’s as the assistant’s', () => {
		const wire = groupChatToWire(chat) as { messages: Array<{ role: string }> };
		expect(wire.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
	});

	/** Every event, as a frame, through the client's own parser. */
	const roundTrip = (event: GroupChatEvent): GroupChatEvent | undefined => {
		const [frame] = framesForEvent({ type: 'groupChat', chatId: 'c1', event }, createFrameState());
		if (!frame) return undefined;
		const parsed = parseGroupChatFrame(frame.channel as string, frame.args as unknown[], event.at);
		expect(parsed?.chatId).toBe('c1');
		return parsed?.event;
	};

	it.each<GroupChatEvent>([
		{ kind: 'message', at: 5_000, line: makeGroupChatLine('Beta', 'Looks fine.', 5_000) },
		{ kind: 'state', at: 5_000, state: 'moderator-thinking' },
		{ kind: 'participant', at: 5_000, name: 'Alpha', working: true },
		{ kind: 'participant', at: 5_000, name: 'Alpha', working: false },
		{
			kind: 'participants',
			at: 5_000,
			participants: [{ sessionId: 's-a', name: 'Alpha', provider: 'codex' }],
		},
	])('sends a $kind event the client reads as the same event', (event) => {
		expect(roundTrip(event)).toEqual(event);
	});

	it('sends nothing for a gap: that is the client’s own signal', () => {
		expect(
			framesForEvent(
				{ type: 'groupChat', chatId: 'c1', event: { kind: 'gap', at: 1 } },
				createFrameState()
			)
		).toEqual([]);
	});
});
