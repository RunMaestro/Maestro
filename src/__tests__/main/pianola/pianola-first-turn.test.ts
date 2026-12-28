/**
 * A first turn that is over before Pianola has seen its chat. The host's own record of turns,
 * the census, the switch and the worker cycle are the real ones; only sending is not.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A flush per write stalls on Windows, and nothing here is about surviving a power cut.
vi.mock('fs', async (importOriginal) => ({
	...(await importOriginal<typeof import('fs')>()),
	fsyncSync: vi.fn(),
}));

import { NativeCurrentTurns } from '../../../main/pianola/current-turn';
import { migratePianolaLegacyWatches } from '../../../main/pianola/pianola-legacy-migration';
import type { AgentRun } from '../../../shared/agent-run';
import { currentTurnMessages, type CurrentTurnMessage } from '../../../shared/currentTurn';
import { createPianolaFsStore, type PianolaFsStore } from '../../../shared/pianola/fs-store';
import {
	pianolaScopeSnapshotFromDesktop,
	runPianolaScopeCycle,
	type PianolaScopeCycleDeps,
} from '../../../shared/pianola/pianola-scope-cycle';
import type { PianolaSupervisedTarget } from '../../../shared/pianola/storage';

const scopeId = '11111111-1111-4111-8111-111111111111';
const PROVIDER = 'claude-code';

interface Chat {
	agentId: string;
	tabId: string;
	createdAt: number;
	busy: boolean;
	/** What the session file holds, which trails the app. */
	stored: boolean;
	storedSession: string | null;
	order: string[];
	sequence: number;
}

let dir: string;
let store: PianolaFsStore;
let turns: NativeCurrentTurns;
let chats: Chat[];
let now: number;
let runs: number;
let groups: Record<string, string>;
let answered: string[];
let handed: string[];

const target = (extra: Partial<PianolaSupervisedTarget> = {}): PianolaSupervisedTarget => ({
	id: scopeId,
	kind: 'watch-scope',
	enabled: true,
	createdAt: 1,
	managerAgentId: 'manager',
	selection: {
		label: 'Covered',
		mode: 'agents-and-groups',
		agentIds: ['worker'],
		groupIds: ['covered'],
		excludedAgentIds: [],
	},
	delegationPolicy: {
		version: 1,
		revision: 1,
		enabled: true,
		managerAgentId: 'manager',
		coverage: 'selected-agents',
		ruleSetRevision: 'rules',
	},
	...extra,
});

const owner = (id: string) => ({
	id,
	cwd: path.join(dir, id),
	parentSessionId: null,
	groupId: groups[id] ?? null,
	isPianola: id === 'manager',
	remote: false,
});

function census() {
	now += 10;
	return pianolaScopeSnapshotFromDesktop({
		success: true,
		supervisionVersion: 1,
		complete: true,
		capturedAt: now,
		owners: ['manager', 'worker', 'other'].map(owner),
		sessions: chats
			.filter(({ stored }) => stored)
			.map(({ agentId, tabId, createdAt, busy, storedSession }) => {
				const { messages: _messages, ...currentTurn } = turns.read(
					{
						agentId,
						tabId,
						createdAt,
						provider: PROVIDER,
						agentSessionId: storedSession,
						open: true,
					},
					undefined,
					false
				);
				return {
					tabId,
					agentId,
					createdAt,
					agentSessionId: storedSession,
					supervision: {
						...owner(agentId),
						lineageComplete: true,
						paused: false,
						busy,
						consult: false,
						ephemeral: false,
						currentTurn,
						cursorAvailable: true,
						cursor: null,
					},
				};
			}),
		tabs: [],
	});
}

function cycle() {
	const read = (chat: Chat) =>
		turns.read({ ...chat, provider: PROVIDER, agentSessionId: chat.storedSession, open: true });
	const deps: PianolaScopeCycleDeps = {
		store,
		readSnapshot: async () => census(),
		readTranscript: async ({ agentId, tabId }) => {
			const currentTurn = read(chats.find((chat) => chat.tabId === tabId)!);
			return { agentId, tabId, messages: currentTurnMessages(currentTurn), currentTurn };
		},
		dispatch: async (_target, _answer, guard) => {
			answered.push(guard.messageId);
			return { status: 'accepted' };
		},
		requestJudgment: async (_request, guard) => {
			handed.push(guard.messageId);
			return { status: 'accepted' };
		},
		watch: {
			readRules: store.readRules,
			recordDecision: store.appendDecision,
			now: () => new Date(now).toISOString(),
			genId: () => `decision-${answered.length + handed.length}-${now}`,
			log: () => {},
		},
	};
	return runPianolaScopeCycle(scopeId, deps, { dryRun: false });
}

const newChat = (tabId: string, agentId = 'worker', extra: Partial<Chat> = {}): Chat => {
	const chat: Chat = {
		agentId,
		tabId,
		createdAt: ++now,
		busy: false,
		stored: true,
		storedSession: null,
		order: [],
		sequence: 0,
		...extra,
	};
	chats.push(chat);
	return chat;
};

function commit(chat: Chat, rows: CurrentTurnMessage[], runtime?: { agentSessionId: string }) {
	for (const { id } of rows) if (!chat.order.includes(id)) chat.order.push(id);
	const sequence = ++chat.sequence;
	turns.commit({
		sessionId: chat.agentId,
		tabId: chat.tabId,
		field: 'logs',
		upserts: rows,
		removedIds: [],
		orderIds: rows.length ? chat.order : [],
		runtime,
		...(sequence === 1 && { snapshot: true }),
		observation: {
			sourceGeneration: `window-of-${turns.generation}`,
			sequence,
			createdAt: chat.createdAt,
			provider: PROVIDER,
		},
	});
}

const row = (id: string, source: string, text: string): CurrentTurnMessage => ({
	id,
	source,
	text,
	timestamp: now,
});

const ask = (chat: Chat, id: string, text = 'Should I name it count or total?') =>
	commit(chat, [row(id, 'ai', text)]);

/** The provider names its session, and the window confirms it. The session file comes later. */
function nameSession(chat: Chat, agentSessionId: string) {
	turns.announce(`${chat.agentId}-ai-${chat.tabId}`, agentSessionId);
	commit(chat, [], { agentSessionId });
}

/** The window opens the chat empty before it sends the first message, as the app does. */
function openEmpty(chat: Chat) {
	turns.commit({
		sessionId: chat.agentId,
		tabId: chat.tabId,
		field: 'logs',
		snapshot: true,
		upserts: [],
		removedIds: [],
		orderIds: [],
		runtime: { state: 'idle' },
		observation: {
			sourceGeneration: `window-of-${turns.generation}`,
			sequence: ++chat.sequence,
			createdAt: chat.createdAt,
			provider: PROVIDER,
			emptyCreation: true,
		},
	});
}

const prompt = (chat: Chat, id: string) => commit(chat, [row(id, 'user', 'Name the variable.')]);

function begin(chat: Chat, id: string) {
	const processId = `${chat.agentId}-ai-${chat.tabId}`;
	turns.spawning(processId);
	turns.begin(
		{
			id: `run-${++runs}`,
			sessionId: processId,
			tabId: chat.tabId,
			provider: PROVIDER,
			status: 'running',
			metadata: {
				nativeTabSession: {
					agentId: chat.agentId,
					tabId: chat.tabId,
					createdAt: chat.createdAt,
					initialSessionId: chat.storedSession,
				},
			},
		} as unknown as AgentRun,
		id
	);
	chat.busy = true;
}

function startTurn(chat: Chat, id: string) {
	prompt(chat, id);
	begin(chat, id);
}

function wholeTurn(chat: Chat, id: string) {
	startTurn(chat, `user-${id}`);
	ask(chat, `ask-${id}`);
	chat.busy = false;
}

const switchOn = (drive = true) =>
	migratePianolaLegacyWatches(target(drive ? { drive: true } : { onlyWatch: true }), {
		store,
		snapshot: census,
		canFence: () => true,
		featureEnabled: () => true,
	});

beforeEach(async () => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pianola-first-turn-'));
	store = createPianolaFsStore({ resolveDir: () => dir, indent: 2, trailingNewline: true });
	store.writeRules([
		{
			id: 'naming',
			scope: 'global',
			enabled: true,
			priority: 1,
			match: { kinds: ['question'], maxRisk: 'low' },
			action: 'auto_answer',
			answer: 'count',
			createdAt: 1,
			updatedAt: 1,
		},
	]);
	turns = new NativeCurrentTurns();
	chats = [];
	now = 1_000_000;
	runs = 0;
	groups = {};
	answered = [];
	handed = [];
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const cycles = async (count: number) => {
	for (let i = 0; i < count; i++) await cycle();
};

describe('a first turn that ends before its chat was seen', () => {
	beforeEach(async () => {
		store.writeSupervisorTargets([target()]);
		await cycle();
	});

	it('is answered once when the chat is listed only after it, beside another new chat', async () => {
		const [one, two] = [
			newChat('one', 'worker', { stored: false }),
			newChat('two', 'worker', { stored: false }),
		];
		wholeTurn(one, '1');
		startTurn(two, 'user-2');
		two.stored = true;
		// This look at the chats is younger than `one`, and does not list it yet.
		await cycle();
		ask(two, 'ask-2');
		two.busy = false;
		one.stored = true;
		await cycles(3);
		expect(answered.sort()).toEqual(['ask-1', 'ask-2']);
	});

	it('is answered once when the chat was at work at the only look before', async () => {
		const chat = newChat('one');
		startTurn(chat, 'user-1');
		await cycle();
		ask(chat, 'ask-1');
		chat.busy = false;
		await cycles(3);
		expect(answered).toEqual(['ask-1']);
	});

	it('is answered once when its provider session is not stored yet', async () => {
		const chat = newChat('one');
		startTurn(chat, 'user-1');
		nameSession(chat, 'session-1');
		await cycle();
		ask(chat, 'ask-1');
		chat.busy = false;
		await cycle();
		expect(answered).toEqual([]);
		chat.storedSession = 'session-1';
		await cycles(3);
		expect(answered).toEqual(['ask-1']);
	});

	it.each([[0], [1], [2], [3], [4], [5]])(
		'is answered once in a chat the app opened, with a look after step %i',
		async (looked) => {
			const chat = newChat('one');
			const steps = [
				() => openEmpty(chat),
				() => prompt(chat, 'user-1'),
				() => begin(chat, 'user-1'),
				() => nameSession(chat, 'session-1'),
				() => ask(chat, 'ask-1'),
			];
			for (const [index, step] of steps.entries()) {
				if (index === looked) await cycle();
				step();
				// Every look from the chosen one on, as events wake the worker.
				if (index >= looked) await cycle();
			}
			chat.busy = false;
			await cycle();
			chat.storedSession = 'session-1';
			await cycles(3);
			expect(answered).toEqual(['ask-1']);
		}
	);

	it('is answered after a restart, and what stood there before is not', async () => {
		const chat = newChat('one');
		wholeTurn(chat, '1');
		await cycles(2);
		expect(answered).toEqual(['ask-1']);
		const resting = newChat('two');
		// The app starts again. Both chats come back with their old text.
		turns = new NativeCurrentTurns();
		for (const each of [chat, resting]) each.sequence = 0;
		commit(resting, [row('old-user', 'user', 'Go.'), row('old-ask', 'ai', 'count or total?')]);
		wholeTurn(chat, '3');
		await cycles(3);
		expect(answered).toEqual(['ask-1', 'ask-3']);
	});

	it('is left alone when the chat was not covered while it ran', async () => {
		const chat = newChat('one', 'other');
		wholeTurn(chat, '1');
		await cycle();
		groups.other = 'covered';
		await cycles(3);
		expect(answered).toEqual([]);
		wholeTurn(chat, '2');
		await cycles(2);
		expect(answered).toEqual(['ask-2']);
	});
});

describe('switching Pianola on', () => {
	it.each(['settling', 'writing', 'starting', 'unlisted'] as const)(
		'reads the first turn of a new chat that was just %s',
		async (state) => {
			const chat = newChat('one', 'worker', { stored: state !== 'unlisted' });
			prompt(chat, 'user-1');
			if (state !== 'starting') begin(chat, 'user-1');
			chat.busy = state !== 'settling';
			if (state === 'writing') ask(chat, 'ask-1', 'Let me look at that. ');
			if (state === 'settling') {
				nameSession(chat, 'session-1');
				ask(chat, 'ask-1');
			}
			await switchOn();
			if (state === 'starting') begin(chat, 'user-1');
			if (state !== 'settling') ask(chat, 'ask-1');
			chat.busy = false;
			chat.stored = true;
			if (state === 'settling') chat.storedSession = 'session-1';
			await cycles(3);
			expect([...answered, ...handed]).toEqual(['ask-1']);
		}
	);

	it('leaves a chat alone that was at rest when it was told to only watch', async () => {
		wholeTurn(newChat('one'), '1');
		await switchOn(false);
		await cycles(3);
		expect([...answered, ...handed]).toEqual([]);
		expect(store.readDecisions()).toEqual([]);
	});
});
