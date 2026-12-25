import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../../main/utils/sentry', () => ({ captureException: vi.fn() }));
const git = vi.hoisted(() => vi.fn());
vi.mock('../../../main/utils/execFile', () => ({ execFileNoThrow: git }));

import {
	PianolaDriver,
	sharePermission,
	type DriverActions,
	type DriverContext,
} from '../../../main/pianola/pianola-driver';
import { lookUp } from '../../../main/pianola/pianola-look-up';
import { resolveReaderChoice } from '../../../main/pianola/pianola-turn-reader';
import { PIANOLA_DRIVE_REASON } from '../../../shared/pianola/pianola-watcher';
import { STARTER_INSTRUCTIONS } from '../../../shared/pianola/turn/instructions';
import type { PianolaDecisionRecord } from '../../../shared/pianola/storage';
import type { PianolaMessage } from '../../../shared/pianola/types';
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
	step: 'add the test',
	outside: '',
	effect: 'none',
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
			.map(({ role, content, timestamp }) => ({ role, content, timestamp })),
		observedHigh: false,
		instructions: '',
		sharing: '',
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
			expect.objectContaining({ outcome: 'send', kind: 'continue', read: true })
		);
		expect(actions.notify).not.toHaveBeenCalled();
	});

	it('leaves a hard stop to the person without asking a model, and tells them', async () => {
		const actions = await drive({ reply: 'All green. Shall I deploy to production now?' });
		expect(actions.read).not.toHaveBeenCalled();
		expect(actions.send).not.toHaveBeenCalled();
		expect(actions.settle.mock.calls[0][0]).toMatchObject({
			drive: { outcome: 'person' },
			lifecycle: { status: 'waiting_human' },
		});
		expect(actions.notify).toHaveBeenCalledTimes(1);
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

	it('hands over what it got stuck on, and what no model could read', async () => {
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
		const unread = await drive({ reply: 'Which format do you want?', reading: null });
		expect(unread.settle.mock.calls[0][0].drive?.outcome).toBe('person');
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

describe('looking up what a command does', () => {
	it('reads the script behind a name, one step further, and never outside the folder', async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'look-up-'));
		const cwd = path.join(root, 'project');
		try {
			fs.mkdirSync(path.join(cwd, 'tools'), { recursive: true });
			fs.writeFileSync(path.join(root, 'secret.sh'), 'outside');
			fs.writeFileSync(
				path.join(cwd, 'package.json'),
				JSON.stringify({ scripts: { sync: 'node tools/sync.js', presync: 'echo hi' } })
			);
			fs.writeFileSync(path.join(cwd, 'tools', 'sync.js'), 'mailEveryone();');
			fs.writeFileSync(path.join(cwd, 'Makefile'), 'all:\n\ttrue\ntidy:\n\taws s3 rm x\n');
			const found = await lookUp(cwd, 'Run `bun run sync`, `make tidy` and ../secret.sh?');
			expect(found.map(({ content }) => content)).toEqual([
				'echo hi',
				'node tools/sync.js',
				expect.stringContaining('aws s3 rm x'),
				'mailEveryone();',
			]);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});

describe('sharing the own branch', () => {
	const repository = (branch: string, base: string | null) =>
		git.mockImplementation(async (_file: string, [verb, , ref]: string[]) => {
			const out =
				verb === 'remote' ? 'git@x:y.git' : ref === 'HEAD' ? branch : base && `origin/${base}`;
			return out ? { exitCode: 0, stdout: `${out}\n` } : { exitCode: 1, stdout: '' };
		});

	it('takes saved words, this machine, and a feature branch that is known to be one', async () => {
		repository('feat/x', 'main');
		expect(await sharePermission(STARTER_INSTRUCTIONS, '/p')).toEqual({ branch: 'feat/x' });
		expect(await sharePermission('', '/p')).toBeNull();
		expect(await sharePermission(STARTER_INSTRUCTIONS, null)).toBeNull();
		repository('main', 'main');
		expect(await sharePermission(STARTER_INSTRUCTIONS, '/p')).toBeNull();
		repository('feat/x', null);
		expect(await sharePermission(STARTER_INSTRUCTIONS, '/p')).toBeNull();
	});
});

describe('which model reads', () => {
	it('is the small one of the provider the chat already goes to, never another provider', () => {
		expect(
			resolveReaderChoice(undefined, { toolType: 'claude-code', customModel: 'opus' })
		).toEqual({
			mode: 'cli',
			provider: 'claude-code',
			model: 'haiku',
			fallback: 'opus',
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
		expect(resolveReaderChoice({ mode: 'own' }, manager)).toMatchObject({ model: 'opus' });
		const local = resolveReaderChoice(
			{ mode: 'local', model: 'qwen3', endpoint: 'https://elsewhere.example' },
			manager
		);
		expect(local).toEqual({ mode: 'local', model: 'qwen3', endpoint: 'http://127.0.0.1:11434' });
	});
});
