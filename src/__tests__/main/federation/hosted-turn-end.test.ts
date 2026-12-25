/**
 * @file hosted-turn-end.test.ts
 * @description A hosted agent's finished chat turn fires Cue `agent.completed` and records one
 * query, on the one computer that sent it, once.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createHostedTurnEndFeed, lastSenderIn } from '../../../main/federation/hosted-turn-end';
import type { MirrorPush } from '../../../shared/maestro-lib/client/peer-mirror';
import type { TurnEvent } from '../../../shared/maestro-lib/client/types';
import { agentModeFields } from '../../helpers/mockSession';

const HERE = 'my-mac';
const TAB = 'tab-1';
const record = {
	id: 'row-1',
	toolType: 'claude-code',
	projectRoot: '/repo',
	...agentModeFields('hosted'),
};

const notify = vi.fn();
const recordQuery = vi.fn();
const readLastSender = vi.fn<() => Promise<string | undefined>>();

function feed(cueOn = true) {
	const made = createHostedTurnEndFeed({
		thisComputer: HERE,
		readAgents: () => [record],
		readLastSender,
		cue: () =>
			cueOn
				? { hasCompletionSubscribers: (id) => id === 'row-1', notifyAgentCompleted: notify }
				: null,
		recordQuery,
	});
	return async (...events: TurnEvent[]) => {
		for (const event of events) {
			const push: MirrorPush = {
				peerId: 'box',
				event: { type: 'turn', agentId: 'h1', tabId: TAB, event },
			};
			await made.take(push);
		}
	};
}

const user = (sentFrom?: string): TurnEvent => ({
	kind: 'user',
	at: 1,
	entry: { id: 'u1', timestamp: 1, source: 'user', text: 'go', ...(sentFrom ? { sentFrom } : {}) },
});
const started: TurnEvent = { kind: 'started', at: 1000 };
const text: TurnEvent = { kind: 'text', at: 1500, text: 'done' };
const ended = (over: Partial<Extract<TurnEvent, { kind: 'outcome' }>> = {}): TurnEvent => ({
	kind: 'outcome',
	at: 4000,
	outcome: 'completed',
	exitCode: 0,
	...over,
});

beforeEach(() => {
	vi.clearAllMocks();
	readLastSender.mockResolvedValue(undefined);
});

describe('createHostedTurnEndFeed', () => {
	it('settles a turn sent from here under the local agent, with its tab and usage', async () => {
		const take = feed();
		const usage = {
			inputTokens: 10,
			outputTokens: 5,
			cacheReadInputTokens: 0,
			cacheCreationInputTokens: 0,
			totalCostUsd: 0.01,
			contextWindow: 0,
		};
		await take(user(HERE), started, { kind: 'usage', at: 2, usage }, text);
		await take({ kind: 'usage', at: 3, usage }, ended());

		expect(notify).toHaveBeenCalledExactlyOnceWith('row-1', {
			sourceProcessId: 'row-1-ai-tab-1',
			sourceTabId: TAB,
			status: 'completed',
			exitCode: 0,
		});
		expect(recordQuery).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				sessionId: 'row-1',
				agentType: 'claude-code',
				source: 'user',
				startTime: 1000,
				duration: 3000,
				projectPath: '/repo',
				tabId: TAB,
				isRemote: true,
				inputTokens: 20,
				outputTokens: 10,
			})
		);
	});

	it('counts a turn once when its outcome repeats, and never one whose start was not seen', async () => {
		const take = feed();
		await take(ended());
		await take(user(HERE), started, text, ended(), ended());
		expect(notify).toHaveBeenCalledTimes(1);
		expect(recordQuery).toHaveBeenCalledTimes(1);
	});

	it("leaves another computer's turn to that computer, also when this one steers it", async () => {
		const take = feed();
		await take(user('other-mac'), started, user(HERE), text, ended());
		expect(notify).not.toHaveBeenCalled();
		expect(recordQuery).not.toHaveBeenCalled();
		expect(readLastSender).not.toHaveBeenCalled();
	});

	it('takes the sender from a message echoed after its own send opened the turn', async () => {
		const take = feed();
		await take(user('other-mac'), started, ended());
		await take(started, user(HERE), text, ended());
		expect(notify).toHaveBeenCalledTimes(1);
	});

	it('gives a retry the host starts itself to the sender of the message', async () => {
		const take = feed();
		await take(user(HERE), started, ended({ outcome: 'crashed', exitCode: 1 }));
		await take(started, text, ended());
		expect(notify.mock.calls.map(([, data]) => data.status)).toEqual(['failed', 'completed']);
	});

	it('does not carry lastSender onto a new turn whose user message has no sentFrom', async () => {
		const take = feed();
		await take(user(HERE), started, text, ended());
		expect(recordQuery).toHaveBeenCalledTimes(1);

		await take(user(undefined), started, text, ended());
		expect(readLastSender).not.toHaveBeenCalled();
		// An unnamed user message keeps the older-host Cue fallback, but never credits a query here.
		expect(notify).toHaveBeenCalledTimes(2);
		expect(recordQuery).toHaveBeenCalledTimes(1);
	});

	it('asks the transcript who sent a turn that was already running when the link came up', async () => {
		readLastSender.mockResolvedValue('other-mac');
		await feed()(started, ended());
		expect(notify).not.toHaveBeenCalled();

		// The host cannot say: Cue fires here, and no query is credited to this computer.
		readLastSender.mockRejectedValue(new Error('not connected'));
		await feed()(started, ended());
		expect(notify).toHaveBeenCalledTimes(1);
		expect(recordQuery).not.toHaveBeenCalled();
	});

	it('drops a turn whose events were lost', async () => {
		await feed()(user(HERE), started, { kind: 'gap', at: 2 }, ended());
		expect(notify).not.toHaveBeenCalled();
	});

	it('does not chain off a bad exit with no answer, and records the query with Cue off', async () => {
		await feed()(user(HERE), started, ended({ exitCode: 1 }));
		expect(notify.mock.calls[0][1].status).toBe('failed');
		await feed(false)(user(HERE), started, text, ended());
		expect(notify).toHaveBeenCalledTimes(1);
		expect(recordQuery).toHaveBeenCalledTimes(2);
	});
});

describe('lastSenderIn', () => {
	it('names the sender of the newest user message', () => {
		const entry = (source: string, sentFrom?: string) => ({
			id: `${source}-${sentFrom}`,
			timestamp: 1,
			source,
			text: '',
			sentFrom,
		});
		expect(
			lastSenderIn([entry('user', 'a'), entry('user', 'b'), entry('ai')] as Parameters<
				typeof lastSenderIn
			>[0])
		).toBe('b');
		expect(lastSenderIn(undefined)).toBeUndefined();
	});
});
