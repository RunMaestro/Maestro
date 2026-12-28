/**
 * The tree behind the Right Bar tab, the badges and `maestro-cli subagents`. The rows
 * and records below have the shapes captured from claude 2.1.358.
 */

import { describe, expect, it } from 'vitest';
import {
	buildSubagentTree,
	hasOpenBackgroundSubagent,
	readCoversTab,
	subagentContent,
	type SubagentLogRow,
} from '../../../shared/subagents/subagentTree';
import { markTurnEnded } from '../../../shared/maestro-lib/agents/rules';
import type { SubagentDetail, SubagentRecord } from '../../../shared/subagents/types';

type ToolState = NonNullable<NonNullable<SubagentLogRow['metadata']>['toolState']>;

const tool = (
	id: string,
	text: string,
	toolState: ToolState,
	parentToolUseId?: string
): SubagentLogRow => ({
	id: `tool-${id}`,
	source: 'tool',
	text,
	timestamp: 1_000,
	metadata: { toolState, parentToolUseId },
});
const spawn = (id: string, toolState: ToolState = { status: 'running' }, parent?: string) =>
	tool(
		id,
		'Agent',
		{
			input: { description: `job ${id}`, prompt: `do ${id}`, subagent_type: 'Explore' },
			...toolState,
		},
		parent
	);
const said = (over: Partial<SubagentLogRow> = {}): SubagentLogRow => ({
	id: 'row',
	source: 'stdout',
	text: 'hello',
	timestamp: 2_000,
	...over,
});
const record = (toolCallId: string, over: Partial<SubagentRecord> = {}): SubagentRecord => ({
	toolCallId,
	agentId: `agent-of-${toolCallId}`,
	background: false,
	ended: null,
	startedAt: 1_100,
	lastActivityAt: 5_000,
	...over,
});
const RECEIPT = 'Async agent launched successfully.\nagentId: agent-of-bg (internal)';
const background = (status = 'completed') =>
	spawn('bg', {
		status,
		output: RECEIPT,
		input: { description: 'bg job', run_in_background: true },
	});
const statusOf = (
	rows: SubagentLogRow[],
	options: Parameters<typeof buildSubagentTree>[1] = { turnActive: true }
) => buildSubagentTree(rows, options).nodes.map((node) => node.status);

describe('buildSubagentTree', () => {
	it('lists nothing for a conversation with no subagents', () => {
		const rows = [said(), tool('t1', 'Read', { status: 'completed' })];
		expect(buildSubagentTree(rows, { turnActive: true }).nodes).toEqual([]);
	});

	it('gathers a subagent with its own calls, and counts the ones that run', () => {
		const tree = buildSubagentTree(
			[
				spawn('a'),
				tool(
					'r1',
					'Read',
					{ status: 'completed', input: { file_path: 'a.txt' }, output: 'x' },
					'a'
				),
				tool('r2', 'Bash', { status: 'running' }, 'a'),
				spawn('b', { status: 'completed', output: 'found it' }),
			],
			{ turnActive: true }
		);
		expect(tree.runningCount).toBe(1);
		expect(tree.nodes.map((node) => [node.id, node.name, node.agentType, node.status])).toEqual([
			['a', 'job a', 'Explore', 'running'],
			['b', 'job b', 'Explore', 'completed'],
		]);
		expect(tree.nodes[0].steps).toMatchObject([
			{ id: 'r1', name: 'Read', status: 'completed' },
			{ id: 'r2', name: 'Bash', status: 'running' },
		]);
		expect(tree.nodes[1]).toMatchObject({ prompt: 'do b', answer: 'found it' });
	});

	it('takes any call that owns other calls as a subagent, whatever the provider named it', () => {
		const rows = [
			tool('p', 'spawn_helper', { status: 'running' }),
			tool('c', 'read', { status: 'completed' }, 'p'),
		];
		expect(buildSubagentTree(rows, { turnActive: true }).nodes).toMatchObject([
			{ id: 'p', name: 'spawn_helper' },
		]);
	});

	it('nests by log lineage and by what only the disk knows, parents first', () => {
		const tree = buildSubagentTree(
			[spawn('a'), spawn('b', { status: 'running' }, 'a'), spawn('z', { status: 'completed' })],
			{
				turnActive: true,
				records: [
					record('a'),
					record('b'),
					record('deep', { parentAgentId: 'agent-of-b', description: 'disk only' }),
				],
			}
		);
		expect(tree.nodes.map((node) => [node.id, node.depth, node.name])).toEqual([
			['a', 0, 'job a'],
			['b', 1, 'job b'],
			['deep', 2, 'disk only'],
			['z', 0, 'job z'],
		]);
		expect(tree.roots.map((node) => node.id)).toEqual(['a', 'z']);
	});

	it('drops the subagents of a provider session that was lost', () => {
		const rows = [
			spawn('old', { status: 'completed' }),
			said({ recoveryAction: {} }),
			spawn('new'),
		];
		expect(buildSubagentTree(rows, { turnActive: true }).nodes.map((node) => node.id)).toEqual([
			'new',
		]);
	});

	it('keeps the subagents before a limit, which goes on in the same provider session', () => {
		const pauses: Partial<SubagentLogRow>[] = [
			{ recoveryAction: {}, agentError: { type: 'rate_limited' } },
			{ recoveryAction: {}, retryOutageId: 'outage-1' },
		];
		for (const pause of pauses) {
			const rows = [spawn('old', { status: 'completed' }), said(pause), spawn('new')];
			expect(buildSubagentTree(rows, { turnActive: true }).nodes.map((node) => node.id)).toEqual([
				'old',
				'new',
			]);
		}
		// A headless host keeps the error on the row of a lost session.
		const lost = said({ recoveryAction: {}, agentError: { type: 'session_not_found' } });
		expect(statusOf([spawn('old', { status: 'completed' }), lost])).toEqual([]);
	});

	describe('status', () => {
		it('says an unfinished subagent stopped once its turn is over', () => {
			expect(statusOf([spawn('a')])).toEqual(['running']);
			expect(statusOf([spawn('a')], { turnActive: false })).toEqual(['stopped']);
			// A later turn runs, but the process that ran this one is gone.
			expect(statusOf([spawn('a'), said({ turnEnded: true })])).toEqual(['stopped']);
			expect(statusOf([spawn('a', { status: 'running', interrupted: true })])).toEqual(['stopped']);
		});

		it('reports failure and the outcomes Grok names', () => {
			expect(statusOf([spawn('a', { status: 'error' })])).toEqual(['failed']);
			expect(statusOf([spawn('a', { status: 'completed', outcome: 'cancelled' })])).toEqual([
				'stopped',
			]);
			expect(statusOf([spawn('a', { status: 'completed', outcome: 'unknown' })])).toEqual([
				'unknown',
			]);
		});

		it('never takes the launch receipt of a background subagent for its end or its answer', () => {
			const tree = buildSubagentTree([background()], { turnActive: true });
			expect(tree.nodes[0]).toMatchObject({ status: 'running', background: true });
			expect(tree.nodes[0].answer).toBeUndefined();
			expect(hasOpenBackgroundSubagent(tree)).toBe(true);
		});

		it('settles a background subagent from the disk, also after its turn ended', () => {
			const ended = record('bg', { background: true, ended: 'completed' });
			for (const turnActive of [true, false]) {
				const tree = buildSubagentTree([background(), said({ turnEnded: true })], {
					turnActive,
					records: [ended],
				});
				expect(tree.nodes[0]).toMatchObject({ status: 'completed', endedAt: 5_000 });
				expect(hasOpenBackgroundSubagent(tree)).toBe(false);
			}
		});

		it('does not guess how a background subagent ended when nothing says so', () => {
			expect(statusOf([background()], { turnActive: false })).toEqual(['unknown']);
			// Read while it worked: it may have finished between the read and the turn's end.
			const rows = [background(), said({ turnEnded: true, turnEndedAt: 9_000 })];
			const records = [record('bg', { background: true })];
			for (const recordsRead of [undefined, { at: 8_999, duringTurn: true }]) {
				expect(statusOf(rows, { turnActive: false, records, recordsRead })).toEqual(['unknown']);
			}
		});

		it('says a background subagent stopped when its files, read after its turn, show no end', () => {
			const rows = [background(), said({ turnEnded: true, turnEndedAt: 9_000 })];
			const records = [record('bg', { background: true })];
			for (const turnActive of [true, false]) {
				const recordsRead = { at: 9_000, duringTurn: turnActive };
				expect(statusOf(rows, { turnActive, records, recordsRead })).toEqual(['stopped']);
			}
			// The app quit in the turn, so no row marks its end.
			expect(
				statusOf([background()], {
					turnActive: false,
					records,
					recordsRead: { at: 9_000, duringTurn: false },
				})
			).toEqual(['stopped']);
		});

		it('says a background launch that failed has failed', () => {
			for (const turnActive of [true, false]) {
				const tree = buildSubagentTree([background('failed')], { turnActive });
				expect(tree.nodes[0]).toMatchObject({ status: 'failed', background: true });
				expect(hasOpenBackgroundSubagent(tree)).toBe(false);
			}
		});

		it('does not bring an interrupted nested subagent back to life in a later turn', () => {
			const rows = [
				spawn('a', { status: 'running', interrupted: true }),
				said({ turnEnded: true, turnEndedAt: 6_000 }),
				said({ id: 'next', source: 'user', timestamp: 7_000 }),
			];
			const records = [
				record('a'),
				record('deep', { parentAgentId: 'agent-of-a' }),
				record('deeper', { parentAgentId: 'agent-of-deep', background: true }),
			];
			const recordsRead = { at: 8_000, duringTurn: true };
			expect(statusOf(rows, { turnActive: true, records, recordsRead })).toEqual([
				'stopped',
				'stopped',
				'stopped',
			]);
		});

		it('dates a subagent only the files know by the turn it started in', () => {
			// A tab that hides tool calls drops their rows when the turn ends.
			const next = said({ id: 'next', source: 'user', timestamp: 7_000 });
			const records = [record('old', { startedAt: 3_000 }), record('new', { startedAt: 7_500 })];
			const options = { turnActive: true, records, recordsRead: { at: 8_000, duringTurn: true } };
			expect(statusOf([said({ turnEnded: true, turnEndedAt: 6_000 }), next], options)).toEqual([
				'stopped',
				'running',
			]);
			// A conversation opened again has no marked ends.
			expect(statusOf([said(), next], options)).toEqual(['stopped', 'running']);
		});

		it('runs only what surely started in this turn, by a time that may be off', () => {
			const rows = [
				said({ turnEnded: true, turnEndedAt: 10_000 }),
				said({ id: 'next', source: 'user', timestamp: 11_000 }),
			];
			const recordsRead = { at: 15_000, duringTurn: true };
			for (const [startedAt, status] of [
				[9_000, 'stopped'],
				[9_500, 'stopped'],
				[10_500, 'unknown'],
				[11_500, 'unknown'],
				[11_700, 'running'],
				[undefined, 'unknown'],
			] as const) {
				const records = [record('deep', { startedAt, timeErrorMs: 700 })];
				const tree = buildSubagentTree(rows, { turnActive: true, records, recordsRead });
				expect(tree.nodes[0].status, String(startedAt)).toBe(status);
				expect(tree.runningCount).toBe(status === 'running' ? 1 : 0);
			}
		});

		it('takes the end of a retry from its message, above the attempt it came after', () => {
			// The retry started a subagent and left no text, so its end is stamped on the message.
			const logs = markTurnEnded(
				[
					said({ id: 'ask', source: 'user', timestamp: 1_000 }),
					{ ...background(), id: 'tool-first', timestamp: 1_200 },
					said({ source: 'error', timestamp: 1_500, turnEnded: true, turnEndedAt: 1_600 }),
					{ ...background(), id: 'tool-retried', timestamp: 1_800 },
				],
				0,
				2_000
			);
			expect(logs.map((row) => row.turnEndedAt)).toEqual([2_000, undefined, 1_600, undefined]);
			expect(readCoversTab({ at: 1_700, duringTurn: false }, logs)).toBe(false);
			expect(readCoversTab({ at: 2_000, duringTurn: false }, logs)).toBe(true);

			// The same two subagents from their rows, and from the files alone.
			const next = said({ id: 'next', source: 'user', timestamp: 3_000 });
			const records = [
				record('first', { background: true, startedAt: 1_200 }),
				record('retried', { background: true, startedAt: 1_800 }),
			];
			const recordsRead = { at: 1_700, duringTurn: true };
			for (const rows of [logs, logs.filter((row) => row.source !== 'tool')]) {
				expect(statusOf([...rows, next], { turnActive: true, records, recordsRead })).toEqual([
					'stopped',
					'unknown',
				]);
			}
		});

		it('runs a nested subagent only while the one that waits for it runs', () => {
			const records = [
				record('a', { ended: 'completed' }),
				record('waits', { parentAgentId: 'agent-of-a' }),
				record('alone', { parentAgentId: 'agent-of-a', background: true }),
			];
			expect(
				statusOf([spawn('a', { status: 'completed' })], {
					turnActive: true,
					records,
					recordsRead: { at: 8_000, duringTurn: true },
				})
			).toEqual(['completed', 'stopped', 'running']);
		});

		it('says a background subagent stopped when a later call stopped its task', () => {
			const stop = tool('s', 'TaskStop', {
				status: 'completed',
				input: { task_id: 'agent-of-bg' },
			});
			expect(statusOf([background(), stop])).toEqual(['stopped']);
		});
	});
});

describe('subagentContent', () => {
	const [node] = buildSubagentTree(
		[
			spawn('a', { status: 'completed', output: 'cut answer' }),
			tool('r1', 'Read', { status: 'completed' }, 'a'),
		],
		{ turnActive: false }
	).nodes;

	it('prefers the transcript, which holds the full text', () => {
		const detail: SubagentDetail = {
			record: record('a', { ended: 'completed' }),
			prompt: 'full prompt',
			steps: [{ kind: 'text', id: 'text-0', text: 'thinking' }],
			answer: 'full answer',
		};
		expect(subagentContent(node, detail)).toEqual({
			prompt: 'full prompt',
			steps: detail.steps,
			answer: 'full answer',
		});
	});

	it('falls back to the tab for what the transcript lacks', () => {
		expect(subagentContent(node, null)).toMatchObject({
			prompt: 'do a',
			steps: [{ id: 'r1' }],
			answer: 'cut answer',
		});
	});

	it('gives no answer while the subagent runs', () => {
		expect(subagentContent({ ...node, status: 'running' }, null).answer).toBeUndefined();
	});
});
