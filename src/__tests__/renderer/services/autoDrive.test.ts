/**
 * Tests for src/renderer/services/autoDrive.ts: which finished turns Auto Drive
 * answers, and that anything the user did meanwhile wins.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const enqueuePromptForTab = vi.hoisted(() => vi.fn());
vi.mock('../../../renderer/services/queuedPrompt', () => ({ enqueuePromptForTab }));

import { autoDriveFinishedTurn } from '../../../renderer/services/autoDrive';
import { useNotificationStore } from '../../../renderer/stores/notificationStore';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import type { AITab, LogEntry, Session } from '../../../renderer/types';
import { AUTO_DRIVE_MAX_CONSECUTIVE } from '../../../shared/autoDrive';
import { createMockSession } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';

let nextId = 0;
function entry(source: LogEntry['source'], text: string, extra: Partial<LogEntry> = {}): LogEntry {
	return { id: `log-${++nextId}`, timestamp: nextId, source, text, ...extra };
}

let agentCount = 0;
/** One agent per test: the notice about a model that is down is kept per agent. */
function seed(session: Partial<Session> = {}, tab: Partial<AITab> = {}): string {
	const id = `agent-${++agentCount}`;
	useSessionStore.setState({
		sessions: [
			createMockSession({
				id,
				autoDrive: { enabled: true, instructions: 'Say yes' },
				executionQueue: [],
				aiTabs: [
					createMockAITab({
						id: 'tab-1',
						state: 'idle',
						logs: [entry('user', 'Fix it'), entry('ai', 'Shall I proceed?')],
						...tab,
					}),
				],
				activeTabId: 'tab-1',
				...session,
			}),
		],
		activeSessionId: id,
	});
	return id;
}

const api = () => vi.mocked(window.maestro.autoDrive);
const recordAutoDrive = () => vi.mocked(window.maestro.stats.recordAutoDrive);
/** What each finished turn was counted as, in order. */
const counted = () => recordAutoDrive().mock.calls.map(([event]) => event.outcome);
const toasts = () => useNotificationStore.getState().toasts;

beforeEach(() => {
	enqueuePromptForTab.mockReset().mockReturnValue({ id: 'q1' });
	api().evaluate.mockReset().mockResolvedValue({ action: 'send', message: 'Go.', reason: '' });
	api().release.mockReset();
	recordAutoDrive().mockReset().mockResolvedValue('id');
	useNotificationStore.setState(useNotificationStore.getInitialState(), true);
});

describe('autoDriveFinishedTurn', () => {
	it('queues the answer as its own, on the turn budget and permissions it came from', async () => {
		const consultChain = { id: 'chain' };
		api().evaluate.mockResolvedValue({
			action: 'send',
			message: 'Go.',
			reason: '',
			consultChain,
		} as never);
		const id = seed(
			{},
			{ logs: [entry('user', 'Fix it', { readOnly: true }), entry('ai', 'Shall I proceed?')] }
		);
		await autoDriveFinishedTurn(id, 'tab-1');

		expect(api().evaluate).toHaveBeenCalledWith(
			expect.objectContaining({
				agentId: id,
				tabId: 'tab-1',
				settings: { enabled: true, instructions: 'Say yes' },
				turn: { request: 'Fix it', reply: 'Shall I proceed?' },
			})
		);
		expect(enqueuePromptForTab).toHaveBeenCalledWith({
			sessionId: id,
			tabId: 'tab-1',
			text: 'Go.',
			consultChain,
			readOnlyMode: true,
			planMentions: false,
			autoDrive: true,
		});
		expect(api().release).not.toHaveBeenCalled();
	});

	it.each<[string, Partial<Session>, Partial<AITab>]>([
		['the agent has no Auto Drive', { autoDrive: undefined }, {}],
		['the tab is working again', {}, { state: 'busy' }],
		[
			'a message is queued for the tab',
			{
				executionQueue: [{ id: 'q', timestamp: 1, tabId: 'tab-1', type: 'message', text: 'Next' }],
			},
			{},
		],
		['the turn said nothing', {}, { logs: [entry('user', 'Fix it')] }],
		[
			'the agent held its question for the user',
			{},
			{
				logs: [
					entry('user', 'Fix it'),
					// Far outside the part of a long reply the model is shown.
					entry(
						'ai',
						`${'a'.repeat(5000)}\n<!-- MAESTRO:HITL reason="Watch the clip" -->\n${'b'.repeat(20000)}`
					),
					entry('ai', 'Shall I merge it?'),
				],
			},
		],
	])('does not ask the model when %s', async (_name, session, tab) => {
		await autoDriveFinishedTurn(seed(session, tab), 'tab-1');
		expect(api().evaluate).not.toHaveBeenCalled();
	});

	it('drops the answer when the user sent a message meanwhile', async () => {
		const id = seed();
		api().evaluate.mockImplementation(async () => {
			useSessionStore.setState((state) => ({
				sessions: state.sessions.map((session) => ({
					...session,
					aiTabs: session.aiTabs.map((tab) => ({
						...tab,
						logs: [...tab.logs, entry('user', 'Wait'), entry('ai', 'Waiting.')],
					})),
				})),
			}));
			return { action: 'send', message: 'Go.', reason: '' };
		});
		await autoDriveFinishedTurn(id, 'tab-1');
		expect(enqueuePromptForTab).not.toHaveBeenCalled();
		// A dispatch callback held for the answer is let go.
		expect(api().release).toHaveBeenCalledWith(id, 'tab-1');
		expect(counted()).toEqual(['superseded']);
	});

	it('stops after its limit in a row and says so', async () => {
		const logs = Array.from({ length: AUTO_DRIVE_MAX_CONSECUTIVE }, () => [
			entry('user', 'Go.', { autoDrive: true }),
			entry('ai', 'Shall I proceed?'),
		]).flat();
		await autoDriveFinishedTurn(seed({}, { logs }), 'tab-1');
		expect(api().evaluate).not.toHaveBeenCalled();
		expect(toasts()).toHaveLength(1);
		expect(counted()).toEqual(['limit']);
	});

	it('says once that the model is down, until it answers again', async () => {
		const id = seed();
		const down = { action: 'unavailable' as const, reason: 'Not running.' };
		api().evaluate.mockResolvedValue(down);
		await autoDriveFinishedTurn(id, 'tab-1');
		await autoDriveFinishedTurn(id, 'tab-1');
		expect(toasts()).toHaveLength(1);

		api().evaluate.mockResolvedValueOnce({ action: 'stop', reason: '' });
		await autoDriveFinishedTurn(id, 'tab-1');
		await autoDriveFinishedTurn(id, 'tab-1');
		expect(toasts()).toHaveLength(2);
		expect(enqueuePromptForTab).not.toHaveBeenCalled();
		// Every turn is counted, also the ones with no notice.
		expect(counted()).toEqual(['unavailable', 'unavailable', 'left', 'unavailable']);
	});

	it('counts each turn once, by what became of it', async () => {
		await autoDriveFinishedTurn(seed(), 'tab-1');
		api().evaluate.mockResolvedValueOnce({ action: 'stop', reason: '', filtered: true });
		await autoDriveFinishedTurn(seed(), 'tab-1');
		const held = 'Watch it.\n\n<!-- MAESTRO:HITL reason="Watch the clip" -->';
		await autoDriveFinishedTurn(
			seed({}, { logs: [entry('user', 'Fix it'), entry('ai', held)] }),
			'tab-1'
		);
		expect(counted()).toEqual(['sent', 'no-question', 'held']);

		// Nothing looked at these: the model is Off, and the setting is off.
		recordAutoDrive().mockClear();
		api().evaluate.mockResolvedValueOnce({ action: 'off' });
		await autoDriveFinishedTurn(seed(), 'tab-1');
		await autoDriveFinishedTurn(seed({ autoDrive: undefined }), 'tab-1');
		expect(counted()).toEqual([]);
	});
});
