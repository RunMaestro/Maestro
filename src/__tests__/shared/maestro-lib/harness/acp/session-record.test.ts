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

		expect(record.takeCommands()).toEqual([{ name: '/review', description: 'Review' }]);
		expect(record.takeCommands()).toBeUndefined();
		expect(record.takeUsage()).toEqual({ contextUsed: 10, contextWindow: 100, costUsd: 0.1 });
		expect(record.takeUsage()).toBeUndefined();
	});

	it("keeps the agent's description of a command to one short line", () => {
		const record = new AcpSessionRecord();
		observe(record, {
			sessionUpdate: 'available_commands_update',
			availableCommands: [
				{ name: 'plan', description: ' Plan\n  the work ' },
				{ name: 'long', description: 'word '.repeat(100) },
				{ name: 'bare', description: ' ' },
			],
		});

		const [plan, long, bare] = record.takeCommands() ?? [];
		expect(plan).toEqual({ name: '/plan', description: 'Plan the work' });
		expect((long as { description: string }).description.length).toBeLessThanOrEqual(200);
		expect(bare).toBe('/bare');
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

	it('reads the modes of an agent that has them only as a config option', () => {
		const mode = (currentValue: string) => ({
			id: 'agent',
			name: 'Agent',
			category: 'mode',
			type: 'select',
			currentValue,
			options: [
				{ value: 'build', name: 'Build' },
				{ value: 'plan', name: 'Plan' },
			],
		});
		const record = new AcpSessionRecord();
		const reported: string[] = [];
		record.mode.onReport = (modeId) => reported.push(modeId);
		record.open(SESSION, { configOptions: [mode('build')] });
		expect(record.observed.modes).toEqual([
			{ id: 'build', name: 'Build' },
			{ id: 'plan', name: 'Plan' },
		]);

		// The agent sends every option again when only another one changed.
		record.hearOptions([mode('build')]);
		record.hearOptions([mode('plan')]);
		expect(reported).toEqual(['build', 'plan']);
		expect(record.mode.current).toBe('plan');
	});

	describe('a Read-Only session', () => {
		const mode = (currentValue: string) => ({
			id: 'mode',
			name: 'Mode',
			category: 'mode',
			type: 'select',
			currentValue,
			options: ['auto', 'read-only'].map((value) => ({ value, name: value })),
		});
		const modes = {
			currentModeId: 'read-only',
			availableModes: [{ id: 'auto' }, { id: 'read-only' }],
		};
		const forever = () => new Promise<never>(() => {});

		it.each([
			['the option moves beside a mode list', { modes }, [mode('auto')]],
			['the option moves', {}, [mode('auto')]],
			['the option is gone', {}, []],
		])('ends its turn when %s', async (_name, fields, update) => {
			const record = new AcpSessionRecord();
			record.open(SESSION, { ...fields, configOptions: [mode('read-only')] });
			const turn = record.mode.during('read-only', forever);
			record.hearOptions(update);
			await expect(turn).rejects.toMatchObject({ problem: 'read-only-left' });
		});

		it('ignores an option that a mode list left behind', () => {
			const record = new AcpSessionRecord();
			record.open(SESSION, { modes, configOptions: [mode('auto')] });
			record.hearOptions([mode('auto')]);
			expect(record.mode.current).toBe('read-only');
		});

		it.each([
			['an answer moves the mode after an update repeated it', {}, 'auto', true],
			['the option moves to a mode that the list does not have', { modes }, 'other', false],
		])('does not start its prompt when %s', async (_name, fields, next, update) => {
			const record = new AcpSessionRecord();
			record.open(SESSION, { ...fields, configOptions: [mode('read-only')] });
			await record.mode.enterReadOnly('read-only', async () => ({
				configOptions: [mode('read-only')],
			}));
			// A change of the model, whose answer holds the mode too.
			await record.changeOption(async () => {
				if (update) record.hearOptions([mode('read-only')]);
				return { configOptions: [mode(next)] };
			});
			await expect(record.mode.during('read-only', forever)).rejects.toMatchObject({
				problem: 'read-only-left',
			});
		});

		it('is not entered when an update after the request names another mode', async () => {
			const record = new AcpSessionRecord();
			record.open(SESSION, { configOptions: [mode('auto')] });
			const entered = await record.mode.enterReadOnly('read-only', () =>
				record.changeOption(async () => {
					record.hearOptions([mode('auto')]);
					return { configOptions: [mode('read-only')] };
				})
			);
			expect(entered).toBe(false);
			expect(record.mode.current).toBe('auto');
		});
	});
});
