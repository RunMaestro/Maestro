/**
 * Auto Run in the runtime: launch, progress, controls, holds, and the records a run leaves, with a
 * fake provider.
 *
 * The provider is `src/__tests__/fixtures/fake-agent.mjs`, so every task is a real process on a real
 * pipe, assembled by the real `assembleAutoRunTurn`, started by the real `runAgentTurn`, and driven
 * by the real engine. Only the command is swapped: the fake agent ticks the first unchecked task of
 * the document it is told to and replays a Claude Code stream saying what a script says. The
 * runtime, its repository, its queue, its history writer, and `cli-activity.json` are real and live
 * in a temp data directory.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
	CAPTURED_RECORDINGS,
	CAPTURED_CLAUDE_CODE_SESSION_ID,
} from '../../../../__tests__/main/process-manager/recordings/captured';
import {
	FAKE_AGENT_PATH,
	fakeTurnFromRecording,
	writeFakeTurn,
	type FakeTurn,
} from '../../../../__tests__/shared/maestro-lib/run/fakeAgent';
import type { HistoryEntry } from '../../../types';
import { DEFAULT_TAB_DEFAULTS } from '../../agents/rules';
import type { AutoRunRunEvent } from '../../autorun/run-tracker';
import type { AutoRunOutcome, ClientResult, MaestroEvent } from '../../client/types';
import { readHistory } from '../../store/read-history';
import { sharedHistoryDir, sharedHistoryFilename } from '../../store/shared-history';
import { AUTO_RUN_SESSION_COLUMNS, AUTO_RUN_TASK_COLUMNS } from '../../stats/auto-run-insert';
import { QUERY_EVENT_COLUMNS } from '../../stats/query-event-insert';
import { runAgentTurn } from '../../turns/run-agent-turn';
import { STEERING_BLOCK_START } from '../../../autorunSteering';
import { outcomeOfEngineEvent } from '../autorun';
import {
	createMaestroRuntime,
	type MaestroRuntime,
	type MaestroRuntimeOptions,
	type RuntimeDeps,
} from '../index';
import type { WatchDirectory } from '../settings-watch';
import type { RuntimeTurnOptions } from '../turns';
import type { GoalVerifyResult } from '../../../goalDriven/types';

/**
 * Every time the runtime has an agent's chat queue looked at again (`RuntimeTurns.drain()`), with
 * whether a run then held the agent's tree. The wrapper is transparent: the real queue still runs.
 */
const queueRechecks = vi.hoisted(() => [] as string[]);
vi.mock('../turns', async (importOriginal) => {
	const real = await importOriginal<typeof import('../turns')>();
	return {
		...real,
		createRuntimeTurns: (...args: Parameters<typeof real.createRuntimeTurns>) => {
			const turns = real.createRuntimeTurns(...args);
			return {
				...turns,
				drain: (agentId: string) => {
					queueRechecks.push(agentId);
					turns.drain(agentId);
				},
			};
		},
	};
});

const T0 = Date.parse('2026-10-04T12:00:00Z');
const BUNDLED_PROMPTS = path.resolve(__dirname, '../../../../prompts');

function value<T>(result: ClientResult<T>): T {
	if (!result.ok) throw new Error(`expected ok, got ${result.error.code}: ${result.error.message}`);
	return result.value;
}
function errorOf(result: ClientResult<unknown>) {
	if (result.ok) throw new Error('expected a failure');
	return result.error;
}

/** The line Claude Code ends a turn on when the API refused it: an expired key, classified `auth_expired`. */
const AUTH_FAILURE =
	'API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}';

/**
 * One Claude Code turn that says `text`: what the fake agent replays for a task or an iteration.
 * With `failure`, the turn ends on that error and exits 1.
 */
function claudeTurn(
	text: string,
	sessionId: string,
	failure?: string,
	work?: { reasoning: string; readFile: string }
): FakeTurn {
	const usage = {
		input_tokens: 10,
		output_tokens: 5,
		cache_read_input_tokens: 0,
		cache_creation_input_tokens: 0,
	};
	const line = (object: unknown) => `${JSON.stringify(object)}\n`;
	return {
		chunks: [
			line({ type: 'system', subtype: 'init', session_id: sessionId }),
			// The agent's reasoning and one tool call, before its answer.
			...(work
				? [
						line({
							type: 'assistant',
							message: {
								role: 'assistant',
								content: [
									{ type: 'thinking', thinking: work.reasoning },
									{
										type: 'tool_use',
										id: 'call-read-1',
										name: 'Read',
										input: { file_path: work.readFile },
									},
								],
								usage,
							},
							session_id: sessionId,
						}),
					]
				: []),
			line({
				type: 'assistant',
				message: { role: 'assistant', content: [{ type: 'text', text }], usage },
				session_id: sessionId,
			}),
			line({
				type: 'result',
				subtype: failure ? 'error_during_execution' : 'success',
				is_error: failure !== undefined,
				result: failure ?? text,
				session_id: sessionId,
				total_cost_usd: 0.01,
				usage,
			}),
		],
		close: { code: failure ? 1 : 0, signal: null },
	};
}

/** What the fake agent does for one Auto Run turn, in the order the run starts them. */
interface Step {
	text: string;
	/** The document the agent ticks a task in. Absent: it changes no file (a synopsis, a handoff). */
	tick?: string;
	/** The turn ends on this API error instead of an answer. */
	failure?: string;
	/** The agent says nothing more and stays running, as a hung agent does. */
	hang?: boolean;
	/** The agent reasons and reads a file before it answers. */
	work?: { reasoning: string; readFile: string };
}

describe('runtime Auto Run', () => {
	let dir: string;
	let work: string;
	let docs: string;
	let open: MaestroRuntime[];
	let script: Step[];
	let chatRecording: string;
	let envFiles: string[];
	/** What each Auto Run turn was launched with, in the order the run started them. */
	let runLaunches: Array<{ prompt: string; args: string[] }>;
	/** The SQL the fake stats connection was asked to run, with its bind values. */
	let statsWrites: Array<{ sql: string; params: unknown[] }>;

	const watchDirectory: WatchDirectory = () => ({ close: () => undefined });

	const fakeProvider: RuntimeDeps['turns']['runAgentTurn'] = (turn, options) => {
		const isRun = turn.launch.querySource === 'auto';
		const step = isRun ? script.shift() : undefined;
		if (isRun && !step) throw new Error('The script has no step left for this Auto Run turn.');
		if (isRun) runLaunches.push({ prompt: turn.launch.prompt ?? '', args: [...turn.launch.args] });
		const recording = step
			? writeFakeTurn(
					work,
					claudeTurn(step.text, `provider-${envFiles.length + 1}`, step.failure, step.work)
				)
			: chatRecording;
		const envOut = path.join(work, `env-${envFiles.length + 1}.json`);
		envFiles.push(envOut);
		return runAgentTurn(
			{
				...turn,
				launch: {
					...turn.launch,
					command: process.execPath,
					args: [FAKE_AGENT_PATH, ...turn.launch.args],
					sessionCustomEnvVars: {
						...turn.launch.sessionCustomEnvVars,
						FAKE_AGENT_RECORDING: recording,
						FAKE_AGENT_ENV_OUT: envOut,
						...(step?.tick ? { FAKE_AGENT_TICK_FILE: step.tick } : {}),
						...(step?.hang ? { FAKE_AGENT_HOLD: '1' } : {}),
					},
				},
			},
			{ ...options, stopGraceMs: 200 }
		);
	};

	/** A stats.db stand-in: it has every column the recorder checks for, and records what it is asked to run. */
	class FakeDatabase {
		pragma(source: string): unknown {
			const table = /^table_info\((\w+)\)$/.exec(source)?.[1];
			const columns: Record<string, readonly string[]> = {
				query_events: QUERY_EVENT_COLUMNS,
				auto_run_sessions: AUTO_RUN_SESSION_COLUMNS,
				auto_run_tasks: AUTO_RUN_TASK_COLUMNS,
			};
			return table ? (columns[table] ?? []).map((name) => ({ name })) : undefined;
		}
		prepare(sql: string) {
			return { run: (...params: unknown[]) => void statsWrites.push({ sql, params }) };
		}
		close() {}
	}

	function deps(): Partial<RuntimeDeps> {
		let id = 0;
		let now = 1_000;
		return {
			pid: 100,
			now: () => T0,
			bootTime: () => T0 - 3_600_000,
			isPidAlive: (pid) => pid === 100,
			hostname: () => 'testhost',
			rules: { newId: () => `id-${++id}`, now: () => ++now, random: () => 0 },
			checkCwd: () => null,
			readTabDefaults: async () => DEFAULT_TAB_DEFAULTS,
			watchDirectory,
			probeBinary: async (binaryName) => ({ exists: true, path: `/fake/bin/${binaryName}` }),
			turns: { runAgentTurn: fakeProvider },
		};
	}

	const seedAgent = (extra: Record<string, unknown> = {}) => ({
		id: 'a1',
		name: 'Alpha',
		toolType: 'claude-code',
		cwd: work,
		projectRoot: work,
		autoRunFolderPath: docs,
		aiTabs: [{ id: 't1', agentSessionId: null, name: null, logs: [] }],
		activeTabId: 't1',
		unifiedTabOrder: [{ type: 'ai', id: 't1' }],
		...extra,
	});

	async function start(
		agent: Record<string, unknown> = seedAgent(),
		extra: Partial<MaestroRuntimeOptions> = {}
	): Promise<MaestroRuntime> {
		fs.writeFileSync(
			path.join(dir, 'maestro-sessions.json'),
			JSON.stringify({ sessions: [agent], activeSessionId: 'a1' }, null, '\t')
		);
		const started = await createMaestroRuntime({
			dataDir: dir,
			mode: 'tui',
			deps: deps(),
			turns: {
				bundledPromptsDir: BUNDLED_PROMPTS,
				loadSqlite: () => FakeDatabase as never,
			},
			...extra,
		});
		if (!started.ok) throw new Error(`refused: ${started.refusal.message}`);
		open.push(started.runtime);
		return started.runtime;
	}

	const doc = (name: string, text: string): string => {
		const file = path.join(docs, `${name}.md`);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, text);
		return file;
	};
	const tasks = (count: number, checked = 0): string =>
		Array.from({ length: count }, (_, i) => `- [${i < checked ? 'x' : ' '}] task ${i + 1}`).join(
			'\n'
		);
	const read = (file: string): string => fs.readFileSync(file, 'utf-8');

	/**
	 * Watch a run: every `autorun` event, how each run ended (`outcomes`, with the number of
	 * `autorun` events seen when it was said), and a way to wait for a frame or for the end.
	 */
	function watchRun(runtime: MaestroRuntime, agentId = 'a1') {
		const events: AutoRunRunEvent[] = [];
		const outcomes: Array<{ outcome: AutoRunOutcome; afterEvents: number }> = [];
		const waiting: Array<{ test: (events: AutoRunRunEvent[]) => boolean; resolve: () => void }> =
			[];
		runtime.events.subscribe(
			(event: MaestroEvent) => {
				if (event.type === 'autorun.ended') {
					if (event.agentId === agentId) {
						outcomes.push({ outcome: event.outcome, afterEvents: events.length });
					}
					return;
				}
				if (event.type !== 'autorun') return;
				events.push(event.event);
				for (const waiter of waiting.filter((w) => w.test(events))) waiter.resolve();
			},
			{ types: ['autorun', 'autorun.ended'], agentId }
		);
		const until = (test: (events: AutoRunRunEvent[]) => boolean, label: string) =>
			new Promise<void>((resolve, reject) => {
				if (test(events)) return resolve();
				const timer = setTimeout(
					() => reject(new Error(`${label}; saw ${events.map((e) => e.kind).join(',')}`)),
					15_000
				);
				waiting.push({
					test,
					resolve: () => {
						clearTimeout(timer);
						resolve();
					},
				});
			});
		return {
			events,
			outcomes,
			/** The one outcome the run ended with. */
			outcome: () => {
				expect(outcomes).toHaveLength(1);
				return outcomes[0].outcome;
			},
			frames: () =>
				events.flatMap((event) => (event.kind === 'state' && event.state ? [event.state] : [])),
			ended: () =>
				until(
					(all) => all.some((e) => e.kind === 'state' && e.state === null),
					'the run did not end'
				),
			paused: () =>
				until(
					(all) => all.some((e) => e.kind === 'state' && e.state?.pause !== undefined),
					'the run did not pause'
				),
		};
	}

	const auto = (runtime: MaestroRuntime): HistoryEntry[] => {
		const history = readHistory(runtime.paths, 'a1', { limit: 1000 });
		if (history.status !== 'ok') throw new Error(`history ${history.status}`);
		return history.entries.filter((entry) => entry.type === 'AUTO').reverse();
	};
	const activityFile = () => path.join(dir, 'cli-activity.json');

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-runtime-autorun-'));
		work = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-runtime-autorun-work-'));
		docs = path.join(work, 'docs');
		fs.mkdirSync(docs);
		open = [];
		script = [];
		envFiles = [];
		runLaunches = [];
		statsWrites = [];
		queueRechecks.length = 0;
		chatRecording = writeFakeTurn(
			work,
			fakeTurnFromRecording(CAPTURED_RECORDINGS['captured-claude-code-normal'])
		);
		// `stats.db` exists, so the recorder tries to write; the connection behind it is the fake.
		fs.writeFileSync(path.join(dir, 'stats.db'), '');
	});
	afterEach(async () => {
		for (const runtime of open) await runtime.connection.close();
		fs.rmSync(dir, { recursive: true, force: true });
		fs.rmSync(work, { recursive: true, force: true });
	});

	describe('a spec-driven run', () => {
		it('works through every task, reports its progress, and leaves the rows the desktop counts', async () => {
			const file = doc('tasks', tasks(3));
			script = [1, 2, 3].map((n) => ({
				text: `Finished task number ${n} of the list. More detail follows.`,
				tick: file,
			}));
			const runtime = await start();
			const run = watchRun(runtime);

			expect(value(await runtime.autoRun.launch('a1', { documents: [{ file }] }))).toBeUndefined();
			await run.ended();

			// Every box is ticked and the run is no longer registered as working.
			expect(read(file)).toBe(tasks(3, 3));
			expect(runtime.runs.activeRuns()).toEqual([]);
			expect(runtime.runs.latestState('a1')).toBeUndefined();
			expect(JSON.parse(read(activityFile())).activities).toEqual([]);

			// Progress: the bars moved with the files, and the last frame is `null`.
			const frames = run.frames();
			expect(frames[0]).toMatchObject({ isRunning: true, tasksTotal: 3, tasksDone: 0 });
			expect(frames[frames.length - 1]).toMatchObject({ tasksTotal: 3, tasksDone: 3 });
			expect(run.events[run.events.length - 1]).toMatchObject({ kind: 'state', state: null });
			// How it ended is said once, just before that last frame.
			expect(run.outcome()).toEqual({ status: 'completed' });
			expect(run.outcomes[0].afterEvents).toBe(run.events.length - 1);
			// The agent's words and usage reach the output stream.
			expect(run.events.some((e) => e.kind === 'output' && e.text.includes('Finished task'))).toBe(
				true
			);
			expect(run.events.some((e) => e.kind === 'usage')).toBe(true);

			// History: three per-task rows with their synopsis from the answer (no extra turn per
			// task), and one final row that is the run boundary.
			const rows = auto(runtime);
			expect(rows).toHaveLength(4);
			const taskRows = rows.filter((row) => row.completedTaskCount !== undefined);
			expect(taskRows).toHaveLength(3);
			expect(taskRows.map((row) => row.completedTaskCount)).toEqual([1, 1, 1]);
			expect(taskRows[0].summary).toBe('Finished task number 1 of the list.');
			expect(taskRows.every((row) => row.projectPath === work && row.sessionId === 'a1')).toBe(
				true
			);
			expect(rows[3].summary).toBe('Auto Run completed: 3 tasks in 1 loop');
			expect(envFiles).toHaveLength(3);

			// Each turn is automation, not someone typing.
			const env = JSON.parse(read(envFiles[0]));
			expect(env.MAESTRO_QUERY_SOURCE).toBe('auto');
		});

		it("sends the task's reasoning and tool calls, in order, for a client's Thought Stream", async () => {
			const file = doc('tasks', tasks(1));
			script = [
				{
					text: 'Finished the one task.',
					tick: file,
					work: { reasoning: 'First I read the source.', readFile: '/w/src/a.ts' },
				},
			];
			const runtime = await start();
			const run = watchRun(runtime);

			expect(value(await runtime.autoRun.launch('a1', { documents: [{ file }] }))).toBeUndefined();
			await run.ended();

			const kinds = run.events.map((event) => event.kind);
			const thought = run.events.find((event) => event.kind === 'thinking');
			const tool = run.events.find((event) => event.kind === 'tool');
			expect(thought).toMatchObject({ text: 'First I read the source.' });
			expect(tool).toMatchObject({
				toolName: 'Read',
				toolCallId: 'call-read-1',
				// The call's raw arguments ride under `input`, as the desktop's own tool events carry them.
				state: { status: 'running', input: { file_path: '/w/src/a.ts' } },
			});
			// The reasoning that led to the call goes out before it, and both before the answer.
			expect(kinds.indexOf('thinking')).toBeLessThan(kinds.indexOf('tool'));
			expect(kinds.indexOf('tool')).toBeLessThan(kinds.indexOf('output'));
			expect(thought?.kind === 'thinking' && thought.processId).toBe(
				tool?.kind === 'tool' && tool.processId
			);
		});

		it('opens the next task with a steering note, and keeps the reply beside it', async () => {
			const file = doc('tasks', tasks(2));
			script = [1, 2].map((n) => ({ text: `Finished task ${n}.`, tick: file }));
			const runtime = await start();
			const run = watchRun(runtime);

			expect(value(await runtime.autoRun.steer('a1', { action: 'send', text: 'x' }))).toMatchObject(
				{ success: false, error: 'No Auto Run is active on this agent' }
			);
			expect(value(await runtime.autoRun.launch('a1', { documents: [{ file }] }))).toBeUndefined();
			const sent = value(
				await runtime.autoRun.steer('a1', { action: 'send', text: 'Prefer the fixtures' })
			);
			expect(sent).toMatchObject({ success: true, note: { text: 'Prefer the fixtures' } });
			await run.ended();

			// The default prompt names the block's marker too, so the note's own text is what is counted.
			const steered = runLaunches.filter((launch) => launch.prompt.includes('Prefer the fixtures'));
			expect(steered).toHaveLength(1);
			expect(steered[0].prompt.startsWith(STEERING_BLOCK_START)).toBe(true);
			const listed = value(await runtime.autoRun.steer('a1', { action: 'list' }));
			expect(listed).toMatchObject({ success: true, steerable: false, pending: [] });
			expect(listed.deliveries).toHaveLength(1);
			expect(listed.deliveries?.[0]).toMatchObject({
				notes: [{ text: 'Prefer the fixtures' }],
				reply: { success: true, text: expect.stringMatching(/^Finished task [12]\.$/) },
			});
		});

		it('starts its progress frame from the tasks already checked, as the desktop runner does', async () => {
			// One task was checked before the run: it counts as done, and is the pace's baseline.
			const file = doc('tasks', tasks(3, 1));
			script = [2, 3].map((n) => ({ text: `Finished task ${n}.`, tick: file }));
			const runtime = await start();
			const run = watchRun(runtime);

			expect(value(await runtime.autoRun.launch('a1', { documents: [{ file }] }))).toBeUndefined();
			expect(runtime.runs.latestState('a1')).toMatchObject({
				isRunning: true,
				totalTasksAcrossAllDocs: 3,
				completedTasksAcrossAllDocs: 1,
				initialCompletedTasks: 1,
			});
			expect(runtime.runs.latestState('a1')?.startTime).toEqual(expect.any(Number));
			await run.ended();
			expect(read(file)).toBe(tasks(3, 3));
		});

		it('copies each History row to the project shared History through the runtime writer', async () => {
			const file = doc('tasks', tasks(2));
			script = [1, 2].map((n) => ({ text: `Finished task ${n}. Details.`, tick: file }));
			fs.mkdirSync(sharedHistoryDir(work), { recursive: true });
			const runtime = await start(seedAgent(), {
				sharedHistory: { label: 'box.host', hostname: 'box' },
			});
			const run = watchRun(runtime);
			value(await runtime.autoRun.launch('a1', { documents: [{ file }] }));
			await run.ended();

			const own = auto(runtime);
			expect(own).toHaveLength(3);
			const shared = fs
				.readFileSync(path.join(sharedHistoryDir(work), sharedHistoryFilename('box.host')), 'utf-8')
				.split('\n')
				.filter(Boolean)
				.map((line) => JSON.parse(line) as HistoryEntry);
			const sharedAuto = shared.filter((entry) => entry.type === 'AUTO');
			expect(sharedAuto.map((entry) => entry.id)).toEqual(own.map((entry) => entry.id));
			expect(sharedAuto.every((entry) => entry.hostname === 'box')).toBe(true);
		});

		it('writes the usage rows the Usage Dashboard counts', async () => {
			const file = doc('tasks', tasks(3));
			script = [1, 2, 3].map(() => ({ text: 'Done with this task. Details.', tick: file }));
			const runtime = await start();
			const run = watchRun(runtime);

			value(await runtime.autoRun.launch('a1', { documents: [{ file }] }));
			await run.ended();

			const into = (table: string) =>
				statsWrites.filter((write) => write.sql.includes(`INSERT INTO ${table}`));
			// One run, three tasks, and one `query_events` row per turn marked as automation.
			expect(into('auto_run_sessions')).toHaveLength(1);
			expect(into('auto_run_sessions')[0].params).toContain('tasks');
			// A document run is stored as spec-driven, the last bound column.
			expect(into('auto_run_sessions')[0].params.at(-1)).toBe('spec-driven');
			expect(into('auto_run_tasks')).toHaveLength(3);
			const queries = into('query_events');
			expect(queries).toHaveLength(3);
			expect(queries.every((write) => write.params[1] === 'a1' && write.params[3] === 'auto')).toBe(
				true
			);
			// The run is closed with its duration and the tasks it finished.
			const closing = statsWrites.filter((write) =>
				write.sql.startsWith('UPDATE auto_run_sessions')
			);
			expect(closing).toHaveLength(1);
			expect(closing[0].params[1]).toBe(3);
		});

		it('runs every task under the prompt the launch states, in place of the default', async () => {
			const file = doc('tasks', tasks(1));
			script = [{ text: 'Done with this task. Details.', tick: file }];
			const runtime = await start();
			const run = watchRun(runtime);

			value(
				await runtime.autoRun.launch('a1', {
					documents: [{ file }],
					prompt: 'CUSTOM RUN PROMPT: tick exactly one box.',
				})
			);
			await run.ended();

			expect(runLaunches).toHaveLength(1);
			expect(runLaunches[0].prompt).toContain('CUSTOM RUN PROMPT: tick exactly one box.');
		});

		it('works a whole document per turn when the launch says per-document, as the panel runs it', async () => {
			const file = doc('tasks', tasks(1));
			script = [{ text: 'Done with this document. Details.', tick: file }];
			const runtime = await start();
			const run = watchRun(runtime);

			value(
				await runtime.autoRun.launch('a1', { documents: [{ file }], taskSelectionMode: 'document' })
			);
			await run.ended();

			expect(runLaunches).toHaveLength(1);
			expect(runLaunches[0].prompt).toContain('Process ALL unchecked tasks');
			expect(runLaunches[0].prompt).not.toContain('Process the FIRST unchecked task');
		});

		it('skips the documents’ model hints when the launch says to', async () => {
			const hinted = '<!-- MAESTRO:MODEL tier="high" effort="high" -->\n- [ ] task 1';
			const argsOf = async (name: string, ignoreModelHints: boolean): Promise<string[]> => {
				const file = doc(name, hinted);
				script = [{ text: 'Done with this task. Details.', tick: file }];
				runLaunches = [];
				const runtime = await start();
				const run = watchRun(runtime);
				value(
					await runtime.autoRun.launch('a1', {
						documents: [{ file }],
						...(ignoreModelHints ? { ignoreModelHints } : {}),
					})
				);
				await run.ended();
				await runtime.connection.close();
				return runLaunches[0].args;
			};
			// The marker picks the model and effort of the task under it.
			const hintedArgs = await argsOf('hinted', false);
			expect(hintedArgs).toContain('--model');
			expect(hintedArgs).toContain('--effort');
			// Skipped, the task runs at the agent's own settings, which here are the provider's defaults.
			const ignoredArgs = await argsOf('ignored', true);
			expect(ignoredArgs).not.toContain('--model');
			expect(ignoredArgs).not.toContain('--effort');
		});

		it('refuses before anything starts, with the reason', async () => {
			const open1 = doc('open', tasks(2));
			const done = doc('done', tasks(2, 2));
			const halted = doc('halted', `${tasks(1)}\n<!-- maestro:halt: a person must look -->\n`);
			const outside = path.join(work, 'elsewhere.md');
			fs.writeFileSync(outside, tasks(1));
			const runtime = await start();

			expect(errorOf(await runtime.autoRun.launch('a1', { documents: [] })).code).toBe('invalid');
			expect(
				errorOf(await runtime.autoRun.launch('ghost', { documents: [{ file: open1 }] })).code
			).toBe('not-found');
			expect(
				errorOf(await runtime.autoRun.launch('a1', { documents: [{ file: outside }] }))
			).toMatchObject({
				code: 'invalid',
			});
			expect(
				errorOf(await runtime.autoRun.launch('a1', { documents: [{ file: done }] }))
			).toMatchObject({
				code: 'rejected',
				message: expect.stringContaining('no unchecked tasks'),
			});
			expect(
				errorOf(await runtime.autoRun.launch('a1', { documents: [{ file: halted }] }))
			).toMatchObject({
				code: 'rejected',
			});
			// A document that does not exist is not one with nothing left to do.
			expect(
				errorOf(
					await runtime.autoRun.launch('a1', {
						documents: [{ file: open1 }, { file: path.join(path.dirname(open1), 'gone.md') }],
					})
				)
			).toMatchObject({ code: 'not-found', message: expect.stringContaining('1 of 2') });
			// Nothing started: no process, no History, no activity entry.
			expect(envFiles).toHaveLength(0);
			expect(runtime.runs.activeRuns()).toEqual([]);
			expect(fs.existsSync(activityFile())).toBe(false);
		});

		it('refuses when Auto Run is turned off, or the agent works on an SSH remote', async () => {
			const file = doc('tasks', tasks(1));
			fs.writeFileSync(
				path.join(dir, 'maestro-settings.json'),
				JSON.stringify({ autoRunDisabled: true })
			);
			const runtime = await start();
			expect(errorOf(await runtime.autoRun.launch('a1', { documents: [{ file }] }))).toMatchObject({
				code: 'rejected',
				message: expect.stringContaining('turned off'),
			});

			fs.writeFileSync(path.join(dir, 'maestro-settings.json'), JSON.stringify({}));
			const remote = await start(
				seedAgent({ sessionSshRemoteConfig: { enabled: true, remoteId: 'r1' } })
			);
			expect(errorOf(await remote.autoRun.launch('a1', { documents: [{ file }] }))).toMatchObject({
				code: 'rejected',
				message: expect.stringContaining('SSH'),
			});
		});
	});

	describe('a run that waits on a person', () => {
		const gated = () =>
			`- [ ] before the gate\n<!-- MAESTRO:HITL reason="Approve the migration" -->\n- [ ] after the gate\n`;

		it('parks at a gate, holds the agent, and goes on when resumed', async () => {
			const file = doc('gated', gated());
			script = [
				{ text: 'Did the first task. Done.', tick: file },
				{ text: 'Did the second task. Done.', tick: file },
			];
			const runtime = await start();
			const run = watchRun(runtime);

			value(await runtime.autoRun.launch('a1', { documents: [{ file }] }));
			await run.paused();

			// Parked: the frame says why, the run is listed as paused, and the agent is held.
			const parked = run
				.frames()
				.filter((frame) => frame.pause)
				.pop();
			expect(parked?.pause).toMatchObject({ type: 'hitl_gate', message: 'Approve the migration' });
			expect(runtime.runs.activeRuns()).toMatchObject([
				{ agentId: 'a1', kind: 'playbook', paused: true },
			]);
			expect(runtime.runs.latestState('a1')).toMatchObject({ isRunning: true, errorPaused: true });
			expect(errorOf(await runtime.autoRun.launch('a1', { documents: [{ file }] }))).toMatchObject({
				code: 'rejected',
				message: expect.stringContaining('busy'),
			});

			// A chat message that would write waits behind the run (AE17).
			const chatEnded = new Promise<void>((resolve) => {
				runtime.turns.subscribe('a1', 't1', (event) => {
					if (event.kind === 'outcome') resolve();
				});
			});
			const chat = value(await runtime.turns.send('a1', 't1', { text: 'hello there' }));
			expect(chat).toMatchObject({ status: 'queued', position: 1 });
			expect(envFiles).toHaveLength(1);

			// A second answer is refused: nothing is pending any more once resumed, and `skip` of a
			// run that is not paused is a stale click.
			value(await runtime.autoRun.resume('a1'));
			await run.ended();
			expect(read(file)).toContain('- [x] before the gate');
			expect(read(file)).toContain('- [x] after the gate');
			expect(errorOf(await runtime.autoRun.skip('a1')).code).toBe('not-found');

			// The run ended, so the held message starts and finishes.
			await chatEnded;
			expect(value(await runtime.turns.queue.list('a1'))).toEqual([]);
			const tab = value(await runtime.tabs.list('a1'))[0];
			expect(tab.agentSessionId).toBe(CAPTURED_CLAUDE_CODE_SESSION_ID);
		});

		it('has the chat queue looked at again the moment a run starts holding the tree, not only when it ends (U9)', async () => {
			// A message waiting for its own tab alone (the hand-over) waits for the run from now on: the
			// queue must say so at once, and let go of a Stop armed for it, before the run ends.
			const file = doc('gated', gated());
			script = [{ text: 'Did the first task. Done.', tick: file }];
			const runtime = await start();
			const run = watchRun(runtime);

			value(await runtime.autoRun.launch('a1', { documents: [{ file }] }));
			expect(queueRechecks).toEqual(['a1']);
			await run.paused();
			expect(runtime.runs.activeRuns()).toMatchObject([{ agentId: 'a1' }]);
			expect(queueRechecks).toEqual(['a1']);

			value(await runtime.autoRun.stop('a1'));
			await run.ended();
			// The run's end looks again too, for what it held back.
			expect(queueRechecks).toEqual(['a1', 'a1']);
		});

		it('lets one of two launches that race start, and refuses the other as busy', async () => {
			const file = doc('gated', gated());
			script = [{ text: 'Did the first task. Done.', tick: file }];
			const runtime = await start();
			const run = watchRun(runtime);

			const [first, second] = await Promise.all([
				runtime.autoRun.launch('a1', { documents: [{ file }] }),
				runtime.autoRun.launch('a1', { documents: [{ file }] }),
			]);

			expect([first.ok, second.ok].sort()).toEqual([false, true]);
			expect(errorOf(first.ok ? second : first)).toMatchObject({
				code: 'rejected',
				message: expect.stringContaining('busy'),
			});
			await run.paused();
			expect(runtime.runs.activeRuns()).toHaveLength(1);
		});

		it('ends a parked run, and records it, when the runtime is closed', async () => {
			const file = doc('gated', gated());
			script = [{ text: 'Did the first task. Done.', tick: file }];
			const runtime = await start();
			const run = watchRun(runtime);

			value(await runtime.autoRun.launch('a1', { documents: [{ file }] }));
			await run.paused();
			await runtime.connection.close();

			// Nothing is left running, and History says how the run ended.
			expect(runtime.runs.activeRuns()).toEqual([]);
			const rows = auto(runtime);
			expect(rows[rows.length - 1].summary).toMatch(/^Auto Run stopped:/);
			expect(JSON.parse(read(activityFile())).activities).toEqual([]);
		});

		it('ends the run when a person aborts it, and records that', async () => {
			const file = doc('gated', gated());
			script = [{ text: 'Did the first task. Done.', tick: file }];
			const runtime = await start();
			const run = watchRun(runtime);

			value(await runtime.autoRun.launch('a1', { documents: [{ file }] }));
			await run.paused();
			value(await runtime.autoRun.abort('a1'));
			await run.ended();

			expect(read(file)).toContain('- [x] before the gate');
			expect(read(file)).toContain('- [ ] after the gate');
			const rows = auto(runtime);
			expect(rows[rows.length - 1].summary).toBe('Auto Run stopped: aborted by operator');
			// A person ended it: a stop, not a failure, and not a run that completed.
			expect(run.outcome()).toEqual({ status: 'stopped' });
		});

		it('answers a stop with an abort while parked, and refuses a control when no run exists', async () => {
			const file = doc('gated', gated());
			script = [{ text: 'Did the first task. Done.', tick: file }];
			const runtime = await start();
			const run = watchRun(runtime);

			expect(errorOf(await runtime.autoRun.stop('a1')).code).toBe('not-found');
			expect(errorOf(await runtime.autoRun.resume('a1')).code).toBe('not-found');

			value(await runtime.autoRun.launch('a1', { documents: [{ file }] }));
			await run.paused();
			value(await runtime.autoRun.stop('a1'));
			await run.ended();

			const rows = auto(runtime);
			expect(rows[rows.length - 1].summary).toMatch(/^Auto Run stopped:/);
			expect(run.outcome()).toEqual({ status: 'stopped' });
		});
	});

	describe('when the agent fails', () => {
		it('parks on a classified error, and retries the same task when resumed', async () => {
			const file = doc('tasks', tasks(1));
			script = [
				{ text: 'The key was refused.', failure: AUTH_FAILURE },
				{ text: 'Did the task this time. Done.', tick: file },
			];
			const runtime = await start();
			const run = watchRun(runtime);

			value(await runtime.autoRun.launch('a1', { documents: [{ file }] }));
			await run.paused();
			expect(
				run
					.frames()
					.filter((frame) => frame.pause)
					.pop()?.pause
			).toMatchObject({
				type: 'auth_expired',
			});
			// The pause explains itself in History, and the document is untouched.
			expect(auto(runtime).map((row) => row.summary)).toContain(
				'Auto Run error: Authentication Required (tasks)'
			);
			expect(read(file)).toBe(tasks(1));

			value(await runtime.autoRun.resume('a1'));
			await run.ended();
			expect(read(file)).toBe(tasks(1, 1));
		});

		it('leaves the document, not the run, when a person skips the failing document', async () => {
			const first = doc('first', tasks(1));
			const second = doc('second', tasks(1));
			script = [
				{ text: 'Refused.', failure: AUTH_FAILURE },
				{ text: 'Did the second document. Done.', tick: second },
			];
			const runtime = await start();
			const run = watchRun(runtime);

			value(await runtime.autoRun.launch('a1', { documents: [{ file: first }, { file: second }] }));
			await run.paused();
			value(await runtime.autoRun.skip('a1'));
			await run.ended();

			expect(read(first)).toBe(tasks(1));
			expect(read(second)).toBe(tasks(1, 1));
		});

		it('kills a hung agent, trips the stall guard at once, and says so in History', async () => {
			const file = doc('tasks', tasks(2));
			// 0.01 minutes of silence is 600 ms: long enough for the agent to start, short for a test.
			fs.writeFileSync(
				path.join(dir, 'maestro-settings.json'),
				JSON.stringify({ autoRunInactivityTimeoutMin: 0.01 })
			);
			script = [{ text: 'Working on it.', hang: true }];
			const runtime = await start();
			const run = watchRun(runtime);

			value(await runtime.autoRun.launch('a1', { documents: [{ file }] }));
			await run.ended();

			// One dispatch only: a watchdog failure is a dead run, not a slow one.
			expect(envFiles).toHaveLength(1);
			expect(read(file)).toBe(tasks(2));
			const summaries = auto(runtime).map((row) => row.summary);
			expect(summaries).toContain('[tasks] Task failed');
			expect(summaries).toContain('Document stalled: tasks (2 tasks remaining)');
		});
	});

	describe('a goal-driven run', () => {
		it('iterates until the agent reports the goal met, and writes the rows the desktop does', async () => {
			script = [
				{ text: 'Made a start on it.\n<!-- maestro:progress 40 | halfway there -->' },
				// The handoff note the engine asks the first iteration for before the next one starts.
				{ text: 'Left the parser half done.' },
				{
					text: 'All finished.\n<!-- maestro:progress 100 | done -->\n<!-- maestro:goal-complete -->',
				},
			];
			const runtime = await start();
			const run = watchRun(runtime);

			expect(
				value(await runtime.autoRun.launchGoal('a1', { goal: 'Ship the parser', maxIterations: 5 }))
			).toEqual({});
			await run.ended();

			const frames = run.frames();
			expect(frames[0]).toMatchObject({ goal: { iteration: 0 }, tasksTotal: 100 });
			expect(frames.some((frame) => frame.goal?.percent === 40)).toBe(true);
			expect(frames.some((frame) => frame.goal?.percent === 100)).toBe(true);

			const rows = auto(runtime);
			expect(rows.map((row) => row.summary)).toEqual([
				'Goal-Driven Auto Run started',
				'Goal progress: 40% - halfway there',
				'Goal progress: 100% - done',
				'Goal completed (100%)',
			]);
			expect(rows[3].success).toBe(true);
			expect(run.outcome()).toEqual({ status: 'completed' });
			expect(envFiles).toHaveLength(3);
			expect(JSON.parse(read(activityFile())).activities).toEqual([]);
			// The run shows in the Usage Dashboard as a goal run on the 0 to 100 scale.
			const sessions = statsWrites.filter((write) =>
				write.sql.includes('INSERT INTO auto_run_sessions')
			);
			expect(sessions[0].params).toContain('Goal: Ship the parser');
			// Stored as a goal run, not as the spec-driven default an unlabeled row reads as.
			expect(sessions[0].params.at(-1)).toBe('goal-driven');
		});

		describe('with a verify command', () => {
			const DONE = 'Done.\n<!-- maestro:progress 100 -->\n<!-- maestro:goal-complete -->';
			const input = { goal: 'Ship the parser', maxIterations: 5, verifyCommand: 'npm test' };
			const check = (passed: boolean): GoalVerifyResult => ({
				command: 'npm test',
				status: passed ? 'passed' : 'failed',
				exitCode: passed ? 0 : 1,
				durationMs: 10,
				output: passed ? 'ok' : 'FAIL parser.test',
				fingerprint: passed ? '' : 'a',
			});
			const startWith = (runGoalVerify: RuntimeTurnOptions['runGoalVerify']) =>
				start(seedAgent({ customEnvVars: { MODE: 'agent' } }), {
					turns: {
						bundledPromptsDir: BUNDLED_PROMPTS,
						loadSqlite: () => FakeDatabase as never,
						runGoalVerify,
					},
				});

			it('goes back to work on a rejected claim, then completes on a verified one', async () => {
				script = [{ text: DONE }, { text: 'Handoff.' }, { text: DONE }];
				const runGoalVerify = vi
					.fn()
					.mockResolvedValueOnce(check(false))
					.mockResolvedValueOnce(check(true));
				const runtime = await startWith(runGoalVerify);
				const run = watchRun(runtime);
				value(await runtime.autoRun.launchGoal('a1', input));
				await run.ended();

				expect(runGoalVerify.mock.calls[0][0]).toMatchObject({
					command: 'npm test',
					cwd: work,
					toolType: 'claude-code',
					customEnvVars: { MODE: 'agent' },
				});
				expect(runLaunches[2].prompt).toContain('FAIL parser.test');
				expect(run.outcome()).toEqual({ status: 'completed' });
				expect(auto(runtime).map((row) => row.summary)).toEqual(
					expect.arrayContaining([
						'Verify command failed (exit 1): npm test',
						'Verify command passed (exit 0): npm test',
					])
				);
			});

			it('ends a running check when the run is stopped', async () => {
				script = [{ text: DONE }];
				let started: () => void = () => {};
				const running = new Promise<void>((resolve) => (started = resolve));
				const runtime = await startWith(
					(_request, signal) =>
						new Promise((resolve) => {
							signal.addEventListener('abort', () => resolve(null));
							started();
						})
				);
				const run = watchRun(runtime);
				value(await runtime.autoRun.launchGoal('a1', input));
				await running;
				value(await runtime.autoRun.stop('a1'));
				await run.ended();
				expect(run.outcome()).toMatchObject({ status: 'stopped' });
			});

			it('refuses to start on a host that cannot run one', async () => {
				const runtime = await start();
				expect(errorOf(await runtime.autoRun.launchGoal('a1', input)).code).toBe('unsupported');
				expect(runtime.runs.activeRuns()).toEqual([]);
			});
		});

		it('refuses an empty goal', async () => {
			const runtime = await start();
			expect(errorOf(await runtime.autoRun.launchGoal('a1', { goal: '   ' })).code).toBe('invalid');
		});
	});

	describe('how a run ended', () => {
		it('says the engine failed, with what it threw, instead of passing the run off as done', async () => {
			const file = doc('tasks', tasks(2));
			// No step for the first task: the provider throws out of the engine.
			script = [];
			const runtime = await start();
			const run = watchRun(runtime);

			value(await runtime.autoRun.launch('a1', { documents: [{ file }] }));
			await run.ended();

			expect(run.outcome()).toEqual({
				status: 'error',
				reason: expect.stringContaining('no step left'),
			});
			// The progress frames alone could not tell: they end in `null` as a finished run's do.
			expect(run.events[run.events.length - 1]).toMatchObject({ kind: 'state', state: null });
			expect(runtime.runs.activeRuns()).toEqual([]);
		});

		it("reads each of the engine's closing events", () => {
			const at = { timestamp: 1 };
			expect(outcomeOfEngineEvent({ ...at, type: 'complete', success: true })).toEqual({
				status: 'completed',
			});
			expect(
				outcomeOfEngineEvent({ ...at, type: 'complete', success: false, stopped: true })
			).toEqual({ status: 'stopped' });
			expect(
				outcomeOfEngineEvent({
					...at,
					type: 'complete',
					success: false,
					halted: true,
					haltReason: 'the build is red',
				})
			).toEqual({ status: 'failed', reason: 'the run halted: the build is red' });
			expect(
				outcomeOfEngineEvent({
					...at,
					type: 'error',
					message: 'No unchecked tasks found in any documents',
					code: 'NO_TASKS',
				})
			).toEqual({ status: 'failed', reason: 'No unchecked tasks found in any documents' });
			expect(
				outcomeOfEngineEvent({
					...at,
					type: 'goal_complete',
					success: false,
					exitReason: 'stopped-by-user',
				})
			).toEqual({ status: 'stopped' });
			expect(
				outcomeOfEngineEvent({
					...at,
					type: 'goal_complete',
					success: false,
					exitReason: 'stalled',
					exitDetail: 'No progress in 3 iterations.',
				})
			).toEqual({ status: 'failed', reason: 'the goal was not met: No progress in 3 iterations.' });
			expect(outcomeOfEngineEvent({ ...at, type: 'task_complete' })).toBeUndefined();
		});
	});
});
