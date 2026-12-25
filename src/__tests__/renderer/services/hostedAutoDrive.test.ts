/**
 * Tests for src/renderer/services/hostedAutoDrive.ts: a hosted turn is handed to
 * Auto Drive once, with its own saved answer, and only when it is ours to answer.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const autoDriveFinishedTurn = vi.hoisted(() => vi.fn());
vi.mock('../../../renderer/services/autoDrive', () => ({ autoDriveFinishedTurn }));

import {
	followHostedAutoDrive,
	pruneHostedAutoDrive,
} from '../../../renderer/services/hostedAutoDrive';
import type { AITab, LogEntry, Session } from '../../../renderer/types';
import { createMockSession } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';

const entry = (id: string, source: LogEntry['source'], timestamp: number): LogEntry => ({
	id,
	source,
	timestamp,
	text: id,
});
const EARLIER = [entry('q1', 'user', 10), entry('a1', 'ai', 20)];
const ANSWERED = [...EARLIER, entry('q2', 'user', 100), entry('a2', 'ai', 150)];

const agent = (tab: Partial<AITab>, session: Partial<Session> = {}) =>
	createMockSession({
		id: 'row',
		autoDrive: { enabled: true, instructions: 'Say yes' },
		aiTabs: [createMockAITab({ id: 't1', state: 'idle', logs: EARLIER, ...tab })],
		...session,
	});
const busy = agent({ state: 'busy', thinkingStartTime: 100 });

const transcript = { read: vi.fn(), isCurrent: vi.fn(() => false) };
const HOST = { ended: true, hostAnswers: false };

beforeEach(() => {
	autoDriveFinishedTurn.mockReset();
	transcript.read.mockReset();
	transcript.isCurrent.mockReset().mockReturnValue(false);
	pruneHostedAutoDrive(new Set());
});

describe('followHostedAutoDrive', () => {
	it("reads the saved transcript first, then hands the turn over once with that turn's answer", () => {
		const ended = agent({});
		followHostedAutoDrive(busy, ended, transcript, HOST);
		// The tab still ends on the turn before: answering now would answer that one again.
		expect(autoDriveFinishedTurn).not.toHaveBeenCalled();
		expect(transcript.read).toHaveBeenCalledWith('t1');

		const saved = agent({ logs: ANSWERED });
		followHostedAutoDrive(ended, saved, transcript, HOST);
		followHostedAutoDrive(saved, saved, transcript, HOST);
		expect(autoDriveFinishedTurn).toHaveBeenCalledTimes(1);
		expect(autoDriveFinishedTurn).toHaveBeenCalledWith('row', 't1');
	});

	it('lets a turn go when the tab starts another or its answer never comes', () => {
		const ended = agent({});
		followHostedAutoDrive(busy, ended, transcript, HOST, 0);
		followHostedAutoDrive(ended, busy, transcript, HOST, 1);
		followHostedAutoDrive(ended, agent({ logs: ANSWERED }), transcript, HOST, 2);

		followHostedAutoDrive(busy, ended, transcript, HOST, 0);
		followHostedAutoDrive(ended, agent({ logs: ANSWERED }), transcript, HOST, 10 * 60_000);
		expect(autoDriveFinishedTurn).not.toHaveBeenCalled();
	});

	it.each([
		['the link is down or an Auto Run drives the agent', { ...HOST, ended: false }, {}],
		['the turn was stopped here', { ...HOST, endedHere: new Set(['t1']) }, {}],
		['the host answers on its own', { ...HOST, hostAnswers: true }, {}],
		['the agent has no Auto Drive', HOST, { autoDrive: undefined }],
		['it is switched off', HOST, { autoDrive: { enabled: false, instructions: 'Say yes' } }],
	])('leaves the turn alone when %s', (_name, host, session) => {
		followHostedAutoDrive(busy, agent({ logs: ANSWERED }, session), transcript, host);
		expect(autoDriveFinishedTurn).not.toHaveBeenCalled();
	});
});
