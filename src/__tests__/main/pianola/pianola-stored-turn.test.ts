/**
 * @file pianola-stored-turn.test.ts
 * @description A turn that waited while Maestro was restarted or paused is answered once.
 */

import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../main/stores', () => ({
	getSettingsStore: () => ({
		get: (key: string, fallback?: unknown) =>
			key === 'encoreFeatures' ? { pianola: true } : fallback,
	}),
	getSessionsStore: () => ({ get: () => [] }),
}));

import { answerStoredTurn } from '../../../main/pianola/pianola-decisions';
import { awaitsDriver } from '../../../main/pianola/pianola-driver';
import { pianolaNewTabSpawns } from '../../../main/pianola/pianola-new-tab-dispatch';
import { PIANOLA_DRIVE_REASON } from '../../../shared/pianola/pianola-watcher';
import {
	DRIVEN_DEADLINE_MS,
	reconcilePianolaDecision,
} from '../../../shared/pianola/pianola-decision-lifecycle';
import {
	LAST_MESSAGE_CHANGED_REASON,
	type SessionHistoryMessage,
} from '../../../shared/sessionHistoryMessages';
import type { PianolaDecisionRecord, PianolaDriveRecord } from '../../../shared/pianola/storage';

const drive: PianolaDriveRecord = {
	version: 1,
	outcome: 'send',
	kind: 'continue',
	reason: 'Open.',
};
const row = (id: string, role: 'user' | 'assistant', content: string): SessionHistoryMessage => ({
	id,
	role,
	source: role === 'user' ? 'user' : 'ai',
	content,
	timestamp: '2026-12-26T10:00:00.000Z',
});

function setUp() {
	const handed = {
		id: 'd',
		agentId: 'a',
		tabId: 't',
		dryRun: false,
		dispatched: false,
		classification: { kind: 'question', risk: 'low', evidence: { messageId: 'r1' } },
		decision: { action: 'escalate', matchedRuleId: null, reason: PIANOLA_DRIVE_REASON },
		drive: { version: 1, outcome: 'reading', reason: '' },
		lifecycle: {
			version: 1,
			managerAgentId: 'pianola',
			status: 'mira_processing',
			phase: 'judgment',
			delivery: 'accepted',
			source: { kind: 'unknown' },
			updatedAt: '2026-12-26T10:00:00.000Z',
			deadlineAt: 1,
			guard: {
				scopeId: 'all',
				messageId: 'r1',
				// Another run of Maestro saw it, so nothing live knows this cursor any more.
				cursor: { id: 'r1', count: 2, textLength: 4, native: { generation: 'before' } },
			},
		},
	} as unknown as PianolaDecisionRecord;
	const log = [handed];
	const scope = {
		id: 'all',
		kind: 'watch-scope',
		enabled: true,
		drive: true,
		managerAgentId: 'pianola',
		selection: {
			version: 1,
			mode: 'everything',
			agentIds: [],
			groupIds: [],
			excludedAgentIds: [],
			excludedGroupIds: [],
		},
	};
	const store = {
		readDecisions: () => log,
		appendDecision: (record: PianolaDecisionRecord) => {
			log[log.findIndex(({ id }) => id === record.id)] = record;
		},
		readSupervisorTargets: () => [scope],
	};
	const rows = [row('u1', 'user', 'Fix it and add a test.'), row('r1', 'assistant', 'Half.')];
	const owner = {
		id: 'a',
		cwd: '/p',
		groupId: null,
		parentSessionId: null,
		isPianola: false,
		remote: false,
	};
	const started: string[] = [];
	/** As the chat does it: the last row and the new one are one write, then the turn starts. */
	const write = async (
		agentId: string,
		command: string,
		...rest: unknown[]
	): Promise<{ accepted: boolean; reason?: string }> => {
		const [dispatchId, ifLastMessageId] = rest.slice(-2) as [string, string];
		if (rows.at(-1)!.id !== ifLastMessageId)
			return { accepted: false, reason: LAST_MESSAGE_CHANGED_REASON };
		const id = `u${rows.length}`;
		rows.push(row(id, 'user', command));
		const process = `${agentId}-ai-t`;
		pianolaNewTabSpawns.claim(process, dispatchId, undefined, id)();
		started.push(command);
		pianolaNewTabSpawns.started(process, 'run', dispatchId);
		return { accepted: true };
	};
	const executeCommand = vi.fn(write);
	const callbacks = {
		executeCommand,
		getStoredSessionHistory: () => ({ messages: [...rows] }),
		listDesktopSessions: () => ({
			success: true,
			supervisionVersion: 1,
			complete: true,
			capturedAt: 1,
			owners: [owner],
			sessions: [
				{
					agentId: 'a',
					tabId: 't',
					createdAt: 1,
					supervision: {
						...owner,
						lineageComplete: true,
						paused: false,
						busy: false,
						consult: false,
						ephemeral: false,
						cursorAvailable: false,
						cursor: null,
					},
				},
			],
		}),
	};
	const answer = () =>
		answerStoredTurn(callbacks as never, 'd', 'Add the test.', drive, store as never);
	return { answer, executeCommand, log, rows, scope, started, write };
}

describe('a turn that waited over a restart', () => {
	it('is answered once, and never a second time', async () => {
		const { answer, executeCommand, log, started } = setUp();
		expect(await answer()).toEqual({ status: 'accepted' });
		expect(started).toEqual(['Add the test.']);
		expect(log[0]).toMatchObject({
			dispatched: true,
			drive: { outcome: 'send' },
			decision: { answer: 'Add the test.' },
			lifecycle: { phase: 'answer', delivery: 'accepted' },
		});
		// After the next restart nobody takes it up again.
		expect(awaitsDriver(log[0])).toBe(false);
		await expect(answer()).rejects.toThrow('no longer pending');
		expect(executeCommand).toHaveBeenCalledTimes(1);
	});

	it('is never sent again when nobody knows whether the message arrived', async () => {
		const { answer, executeCommand, log } = setUp();
		executeCommand.mockRejectedValue(new Error('Renderer delivery outcome unknown'));
		expect(await answer()).toMatchObject({ status: 'unknown' });
		expect(log[0].lifecycle).toMatchObject({ phase: 'answer', delivery: 'unknown' });
		expect(awaitsDriver(log[0])).toBe(false);
		await expect(answer()).rejects.toThrow('no longer pending');
		pianolaNewTabSpawns.cancelHold('a', 't');
	});

	it('is claimed before anything is sent, so a crash on the way cannot repeat it', async () => {
		const { answer, executeCommand, log } = setUp();
		let claimed: PianolaDecisionRecord | undefined;
		executeCommand.mockImplementation(async () => {
			claimed = log[0];
			return { accepted: false };
		});
		await answer();
		expect(claimed?.lifecycle).toMatchObject({ phase: 'answer', delivery: 'intent' });
		expect(awaitsDriver(claimed!)).toBe(false);
	});

	it('is left alone once somebody wrote there, up to the very moment it is written', async () => {
		const early = setUp();
		early.rows.push(row('u2', 'user', 'Never mind.'));
		await expect(early.answer()).rejects.toThrow('The chat moved on');
		expect(early.executeCommand).not.toHaveBeenCalled();

		const late = setUp();
		late.executeCommand.mockImplementation(async (...args) => {
			late.rows.push(row('u2', 'user', 'Never mind.'));
			return late.write(...args);
		});
		expect(await late.answer()).toEqual({ status: 'rejected', error: 'The chat moved on' });
		expect(late.started).toEqual([]);
	});

	it('starts nothing when Pianola was paused while it was on its way', async () => {
		const { answer, executeCommand, scope, started, write } = setUp();
		executeCommand.mockImplementation(async (...args) => {
			scope.enabled = false;
			return write(...args);
		});
		expect(await answer()).toMatchObject({ status: 'unknown' });
		expect(started).toEqual([]);
		await expect(setUpPaused().answer(), 'paused before it was looked at').rejects.toThrow(
			'does not drive'
		);
		function setUpPaused() {
			const paused = setUp();
			paused.scope.enabled = false;
			return paused;
		}
	});
});

describe('a turn that waited over a pause', () => {
	it('is read after it, however long the pause was', () => {
		const { log } = setUp();
		const paused = {
			...log[0],
			lifecycle: { ...log[0].lifecycle!, status: 'paused' as const, nextActor: 'none' as const },
		};
		const now = '2026-12-27T10:00:00.000Z';
		const tab = { busy: false, paused: false } as never;
		const messages = [{ id: 'r1', role: 'assistant', source: 'ai', content: 'Half.' }] as never;
		const resumed = reconcilePianolaDecision(paused, tab, messages, now);
		expect(awaitsDriver(resumed)).toBe(true);
		expect(resumed.lifecycle!.deadlineAt).toBe(Date.parse(now) + DRIVEN_DEADLINE_MS);
	});
});
