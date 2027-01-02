/**
 * Tests for src/renderer/services/delegationSummary.ts: when the card is
 * written, where it lands, and that work that went on is never cut in two.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { summarizeFinishedDelegations } from '../../../renderer/services/delegationSummary';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import type { AITab, LogEntry, Session } from '../../../renderer/types';
import { callbackEntry, handoffEntry, logEntry } from '../../helpers/delegationLogs';
import { createMockSession } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';

const cascade = (): LogEntry[] => [
	logEntry('user', 'Fix both'),
	handoffEntry('back'),
	handoffEntry('docs'),
	callbackEntry('back'),
	callbackEntry('docs'),
	logEntry('ai', 'Done.'),
];

function seed(session: Partial<Session> = {}, tab: Partial<AITab> = {}): void {
	useSessionStore.setState({
		sessions: [
			createMockSession({
				id: 'agent-1',
				executionQueue: [],
				aiTabs: [createMockAITab({ id: 'tab-1', state: 'idle', logs: cascade(), ...tab })],
				activeTabId: 'tab-1',
				...session,
			}),
		],
		activeSessionId: 'agent-1',
	});
}

const write = () => vi.mocked(window.maestro.delegationSummary.write);
const logs = () => useSessionStore.getState().sessions[0].aiTabs[0].logs;
const run = () => summarizeFinishedDelegations('agent-1', 'tab-1');

/** Add to the transcript while the model is writing. */
function duringWrite(...entries: LogEntry[]): void {
	write().mockImplementationOnce(async () => {
		const [session] = useSessionStore.getState().sessions;
		const [tab] = session.aiTabs;
		useSessionStore.setState({
			sessions: [{ ...session, aiTabs: [{ ...tab, logs: [...tab.logs, ...entries] }] }],
		});
		return { status: 'ok', summary: 'Both fixed.', outcomes: ['Fixed.', 'Wrote it.'], open: [] };
	});
}

beforeEach(() => {
	write()
		.mockReset()
		.mockResolvedValue({
			status: 'ok',
			summary: 'Both fixed.',
			outcomes: ['Fixed.', undefined],
			open: ['Approve it.'],
		});
});

describe('summarizeFinishedDelegations', () => {
	it('closes the cascade with one card, once', async () => {
		seed();
		await run();
		await run();

		expect(write()).toHaveBeenCalledTimes(1);
		const card = logs()[logs().length - 1];
		expect(card.source).toBe('system');
		expect(card.text).toContain('Both fixed.');
		expect(card.delegationSummary).toMatchObject({
			summary: 'Both fixed.',
			open: ['Approve it.'],
			agents: [
				{ sessionId: 'back', status: 'completed', outcome: 'Fixed.' },
				{ sessionId: 'docs', status: 'completed' },
			],
		});
		expect(logs().filter((entry) => entry.delegationSummary)).toHaveLength(1);
	});

	it('still shows the facts, with the reason, when no model can write', async () => {
		write().mockResolvedValue({ status: 'unavailable', reason: 'Not installed.' });
		seed();
		await run();
		expect(logs()[logs().length - 1].delegationSummary).toMatchObject({
			problem: 'Not installed.',
			agents: [{ sessionId: 'back' }, { sessionId: 'docs' }],
		});
	});

	it.each(['waiting', 'off'] as const)('writes nothing when main answers %s', async (status) => {
		write().mockResolvedValue({ status });
		seed();
		await run();
		expect(logs().some((entry) => entry.delegationSummary)).toBe(false);
	});

	it.each<[string, Partial<Session>, Partial<AITab>]>([
		['the tab is working again', {}, { state: 'busy' }],
		[
			'a message is queued for the tab',
			{
				executionQueue: [{ id: 'q', timestamp: 1, tabId: 'tab-1', type: 'message', text: 'Next' }],
			},
			{},
		],
		['nothing was delegated', {}, { logs: [logEntry('user', 'Hi'), logEntry('ai', 'Hello')] }],
	])('does not ask the model when %s', async (_name, session, tab) => {
		seed(session, tab);
		await run();
		expect(write()).not.toHaveBeenCalled();
	});

	it('stays above a message the user sent meanwhile', async () => {
		seed();
		const next = logEntry('user', 'Thanks');
		duringWrite(next);
		await run();
		const [card, last] = logs().slice(-2);
		expect(card.delegationSummary).toBeDefined();
		expect(last.id).toBe(next.id);
	});

	it('leaves the summary to the end of work that went on meanwhile', async () => {
		seed();
		duringWrite(callbackEntry('late'));
		await run();
		expect(logs().some((entry) => entry.delegationSummary)).toBe(false);
	});
});
