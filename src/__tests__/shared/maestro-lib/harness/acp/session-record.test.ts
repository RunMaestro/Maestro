import type { SessionUpdate } from '@agentclientprotocol/sdk';
import { describe, expect, it } from 'vitest';
import { AcpSessionRecord } from '../../../../../shared/maestro-lib/harness/acp/session-record';

const SESSION = 'acp-session';
const spent = (amount: number, currency = 'USD'): SessionUpdate => ({
	sessionUpdate: 'usage_update',
	used: 10,
	size: 100,
	cost: { amount, currency },
});

function observe(record: AcpSessionRecord, ...updates: SessionUpdate[]) {
	for (const update of updates) record.observe({ sessionId: SESSION, update });
}

describe('AcpSessionRecord', () => {
	it('tells commands and usage that arrived before the prompt, once', () => {
		const record = new AcpSessionRecord();
		observe(
			record,
			{
				sessionUpdate: 'available_commands_update',
				availableCommands: [{ name: 'review', description: 'Review' }],
			},
			spent(0.1)
		);
		record.open(SESSION, {});

		expect(record.takeCommands()).toEqual(['/review']);
		expect(record.takeCommands()).toBeUndefined();
		expect(record.takeUsage()).toEqual({ contextUsed: 10, contextWindow: 100, costUsd: 0.1 });
		expect(record.takeUsage()).toBeUndefined();
	});

	it('does not count what a reopened session spent before', () => {
		const record = new AcpSessionRecord(SESSION);
		observe(record, spent(1), spent(2));
		record.open(SESSION, {});
		expect(record.takeUsage()).toMatchObject({ contextUsed: 10, costUsd: 0 });

		observe(record, spent(2.5));
		expect(record.takeUsage()?.costUsd).toBeCloseTo(0.5);
	});

	it('takes the first total of a reopened session for its past when nothing was replayed', () => {
		const record = new AcpSessionRecord(SESSION);
		record.open(SESSION, {});
		observe(record, spent(3), spent(3.25));
		expect(record.takeUsage()?.costUsd).toBeCloseTo(0.25);
	});

	it('goes on from a total that the agent began to count again', () => {
		const record = new AcpSessionRecord();
		record.open(SESSION, {});
		observe(record, spent(2), spent(0.5), spent(0.75));
		expect(record.takeUsage()?.costUsd).toBeCloseTo(2.25);
	});

	it('does not add another currency to a sum of dollars', () => {
		const record = new AcpSessionRecord();
		record.open(SESSION, {});
		observe(record, spent(5, 'EUR'));
		expect(record.takeUsage()).toEqual({ contextUsed: 10, contextWindow: 100 });
		expect(record.observed).toEqual({ usage: true, models: [], efforts: [] });
	});

	it('ignores the updates of another session', () => {
		const record = new AcpSessionRecord();
		record.open(SESSION, {});
		record.observe({ sessionId: 'another', update: spent(9) });
		expect(record.takeUsage()).toBeUndefined();
	});

	it('keeps the title until the agent changes or removes it', () => {
		const record = new AcpSessionRecord();
		observe(record, { sessionUpdate: 'session_info_update', title: 'Fix it' });
		observe(record, { sessionUpdate: 'session_info_update', updatedAt: '2026-01-01T00:00:00Z' });
		expect(record.title).toBe('Fix it');
		observe(record, { sessionUpdate: 'session_info_update', title: null });
		expect(record.title).toBeUndefined();
	});

	it('collects the capabilities that only a session shows', () => {
		const record = new AcpSessionRecord();
		record.open(SESSION, {
			modes: { currentModeId: 'ask', availableModes: [{ id: 'ask' }, { id: 'plan' }, {}] },
			configOptions: [
				{
					id: 'llm',
					name: 'Model',
					category: 'model',
					type: 'select',
					currentValue: 'fast',
					options: [
						{ value: 'fast', name: 'Fast' },
						{ value: 'smart', name: 'Smart' },
					],
				},
			],
		});
		const opened = record.observed;
		expect(opened).toEqual({
			modes: [
				{ id: 'ask', name: 'ask' },
				{ id: 'plan', name: 'plan' },
			],
			models: ['fast', 'smart'],
			efforts: [],
		});

		observe(record, spent(1));
		expect(record.observed).toEqual({ ...opened, usage: true, cost: true });
		const seen = record.observed;
		observe(record, spent(2));
		expect(record.observed).toBe(seen);
	});
});
