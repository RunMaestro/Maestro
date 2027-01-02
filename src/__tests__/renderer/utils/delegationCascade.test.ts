/**
 * Tests for src/renderer/utils/delegationCascade.ts: where a cascade starts and
 * ends, and which report belongs to which hand-off.
 */

import { describe, expect, it } from 'vitest';
import { collectDelegationCascade } from '../../../renderer/utils/delegationCascade';
import { callbackEntry, handoffEntry, logEntry } from '../../helpers/delegationLogs';

const summaryCard = () =>
	logEntry('system', 'Delegation summary', { delegationSummary: { agents: [], durationMs: 1 } });

describe('collectDelegationCascade', () => {
	it('matches each report to its hand-off and groups them by agent', () => {
		const first = handoffEntry('back');
		const logs = [
			logEntry('user', 'Fix both'),
			first,
			handoffEntry('docs'),
			logEntry('ai', 'Handed over.'),
			callbackEntry('docs', '1', 'failed'),
			logEntry('ai', 'Docs failed.'),
			callbackEntry('back'),
			handoffEntry('back', '2'),
			logEntry('ai', 'One more step.'),
			callbackEntry('back', '2'),
			logEntry('ai', 'All done.'),
		];
		const cascade = collectDelegationCascade(logs);
		expect(cascade).toMatchObject({
			lastEntryId: logs[logs.length - 1].id,
			startedAt: first.timestamp,
			agents: [
				{ sessionId: 'back', name: 'BACK', tabId: 'back-2', handoffs: 2, status: 'completed' },
				{ sessionId: 'docs', name: 'DOCS', tabId: 'docs-1', handoffs: 1, status: 'failed' },
			],
			input: { requests: ['Fix both'], reply: 'All done.' },
		});
		expect(cascade?.input.agents[0].handoffs).toEqual([
			{ task: 'full task for back', status: 'completed', report: 'report from back-1' },
			{ task: 'full task for back', status: 'completed', report: 'report from back-2' },
		]);
	});

	it('leaves a single hand-off to the reply that follows it', () => {
		const once = (agent: string) => [
			logEntry('user', `Ask ${agent}`),
			handoffEntry(agent),
			callbackEntry(agent),
			logEntry('ai', 'Done.'),
		];
		expect(collectDelegationCascade(once('back'))).toBeNull();
		// Two requests with one hand-off each are not one cascade.
		expect(collectDelegationCascade([...once('back'), ...once('docs')])).toBeNull();
	});

	it('does not count work that never reports back', () => {
		expect(
			collectDelegationCascade([
				logEntry('user', 'Tell them'),
				handoffEntry('back', '1', { reportsBack: undefined }),
				handoffEntry('docs', '1', { reportsBack: undefined }),
				logEntry('ai', 'Told them.'),
			])
		).toBeNull();
	});

	it('takes in a message the user sent while results were still out', () => {
		const cascade = collectDelegationCascade([
			logEntry('user', 'Unrelated'),
			logEntry('ai', 'Sure.'),
			logEntry('user', 'Fix it'),
			handoffEntry('back'),
			logEntry('user', 'And the blog?'),
			handoffEntry('site'),
			callbackEntry('site'),
			callbackEntry('back'),
			logEntry('ai', 'Both done.'),
		]);
		expect(cascade?.input.requests).toEqual(['Fix it', 'And the blog?']);
		expect(cascade?.agents.map((agent) => agent.sessionId)).toEqual(['back', 'site']);
	});

	it('starts after the last summary', () => {
		const finished = [
			logEntry('user', 'Fix both'),
			handoffEntry('back'),
			handoffEntry('docs'),
			callbackEntry('back'),
			callbackEntry('docs'),
			logEntry('ai', 'Done.'),
		];
		expect(collectDelegationCascade(finished)).not.toBeNull();
		expect(
			collectDelegationCascade([
				...finished,
				summaryCard(),
				logEntry('user', 'Thanks'),
				logEntry('ai', 'Any time.'),
			])
		).toBeNull();
	});

	it('keeps a finished cascade no summary closed, such as one whose last turn failed', () => {
		const cascade = collectDelegationCascade([
			logEntry('user', 'Fix both'),
			handoffEntry('back'),
			handoffEntry('docs'),
			callbackEntry('back'),
			callbackEntry('docs'),
			logEntry('user', 'Continue'),
			logEntry('ai', 'Done.'),
		]);
		expect(cascade?.input.requests).toEqual(['Fix both', 'Continue']);
	});

	it('does not take Auto Drive or a steer for a new request', () => {
		const cascade = collectDelegationCascade([
			logEntry('user', 'Fix both'),
			handoffEntry('back'),
			callbackEntry('back'),
			logEntry('ai', 'Shall I go on?'),
			logEntry('user', 'Yes', { autoDrive: true }),
			logEntry('user', 'Quickly', { steered: true }),
			handoffEntry('docs'),
			callbackEntry('docs'),
			logEntry('ai', 'Done.'),
		]);
		expect(cascade?.input.requests).toEqual(['Fix both']);
		expect(cascade?.agents).toHaveLength(2);
	});
});
