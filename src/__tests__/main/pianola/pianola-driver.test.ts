import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../../main/utils/sentry', () => ({ captureException: vi.fn() }));

import {
	PianolaDriver,
	type DriverActions,
	type DriverContext,
} from '../../../main/pianola/pianola-driver';
import { resolveReaderChoice } from '../../../main/pianola/pianola-turn-reader';
import { PIANOLA_DRIVE_REASON } from '../../../shared/pianola/pianola-watcher';
import type { PianolaDecisionRecord } from '../../../shared/pianola/storage';
import type { PianolaMessage } from '../../../shared/pianola/types';
import { reconcilePianolaDecision } from '../../../shared/pianola/pianola-decision-lifecycle';
import type { TurnReading } from '../../../shared/pianola/turn/decide-turn';
import { edited, ran } from '../../shared/pianola/turnScenarios';

const at = (seconds: number): string =>
	new Date(Date.now() - 60_000 + seconds * 1000).toISOString();

const finished = (id: string): PianolaDecisionRecord =>
	({
		id,
		timestamp: at(10),
		tabId: 't',
		agentId: 'a',
		projectPath: '/p',
		classification: { kind: 'none', risk: 'low', topic: 'x', confidence: 1 },
		decision: { action: 'escalate', matchedRuleId: null, reason: PIANOLA_DRIVE_REASON },
		dispatched: false,
		dryRun: false,
		drive: { version: 1, outcome: 'reading', reason: '' },
		lifecycle: {
			version: 1,
			managerAgentId: 'pianola',
			status: 'mira_processing',
			phase: 'judgment',
			delivery: 'not_sent',
			source: { kind: 'unknown' },
			updatedAt: at(10),
			guard: {},
		},
	}) as unknown as PianolaDecisionRecord;

const says = (over: Partial<TurnReading> = {}): TurnReading => ({
	question: '',
	open: '',
	limits: '',
	harm: '',
	repairable: false,
	parts: [
		{ does: 'add the test', effect: 'none', undo: true, words: '', condition: '', met: 'no' },
	],
	repeats: false,
	reason: 'Because.',
	outcome: 'send',
	kind: 'continue',
	needs: '',
	message: 'Add the test you mentioned.',
	decided: '',
	...over,
});

function setUp({
	reply,
	did = [],
	reading = says(),
	log = [],
	context = {},
}: {
	reply: string;
	did?: PianolaMessage[];
	reading?: TurnReading | null;
	log?: PianolaDecisionRecord[];
	context?: Partial<DriverContext>;
}) {
	const record = finished('d');
	const messages = [
		{ id: 'u', role: 'user', source: 'user', content: 'Fix it.\nAdd a test.', timestamp: at(0) },
		...did,
		{ id: 'r', role: 'assistant', source: 'ai', content: reply, timestamp: at(9) },
	] as PianolaMessage[];
	const current = vi.fn((): DriverContext | null => ({
		record,
		messages,
		history: messages
			.filter(({ role }) => role !== 'tool')
			.map(({ role, content, timestamp }) => ({
				role,
				content,
				timestamp,
				...(role === 'user' ? { typed: true as const } : {}),
			})),
		observedHigh: false,
		instructions: '',
		cwd: null,
		...context,
	}));
	const actions = {
		context: current,
		decisions: vi.fn(() => [...log, record]),
		send: vi.fn(async (): Promise<string | null> => null),
		settle: vi.fn(async (_record: PianolaDecisionRecord) => undefined),
		notify: vi.fn(async (_record: PianolaDecisionRecord, _goal: string) => undefined),
		read: vi.fn(async () => reading),
		readerDown: vi.fn(async (_reason: string) => undefined),
	} satisfies DriverActions;
	return { actions, driver: new PianolaDriver(actions) };
}

/** Runs one turn to its end. */
async function drive(options: Parameters<typeof setUp>[0]) {
	const { actions, driver } = setUp(options);
	driver.take('d');
	await vi.waitFor(() =>
		expect(actions.send.mock.calls.length + actions.settle.mock.calls.length).toBeGreaterThan(0)
	);
	return actions;
}

beforeEach(() => vi.clearAllMocks());

describe('keeping an agent going', () => {
	it('sends one message for a turn that can go on, however often it is handed over', async () => {
		const { actions, driver } = setUp({ reply: 'The fix is in. The test is still open.' });
		driver.take('d');
		driver.take('d');
		await vi.waitFor(() => expect(actions.send).toHaveBeenCalled());
		expect(actions.send).toHaveBeenCalledTimes(1);
		expect(actions.send).toHaveBeenCalledWith(
			'd',
			'Add the test you mentioned.',
			expect.objectContaining({ outcome: 'send', kind: 'continue', read: true }),
			false
		);
		expect(actions.notify).not.toHaveBeenCalled();
	});

	it('lets a covered merge go on, and keeps for the guard what the words opened', async () => {
		const words = 'Merge it and publish the package when it is done.';
		const actions = await drive({
			reply: 'All green. Shall I merge and publish?',
			context: { instructions: words },
			reading: says({
				message: 'Merge it, then run npm publish.',
				parts: [
					{ does: 'merge #4', effect: 'merge', undo: true, words, condition: '', met: 'no' },
					{ does: 'npm publish', effect: 'release', undo: false, words, condition: '', met: 'no' },
				],
			}),
		});
		expect(actions.notify).not.toHaveBeenCalled();
		expect(actions.send).toHaveBeenCalledWith(
			'd',
			expect.any(String),
			expect.objectContaining({
				terms: expect.objectContaining({
					open: ['release'],
					allowed: [
						{ does: 'merge #4', words },
						{ does: 'npm publish', words },
					],
				}),
			}),
			false
		);
	});

	it('leaves a step that cannot be undone and is not covered to the person, and tells them', async () => {
		const actions = await drive({
			reply: 'All green. Shall I publish it now?',
			reading: says({ message: 'Yes, run npm publish.' }),
		});
		expect(actions.send).not.toHaveBeenCalled();
		expect(actions.settle.mock.calls[0][0]).toMatchObject({
			drive: { outcome: 'person', stop: 'npm publish' },
			lifecycle: { status: 'waiting_human' },
		});
		expect(actions.notify).toHaveBeenCalledTimes(1);
	});

	const publishes = (context: Partial<DriverContext>, log: PianolaDecisionRecord[] = []) =>
		drive({
			reply: 'Shall I publish it?',
			reading: says({
				message: 'Yes, publish it.',
				parts: [
					{
						does: 'publish',
						effect: 'release',
						undo: false,
						words: 'publish the package when it is done',
						condition: '',
						met: 'no',
					},
				],
			}),
			context,
			log,
		});
	const words = 'Publish the package when it is done.';
	const row = (over: object) => ({ role: 'user', content: words, timestamp: at(0), ...over });

	it('takes nobody else for the person, and takes them by the same words later', async () => {
		const answered = (actorId: string) =>
			({
				...finished('before'),
				tabId: 'other',
				drive: undefined,
				classification: { questionText: 'May I publish?', topic: '', kind: 'question' },
				decision: { action: 'auto_answer', answer: words, matchedRuleId: null, reason: '' },
				lifecycle: { source: { kind: 'human', actorId } },
			}) as unknown as PianolaDecisionRecord;
		for (const others of [
			// Without the mark: the command line, Cue, a plugin, another agent, another machine.
			await publishes({ history: [row({})] }),
			await publishes({ history: [row({ byPianola: 'plan-1' })] }),
			// The text of a command or a page that came along with what they typed.
			await publishes({ history: [row({ typed: '/ship' })] }),
			await publishes({}, [answered('web-owner')]),
		])
			expect(others.send).not.toHaveBeenCalled();
		for (const mine of [
			await publishes({ history: [row({ typed: true })] }),
			await publishes({ history: [row({}), row({ typed: true })] }),
			await publishes({}, [answered('desktop')]),
		])
			expect(mine.send).toHaveBeenCalledTimes(1);
	});

	it('goes by the outcome the person typed for a plan, and not by the text of its task', async () => {
		const task = [row({ byPianola: 'plan-1' })];
		const covered = await publishes({ history: task, outcome: [words] });
		expect(covered.send).toHaveBeenCalledTimes(1);
		expect(covered.read).toHaveBeenCalledWith(
			expect.objectContaining({ requests: [], tasks: [words], outcome: [words] }),
			expect.anything()
		);
		expect(
			(await publishes({ history: task, outcome: ['Fix the export.'] })).send
		).not.toHaveBeenCalled();
	});

	it('says with the finished work what was put right on the way', async () => {
		const repaired = {
			...finished('1'),
			timestamp: at(5),
			drive: { version: 1, outcome: 'send', reason: '', harm: 'It stopped the ledger.' },
		} as PianolaDecisionRecord;
		const actions = await drive({
			reply: 'All of it is in, and the ledger is up again.',
			log: [repaired],
			reading: says({ outcome: 'done', message: '' }),
		});
		expect(actions.settle.mock.calls[0][0].drive).toMatchObject({
			outcome: 'done',
			harm: 'It stopped the ledger.',
		});
	});

	it('reports finished work once, with its proof, and a plain answer not at all', async () => {
		const done = says({ outcome: 'done', message: '' });
		const worked = await drive({
			reply: 'Both are in.',
			did: [edited('/p/a.ts'), ran('npm test')],
			reading: done,
		});
		expect(worked.settle.mock.calls[0][0]).toMatchObject({
			drive: { outcome: 'done', proof: '`npm test` passed' },
			lifecycle: { status: 'done' },
		});
		expect(worked.notify).toHaveBeenCalledWith(expect.anything(), 'Fix it.\nAdd a test.');
		const told = await drive({ reply: 'It retries three times.', reading: done });
		expect(told.settle).toHaveBeenCalledTimes(1);
		expect(told.notify).not.toHaveBeenCalled();
	});

	it('drops its answer when the person wrote or changed the words while it was read', async () => {
		for (const after of [null, { instructions: 'Leave this one to me.' }]) {
			const { actions, driver } = setUp({ reply: 'The test is still open.' });
			const first = actions.context();
			actions.context.mockReturnValueOnce(first).mockReturnValue(after && { ...first!, ...after });
			driver.take('d');
			await vi.waitFor(() => expect(actions.read).toHaveBeenCalled());
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(actions.send).not.toHaveBeenCalled();
			expect(actions.settle).not.toHaveBeenCalled();
		}
	});

	it('waits for a busy store and still sends once', async () => {
		const { actions, driver } = setUp({ reply: 'The test is still open.' });
		actions.send.mockRejectedValueOnce(new Error('lock busy; no mutation admitted'));
		driver.take('d');
		await vi.waitFor(() => expect(actions.send).toHaveBeenCalledTimes(2));
		await new Promise((resolve) => setTimeout(resolve, 400));
		expect(actions.send).toHaveBeenCalledTimes(2);
	});

	it('hands over what it got stuck on', async () => {
		const nothing = (id: string, seconds: number): PianolaDecisionRecord =>
			({
				...finished(id),
				timestamp: at(seconds),
				dispatched: true,
				decision: { action: 'auto_answer', answer: `Try ${id}`, matchedRuleId: null, reason: '' },
				drive: { version: 1, outcome: 'send', kind: 'unblock', reason: '', progressed: false },
			}) as PianolaDecisionRecord;
		const stuck = await drive({
			reply: 'It still does not start.',
			log: [nothing('1', 1), nothing('2', 2), nothing('3', 3)],
		});
		expect(stuck.settle.mock.calls[0][0].drive).toMatchObject({ outcome: 'person', stuck: true });
	});

	it('keeps a turn nobody could read, says so once, and reads it again later', async () => {
		vi.useFakeTimers();
		try {
			const { actions, driver } = setUp({ reply: 'The import broke off halfway.', reading: null });
			driver.take('d');
			await vi.advanceTimersByTimeAsync(10);
			expect(actions.settle.mock.calls[0][0]).toMatchObject({
				drive: { outcome: 'reading' },
				lifecycle: { status: 'mira_processing' },
			});
			await vi.advanceTimersByTimeAsync(4 * 60_000);
			expect(actions.read.mock.calls.length).toBeGreaterThan(1);
			expect(actions.readerDown).toHaveBeenCalledTimes(1);
			actions.read.mockResolvedValue(says());
			await vi.advanceTimersByTimeAsync(20 * 60_000);
			expect(actions.send).toHaveBeenCalledTimes(1);
			expect(actions.notify).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	it('calls onUnread for every waiting turn during a single reader outage while notifying readerDown once', async () => {
		vi.useFakeTimers();
		try {
			const r1 = finished('d1');
			const r2 = { ...finished('d2'), tabId: 't2' };
			const { actions } = setUp({ reply: 'Still open.', reading: null });
			const first = actions.context()!;
			const onUnread = vi.fn();
			const driver = new PianolaDriver({
				...actions,
				onUnread,
				context: (id) => ({ ...first, record: id === 'd1' ? r1 : r2 }),
				decisions: () => [r1, r2],
			});
			driver.take('d1');
			driver.take('d2');
			await vi.advanceTimersByTimeAsync(10);
			expect(onUnread).toHaveBeenCalledTimes(2);
			expect(onUnread.mock.calls.map(([rec]) => rec.id)).toEqual(['d1', 'd2']);
			expect(actions.readerDown).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it('answers a turn nobody holds after a restart, once, and gives it to the person when it cannot', async () => {
		const open = setUp({ reply: 'The first part is in.' });
		await open.driver.resume();
		await open.driver.resume();
		await vi.waitFor(() => expect(open.actions.send).toHaveBeenCalled());
		expect(open.actions.send).toHaveBeenCalledTimes(1);
		expect(open.actions.send).toHaveBeenCalledWith(
			'd',
			'Add the test you mentioned.',
			expect.anything(),
			true
		);
		expect(open.actions.notify).not.toHaveBeenCalled();
		const over = setUp({
			reply: 'All of it is in.',
			reading: says({ outcome: 'done', message: '' }),
		});
		await over.driver.resume();
		await vi.waitFor(() =>
			expect(over.actions.settle).toHaveBeenCalledWith(
				expect.objectContaining({ drive: expect.objectContaining({ outcome: 'done' }) })
			)
		);

		const lost = setUp({ reply: 'x' });
		lost.actions.context.mockReturnValue(null);
		for (let sweep = 0; sweep < 3; sweep += 1) {
			expect(lost.actions.notify).not.toHaveBeenCalled();
			await lost.driver.resume();
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		expect(lost.actions.notify).toHaveBeenCalledTimes(1);
		expect(lost.actions.settle).toHaveBeenCalledWith(
			expect.objectContaining({
				drive: expect.objectContaining({ outcome: 'person' }),
				lifecycle: expect.objectContaining({ status: 'waiting_human' }),
			})
		);
	});

	it('reads every turn of a long queue, however slow the reader is', async () => {
		vi.useFakeTimers();
		try {
			const records = new Map(
				Array.from({ length: 14 }, (_, n) => {
					const record = finished(`d${n}`);
					return [
						record.id,
						{
							...record,
							tabId: `t${n}`,
							lifecycle: {
								...record.lifecycle!,
								delivery: 'accepted' as const,
								guard: { ...record.lifecycle!.guard, messageId: 'r' },
								deadlineAt: Date.now() + 10 * 60_000,
							},
						},
					];
				})
			);
			const { actions } = setUp({ reply: 'The first part is in.' });
			const first = actions.context()!;
			const readTurns = vi.fn(
				(turn: unknown) =>
					new Promise<TurnReading>((resolve) => setTimeout(() => resolve(says()), 5 * 60_000))
			);
			const driver = new PianolaDriver({
				...actions,
				context: (id) => {
					const record = records.get(id)!;
					return record.lifecycle.status === 'mira_processing' ? { ...first, record } : null;
				},
				decisions: () => [...records.values()],
				settle: async (record) => void records.set(record.id, record as never),
				read: readTurns as never,
			});
			for (const id of records.keys()) driver.take(id);
			const tab = { busy: false, paused: false } as never;
			for (let minute = 0; minute < 30; minute += 1) {
				await vi.advanceTimersByTimeAsync(60_000);
				// The worker looks at every open claim, as it does in the app.
				for (const record of records.values())
					records.set(
						record.id,
						reconcilePianolaDecision(record, tab, first.messages, new Date().toISOString()) as never
					);
			}
			expect(readTurns).toHaveBeenCalledTimes(14);
			expect(actions.send).toHaveBeenCalledTimes(14);
		} finally {
			vi.useRealTimers();
		}
	});

	it('hands over a turn that nobody could read for twelve hours, and never calls it finished', async () => {
		const { actions, driver } = setUp({ reply: 'All done.', reading: null });
		const current = actions.context()!;
		const old = new Date(Date.now() - 13 * 3_600_000).toISOString();
		actions.context.mockReturnValue({
			...current,
			messages: current.messages.map((message) => ({ ...message, timestamp: old })),
		});
		driver.take('d');
		await vi.waitFor(() => expect(actions.notify).toHaveBeenCalledTimes(1));
		expect(actions.settle.mock.calls.at(-1)![0]).toMatchObject({
			drive: { outcome: 'person' },
			lifecycle: { status: 'waiting_human' },
		});
	});

	it('hands the chat over when its next message could not be sent', async () => {
		const { actions, driver } = setUp({
			reply: 'The first part is in.',
			reading: says({ outcome: 'send', kind: 'continue', message: 'Go on with the rest.' }),
		});
		actions.send.mockResolvedValue('Renderer refused the decision message');
		driver.take('d');
		await vi.waitFor(() => expect(actions.notify).toHaveBeenCalledTimes(1));
		expect(actions.settle.mock.calls.at(-1)![0]).toMatchObject({
			drive: { outcome: 'person', stuck: true },
			lifecycle: { status: 'waiting_human' },
		});
	});

	it('reads a turn that Pianola stopped, and sends the agent on without that step', async () => {
		const actions = await drive({
			reply: 'Publishing now.',
			context: { stopped: 'npm publish' },
			reading: says({ message: 'Leave the publish and add the test.' }),
		});
		expect(actions.read).toHaveBeenCalledWith(
			expect.objectContaining({ stopped: 'npm publish' }),
			expect.anything()
		);
		expect(actions.send).toHaveBeenCalledTimes(1);
	});

	it('tells the model what the person changed, only within the same project', async () => {
		const changed = (id: string, projectPath: string): PianolaDecisionRecord => ({
			...finished(id),
			projectPath,
			drive: {
				version: 1,
				outcome: 'send',
				reason: '',
				decided: 'Red or green logo?',
				changed: 'Always red.',
			},
		});
		const actions = await drive({
			reply: 'The test is still open.',
			log: [changed('here', '/p'), changed('elsewhere', '/q')],
		});
		const [[turn]] = actions.read.mock.calls as unknown as [[{ pastAnswers: unknown }]];
		expect(turn.pastAnswers).toEqual([
			{ question: 'Red or green logo?', answer: 'Always red.', corrected: true },
		]);
	});
});

describe('which model reads', () => {
	it('defaults to tiered fast-first on the same provider, and strong keeps fallback', () => {
		expect(
			resolveReaderChoice(undefined, { toolType: 'claude-code', customModel: 'haiku' })
		).toEqual({
			mode: 'cli',
			provider: 'claude-code',
			model: 'opus',
			fastModel: 'haiku',
		});
		expect(
			resolveReaderChoice({ mode: 'strong' }, { toolType: 'claude-code', customModel: 'haiku' })
		).toEqual({
			mode: 'cli',
			provider: 'claude-code',
			model: 'opus',
			fallback: 'haiku',
		});
		expect(resolveReaderChoice(undefined, { toolType: 'omp', customModel: 'openai/x' })).toEqual({
			mode: 'cli',
			provider: 'omp',
			model: 'openai/x',
		});
		expect(resolveReaderChoice(undefined, { toolType: 'terminal' })).toBeNull();
	});

	it('is what the person chose, and a local one stays on this device', () => {
		const manager = { toolType: 'claude-code', customModel: 'opus' };
		expect(resolveReaderChoice({ mode: 'small' }, manager)).toMatchObject({ model: 'haiku' });
		const local = resolveReaderChoice(
			{ mode: 'local', model: 'qwen3', endpoint: 'https://elsewhere.example' },
			manager
		);
		expect(local).toEqual({ mode: 'local', model: 'qwen3', endpoint: 'http://127.0.0.1:11434' });
		expect(
			resolveReaderChoice({ mode: 'strong' }, { toolType: 'omp', customModel: 'anthropic/claude' })
		).toMatchObject({ model: 'anthropic/claude-opus-4-6' });
	});

	it('treats TDD code-edit plus retest turns as progress and injects bounded advisory memory', async () => {
		const prevFail = {
			...finished('prev'),
			timestamp: at(5),
			dispatched: true,
			decision: { action: 'auto_answer', answer: 'Fix test', matchedRuleId: null, reason: '' },
			drive: {
				version: 1,
				outcome: 'send',
				kind: 'continue',
				reason: '',
				progressed: true,
				failing: 'npm test',
			},
		} as PianolaDecisionRecord;
		const { actions, driver } = setUp({
			reply: 'Fixed 3 tests, 1 remaining.',
			did: [edited('/p/a.ts'), ran('npm test', '1 failed', true)],
			log: [prevFail],
		});
		const recall = vi.fn(async () => 'Prefer bun over npm in this repo.');
		const driverWithMemory = new PianolaDriver({ ...actions, recall });
		driverWithMemory.take('d');
		await vi.waitFor(() => expect(actions.send).toHaveBeenCalledTimes(1));
		expect(recall).toHaveBeenCalledWith('Fix it.\nAdd a test.', '/p');
		expect(actions.read).toHaveBeenCalledWith(
			expect.objectContaining({ memories: 'Prefer bun over npm in this repo.' }),
			expect.anything()
		);
		expect(actions.send).toHaveBeenCalledWith(
			'd',
			expect.any(String),
			expect.objectContaining({ progressed: true, edited: true, failing: 'npm test' }),
			false
		);
		void driver;
	});
});
