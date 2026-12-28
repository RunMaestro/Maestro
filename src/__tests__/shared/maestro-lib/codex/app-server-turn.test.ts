/**
 * Unit tests for `startCodexAppServerTurn` (src/shared/maestro-lib/codex/app-server-turn.ts).
 *
 * Exercises the headless Codex app-server turn driver against a real Node child process
 * speaking newline-delimited JSON-RPC 2.0 on stdio, verifying handshake, resume, reasoning,
 * usage, live in-turn steering, stop/abort, server-request policy, SSH stdin launch, and
 * automatic `codex exec` fallback boundaries.
 */
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const remoteSignals = vi.hoisted(() => [] as Array<{ pidFile: string; mode: string }>);
const remoteSignalCallbacks = vi.hoisted(
	() => [] as Array<((exitCode: number | null) => void) | undefined>
);
vi.mock('../../../../shared/maestro-lib/control/ssh-remote-signal', async (importOriginal) => ({
	...(await importOriginal<
		typeof import('../../../../shared/maestro-lib/control/ssh-remote-signal')
	>()),
	signalRemoteAgent: (
		target: { pidFile: string },
		mode: string,
		onExit?: (exitCode: number | null) => void
	) => {
		remoteSignals.push({ pidFile: target.pidFile, mode });
		remoteSignalCallbacks.push(onExit);
		return true;
	},
}));

import type { SteeringResultFrame } from '../../../../shared/chatSteering';
import {
	startCodexAppServerTurn as startCodexAppServerTurnRaw,
	type CodexAppServerFallbackTurn,
	type CodexAppServerRunningTurn,
} from '../../../../shared/maestro-lib/codex/app-server-turn';
import type { CodexAppServerInvocation } from '../../../../shared/maestro-lib/codex/invocation';
import { logger } from '../../../../shared/maestro-lib/host';
import type { ParsedEvent } from '../../../../shared/maestro-lib/parsers/agent-output-parser';
import type { CompletedTurn } from '../../../../shared/maestro-lib/run/run-to-completion';
import type {
	StartTurnOptions,
	TurnExit,
	TurnHandle,
	TurnHandlers,
	TurnProcessSpec,
} from '../../../../shared/maestro-lib/run/start-turn';
import {
	createRuntimeSteering,
	type SteerableItem,
} from '../../../../shared/maestro-lib/runtime/steering';
import type { LogEntryRecord } from '../../../../shared/maestro-lib/store/transcript';
import { createExecutionQueue } from '../../../../shared/maestro-lib/turns/queue';

/**
 * Fake `codex app-server` script driven by `FAKE_CODEX_MODE` env var.
 * Records received JSON-RPC messages (and any non-JSON preamble line such as an SSH script)
 * to `FAKE_CODEX_LOG`.
 */
const FAKE_SERVER_SCRIPT = `
const fs = require('node:fs');
const mode = process.env.FAKE_CODEX_MODE || 'plain';
const logFile = process.env.FAKE_CODEX_LOG;
const record = (entry) => {
	if (logFile) fs.appendFileSync(logFile, JSON.stringify(entry) + '\\n');
};
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

if (mode === 'exit-early') {
	process.stderr.write('app-server unavailable\\n');
	process.exit(2);
}

let buf = '';
let threadId = 'thread-1';
let turnId = 'turn-1';
let heldSteer = false;
let releasePoll = null;

process.stdin.setEncoding('utf8');
process.stdin.on('end', () => {
	if (releasePoll) clearInterval(releasePoll);
	process.exit(0);
});
process.stdin.on('data', (chunk) => {
	buf += chunk;
	let nl;
	while ((nl = buf.indexOf('\\n')) >= 0) {
		const raw = buf.slice(0, nl).trim();
		buf = buf.slice(nl + 1);
		if (!raw) continue;
		let msg;
		try {
			msg = JSON.parse(raw);
		} catch {
			record({ nonJson: raw });
			continue;
		}
		record(msg);
		handle(msg);
	}
});

function handle(msg) {
	if (msg.id !== undefined && msg.method === undefined) {
		// Response to our server-to-client request
		if (mode === 'approval') {
			const decision = msg.result && msg.result.decision;
			send({
				method: 'item/completed',
				params: {
					threadId,
					turnId,
					item: { id: 'msg-1', type: 'agentMessage', text: 'decision=' + decision },
				},
			});
			send({
				method: 'turn/completed',
				params: { threadId, turn: { id: turnId, status: 'completed' } },
			});
		}
		return;
	}

	if (msg.method === 'initialize') {
		if (mode === 'init-error') {
			send({ id: msg.id, error: { code: -32000, message: 'init failed' } });
			return;
		}
		send({ id: msg.id, result: { userAgent: 'codex-fake/1.0' } });
		return;
	}

	if (msg.method === 'initialized') return;

	if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
		if (msg.params && msg.params.threadId) threadId = msg.params.threadId;
		const echoedSandbox =
			mode === 'sandbox-mismatch'
				? { type: 'dangerFullAccess' }
				: msg.params && msg.params.sandbox === 'read-only'
					? { type: 'readOnly', networkAccess: false }
					: { type: 'dangerFullAccess' };
		send({ id: msg.id, result: { thread: { id: threadId }, sandbox: echoedSandbox } });
		if (msg.method === 'thread/start') {
			send({ method: 'thread/started', params: { thread: { id: threadId } } });
		}
		return;
	}

	if (msg.method === 'turn/start') {
		if (mode === 'turn-start-error') {
			send({ id: msg.id, error: { code: -32602, message: 'turn rejected' } });
			return;
		}
		if (mode === 'crash-during-turn-start') {
			process.stderr.write('boom during turn/start\\n');
			process.exit(3);
			return;
		}
		send({ id: msg.id, result: { turn: { id: turnId, status: 'inProgress' } } });
		send({ method: 'turn/started', params: { threadId, turn: { id: turnId, status: 'inProgress' } } });

		if (mode === 'approval') {
			send({
				id: 99,
				method: 'item/commandExecution/requestApproval',
				params: { threadId, turnId, itemId: 'cmd-1', command: 'rm -rf /tmp/x' },
			});
			return;
		}

		if (
			mode === 'hold-for-steer' ||
			mode === 'hold-for-steer-coalesced' ||
			mode === 'hold-for-steer-drop' ||
			mode === 'hold-for-interrupt'
		) {
			heldSteer = true;
			send({
				method: 'item/completed',
				params: {
					threadId,
					turnId,
					item: { id: 'r1', type: 'reasoning', summary: ['Thinking about it'] },
				},
			});
			return;
		}

		if (mode === 'exit-zero-no-terminal') {
			if (process.env.FAKE_CODEX_PARTIAL === '1') {
				const line =
					JSON.stringify({
						method: 'item/completed',
						params: {
							threadId,
							turnId,
							item: { id: 'm1', type: 'agentMessage', text: 'Partial before silent exit' },
						},
					}) + '\\n';
				process.stdout.write(line, () => process.exit(0));
				return;
			}
			process.stdout.end(() => process.exit(0));
			return;
		}

		if (mode === 'turn-failed') {
			send({
				method: 'turn/completed',
				params: { threadId, turn: { id: turnId, status: 'failed', error: { message: 'rate limit' } } },
			});
			return;
		}

		// Plain / resumed turn with reasoning, command, usage, and answer
		send({
			method: 'item/completed',
			params: {
				threadId,
				turnId,
				item: { id: 'r1', type: 'reasoning', summary: ['Checking files'] },
			},
		});
		send({
			method: 'item/started',
			params: {
				threadId,
				turnId,
				item: { id: 'c1', type: 'commandExecution', command: 'ls', status: 'inProgress' },
			},
		});
		send({
			method: 'item/completed',
			params: {
				threadId,
				turnId,
				item: {
					id: 'c1',
					type: 'commandExecution',
					command: 'ls',
					aggregatedOutput: 'README.md\\n',
					exitCode: 0,
					status: 'completed',
				},
			},
		});
		send({
			method: 'item/completed',
			params: {
				threadId,
				turnId,
				item: { id: 'm1', type: 'agentMessage', text: 'All done.' },
			},
		});
		send({
			method: 'thread/tokenUsage/updated',
			params: {
				threadId,
				turnId,
				tokenUsage: {
					total: { inputTokens: 120, cachedInputTokens: 20, outputTokens: 30, reasoningOutputTokens: 10 },
					last: { inputTokens: 120, cachedInputTokens: 20, outputTokens: 30, reasoningOutputTokens: 10 },
				},
			},
		});
		send({
			method: 'turn/completed',
			params: { threadId, turn: { id: turnId, status: 'completed' } },
		});
		return;
	}

	if (msg.method === 'turn/steer') {
		if (!heldSteer) {
			send({ id: msg.id, error: { code: -32600, message: 'no active turn to steer' } });
			return;
		}
		const steerText = msg.params.input[0].text;
		if (mode === 'hold-for-steer-coalesced') {
			// Write the turn/steer reply, matching userMessage, answer, and turn/completed
			// in ONE single stdout write so all frames land in the same read chunk.
			const batch = [
				{ id: msg.id, result: { turnId } },
				{
					method: 'item/completed',
					params: {
						threadId,
						turnId,
						item: {
							id: 'u-steer-coalesced',
							type: 'userMessage',
							content: [{ type: 'text', text: steerText }],
						},
					},
				},
				{
					method: 'item/completed',
					params: {
						threadId,
						turnId,
						item: { id: 'm1', type: 'agentMessage', text: 'Coalesced: ' + steerText },
					},
				},
				{
					method: 'turn/completed',
					params: { threadId, turn: { id: turnId, status: 'completed' } },
				},
			];
			process.stdout.write(batch.map((obj) => JSON.stringify(obj) + '\\n').join(''));
			return;
		}
		send({ id: msg.id, result: { turnId } });
		const releaseFile = process.env.FAKE_CODEX_RELEASE_FILE;
		const finishAfterSteer = () => {
			if (mode === 'hold-for-steer') {
				send({
					method: 'item/completed',
					params: {
						threadId,
						turnId,
						item: { id: 'u-steer-1', type: 'userMessage', content: [{ type: 'text', text: steerText }] },
					},
				});
				send({
					method: 'item/completed',
					params: {
						threadId,
						turnId,
						item: { id: 'm1', type: 'agentMessage', text: 'Steered: ' + steerText },
					},
				});
			} else if (mode === 'hold-for-steer-drop') {
				send({
					method: 'item/completed',
					params: {
						threadId,
						turnId,
						item: { id: 'm1', type: 'agentMessage', text: 'Finished before steer' },
					},
				});
			}
			send({
				method: 'turn/completed',
				params: { threadId, turn: { id: turnId, status: 'completed' } },
			});
		};
		if (releaseFile) {
			releasePoll = setInterval(() => {
				if (fs.existsSync(releaseFile)) {
					clearInterval(releasePoll);
					releasePoll = null;
					finishAfterSteer();
				}
			}, 5);
			releasePoll.unref?.();
		} else {
			setTimeout(finishAfterSteer, 10);
		}
		return;
	}

	if (msg.method === 'turn/interrupt') {
		send({ id: msg.id, result: {} });
		send({
			method: 'turn/completed',
			params: { threadId, turn: { id: turnId, status: 'interrupted' } },
		});
	}
}
`;

let tmpDir: string;
let scriptPath: string;
let seq = 0;

function readLog(file: string): Array<Record<string, unknown>> {
	if (!fs.existsSync(file)) return [];
	return fs
		.readFileSync(file, 'utf8')
		.trim()
		.split('\n')
		.filter(Boolean)
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

function makeFakeFallback(
	answerText = 'fallback answer',
	onCall?: () => void
): () => CodexAppServerFallbackTurn {
	return () => {
		onCall?.();
		const result: CompletedTurn = {
			outcome: 'completed',
			answerText,
			sessionId: 'exec-session-1',
			usage: undefined,
			error: undefined,
			exit: {
				exitCode: 0,
				signal: null,
				interrupted: false,
				stdoutText: '',
				stderrText: '',
				droppedOutputBytes: 0,
			},
		};
		return {
			running: {
				handle: {
					pid: 99999,
					child: {} as never,
					parser: undefined,
					done: Promise.resolve(result.exit),
					interrupt: vi.fn(),
					terminate: vi.fn(),
					terminateNow: vi.fn(),
					stopRequested: () => false,
				},
				completed: Promise.resolve(result),
				answerSoFar: () => answerText,
			},
			interrupt: vi.fn(),
			terminate: vi.fn(),
			terminateNow: vi.fn(),
		};
	};
}

function serverSpec(mode: string, logFile: string, extraEnv: Record<string, string> = {}) {
	return {
		command: process.execPath,
		args: [scriptPath],
		cwd: tmpDir,
		env: { ...process.env, FAKE_CODEX_MODE: mode, FAKE_CODEX_LOG: logFile, ...extraEnv },
	};
}

const DEFAULT_INVOCATION: CodexAppServerInvocation = {
	cwd: '/workspace',
	sandbox: 'danger-full-access',
	configArgs: [],
};

/** Controlled in-memory `startTurn` harness for deterministic chunk-boundary, watchdog, and fault tests. */
function createControlledHarness() {
	const childEmitter = new EventEmitter();
	const destroyedStreams: string[] = [];
	const makeStream = (name: string) => ({
		destroyed: false,
		writableEnded: false,
		write: vi.fn((data: string) => {
			writtenChunks.push(data);
			for (const raw of data.split('\n')) {
				const trimmed = raw.trim();
				if (!trimmed) continue;
				let parsed: Record<string, unknown>;
				try {
					parsed = JSON.parse(trimmed) as Record<string, unknown>;
				} catch {
					// non-JSON preamble
					continue;
				}
				sentMessages.push(parsed);
				onClientMessage?.(parsed);
			}
			return true;
		}),
		end: vi.fn(() => {
			stdinEnded = true;
		}),
		destroy: vi.fn(function (this: { destroyed: boolean }) {
			this.destroyed = true;
			destroyedStreams.push(name);
		}),
	});
	const stdin = makeStream('stdin');
	const stdout = makeStream('stdout');
	const stderr = makeStream('stderr');
	const writtenChunks: string[] = [];
	const sentMessages: Array<Record<string, unknown>> = [];
	let stdinEnded = false;
	let capturedHandlers: TurnHandlers | undefined;
	let onClientMessage: ((msg: Record<string, unknown>) => void) | undefined;
	let resolveDone!: (exit: TurnExit) => void;
	const done = new Promise<TurnExit>((r) => {
		resolveDone = r;
	});
	const child = Object.assign(childEmitter, {
		pid: 42424,
		exitCode: null as number | null,
		signalCode: null as NodeJS.Signals | null,
		stdin,
		stdout,
		stderr,
		kill: vi.fn(() => true),
	});

	const startTurnImpl = (
		_spec: TurnProcessSpec,
		handlers: TurnHandlers,
		_options: StartTurnOptions
	): TurnHandle => {
		capturedHandlers = handlers;
		return {
			pid: 42424,
			child: child as never,
			parser: null,
			done,
			interrupt: vi.fn(),
			terminate: vi.fn(),
			terminateNow: vi.fn(),
			stopRequested: () => false,
		};
	};

	const emitLines = (objs: Array<Record<string, unknown>>) => {
		for (const obj of objs) {
			capturedHandlers?.onLine?.(JSON.stringify(obj));
		}
	};

	const emitStderr = (text: string) => {
		capturedHandlers?.onStderr?.(text);
	};

	const exitChild = (exit: Partial<TurnExit> = {}) => {
		child.exitCode = exit.exitCode ?? 0;
		child.signalCode = exit.signal ?? null;
		childEmitter.emit('exit', child.exitCode, child.signalCode);
		childEmitter.emit('close', child.exitCode, child.signalCode);
		resolveDone({
			exitCode: child.exitCode,
			signal: child.signalCode,
			interrupted: false,
			stdoutText: '',
			stderrText: '',
			droppedOutputBytes: 0,
			...exit,
		});
	};

	return {
		child,
		childEmitter,
		destroyedStreams,
		sentMessages,
		writtenChunks,
		get stdinEnded() {
			return stdinEnded;
		},
		setOnClientMessage: (fn: (msg: Record<string, unknown>) => void) => {
			onClientMessage = fn;
		},
		startTurnImpl,
		emitLines,
		emitStderr,
		exitChild,
	};
}

describe('startCodexAppServerTurn', () => {
	const spawnedTurns: CodexAppServerRunningTurn[] = [];
	const track = (run: CodexAppServerRunningTurn): CodexAppServerRunningTurn => {
		spawnedTurns.push(run);
		return run;
	};
	const startCodexAppServerTurn: typeof startCodexAppServerTurnRaw = (...args) =>
		track(startCodexAppServerTurnRaw(...args));

	beforeAll(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-codex-app-server-turn-'));
		scriptPath = path.join(tmpDir, 'fake-codex-app-server.cjs');
		fs.writeFileSync(scriptPath, FAKE_SERVER_SCRIPT, 'utf8');
	});

	beforeEach(() => {
		remoteSignals.length = 0;
		remoteSignalCallbacks.length = 0;
	});

	afterEach(async () => {
		const active = spawnedTurns.splice(0);
		for (const run of active) {
			const child = run.handle.child;
			if (child && child.exitCode === null && !child.signalCode) {
				run.terminateNow();
			}
		}
		await Promise.allSettled(active.map((run) => run.handle.done));
	});

	afterAll(async () => {
		// 12 retries at 100ms linear backoff = 7.8s max, well within the 15s hook timeout.
		await fs.promises.rm(tmpDir, { recursive: true, force: true, maxRetries: 12, retryDelay: 100 });
	}, 15_000);

	it('runs a plain turn, defaults summary to auto, and emits reasoning, tool, usage, and answer', async () => {
		const logFile = path.join(tmpDir, `log-${++seq}.jsonl`);
		const events: ParsedEvent[] = [];
		const fallbackCalled = vi.fn();

		const run = startCodexAppServerTurn(
			serverSpec('plain', logFile),
			{
				sessionId: 'agent-1-ai-tab-1',
				invocation: { ...DEFAULT_INVOCATION, model: 'gpt-5.3-codex', effort: 'high' },
				prompt: 'Check the repo',
				fallback: makeFakeFallback('unused', fallbackCalled),
			},
			{ onEvent: (event) => events.push(event) }
		);

		const completed = await run.completed;
		expect(fallbackCalled).not.toHaveBeenCalled();
		expect(completed.outcome).toBe('completed');
		expect(completed.sessionId).toBe('thread-1');
		expect(completed.answerText).toBe('All done.');
		expect(completed.usage).toMatchObject({
			inputTokens: 120,
			outputTokens: 30,
			reasoningTokens: 10,
		});
		expect(
			events.some((e) => e.type === 'text' && e.isReasoning && e.text?.includes('Checking files'))
		).toBe(true);
		expect(events.some((e) => e.type === 'tool_use')).toBe(true);

		const sent = readLog(logFile);
		const threadStart = sent.find((m) => m.method === 'thread/start');
		expect(threadStart?.params).toMatchObject({
			cwd: '/workspace',
			approvalPolicy: 'never',
			sandbox: 'danger-full-access',
			model: 'gpt-5.3-codex',
		});
		const turnStart = sent.find((m) => m.method === 'turn/start');
		expect(turnStart?.params).toMatchObject({
			threadId: 'thread-1',
			effort: 'high',
			summary: 'auto',
			input: [{ type: 'text', text: 'Check the repo' }],
		});
		// No `--cyber-access-program` in the args: the keys are omitted, not sent empty.
		expect(turnStart?.params).not.toHaveProperty('cyberAccessProgram');
		expect(threadStart?.params).not.toHaveProperty('daybreakEnabled');
	});

	it('resumes an existing thread with excludeTurns: true and honors an explicit summary and cyber access program', async () => {
		const logFile = path.join(tmpDir, `log-${++seq}.jsonl`);
		const run = startCodexAppServerTurn(serverSpec('plain', logFile), {
			sessionId: 'agent-1-ai-tab-1',
			invocation: {
				...DEFAULT_INVOCATION,
				resumeId: 'thread-prev',
				summary: 'concise',
				cyberAccessProgram: 'daybreak_blue',
			},
			prompt: 'Continue',
			fallback: makeFakeFallback(),
		});

		const completed = await run.completed;
		expect(completed.outcome).toBe('completed');
		expect(completed.sessionId).toBe('thread-prev');

		const sent = readLog(logFile);
		const resume = sent.find((m) => m.method === 'thread/resume');
		expect(resume?.params).toMatchObject({ threadId: 'thread-prev', excludeTurns: true });
		// `thread/resume` has no Daybreak field; the program rides `turn/start` alone.
		expect(resume?.params).not.toHaveProperty('daybreakEnabled');
		const turnStart = sent.find((m) => m.method === 'turn/start');
		expect(turnStart?.params).toMatchObject({
			summary: 'concise',
			cyberAccessProgram: 'daybreakBlue',
		});
	});

	it('sets daybreakEnabled on thread/start and the program on turn/start for a Daybreak agent', async () => {
		const logFile = path.join(tmpDir, `log-${++seq}.jsonl`);
		const run = startCodexAppServerTurn(serverSpec('plain', logFile), {
			sessionId: 'agent-1-ai-tab-1',
			invocation: { ...DEFAULT_INVOCATION, cyberAccessProgram: 'daybreak_red' },
			prompt: 'Audit this',
			fallback: makeFakeFallback(),
		});

		expect((await run.completed).outcome).toBe('completed');
		const sent = readLog(logFile);
		const threadStart = sent.find((m) => m.method === 'thread/start');
		expect(threadStart?.params).toMatchObject({ daybreakEnabled: true });
		expect(threadStart?.params).not.toHaveProperty('daybreakProgramPropagationEnrolled');
		const turnStart = sent.find((m) => m.method === 'turn/start');
		expect(turnStart?.params).toMatchObject({ cyberAccessProgram: 'daybreakRed' });
	});

	it('steers a running turn and reports absorbed via onSteeringVerdict', async () => {
		const logFile = path.join(tmpDir, `log-${++seq}.jsonl`);
		const verdicts: SteeringResultFrame[] = [];
		let readyResolve!: () => void;
		const ready = new Promise<void>((r) => {
			readyResolve = r;
		});

		const run = startCodexAppServerTurn(
			serverSpec('hold-for-steer', logFile),
			{
				sessionId: 'agent-1-ai-tab-1',
				invocation: DEFAULT_INVOCATION,
				prompt: 'Initial prompt',
				fallback: makeFakeFallback(),
			},
			{
				onEvent: (event) => {
					if (event.isReasoning) readyResolve();
				},
				onSteeringVerdict: (v) => verdicts.push(v),
			}
		);

		await ready;
		const immediate = await run.steer('actually check tests first', 'steer-1');
		expect(immediate).toEqual({ type: 'steering', id: 'steer-1', verdict: 'delivered' });

		const completed = await run.completed;
		expect(completed.outcome).toBe('completed');
		expect(completed.answerText).toBe('Steered: actually check tests first');
		expect(verdicts).toContainEqual({ type: 'steering', id: 'steer-1', verdict: 'absorbed' });
	});

	it('reports absorbed BEFORE completed when turn/steer reply, userMessage, and turn/completed arrive in one stdout chunk', async () => {
		const logFile = path.join(tmpDir, `log-${++seq}.jsonl`);
		const order: string[] = [];
		let readyResolve!: () => void;
		const ready = new Promise<void>((r) => {
			readyResolve = r;
		});

		const run = startCodexAppServerTurn(
			serverSpec('hold-for-steer-coalesced', logFile),
			{
				sessionId: 'agent-1-ai-tab-1',
				invocation: DEFAULT_INVOCATION,
				prompt: 'Initial prompt',
				fallback: makeFakeFallback(),
			},
			{
				onEvent: (event) => {
					if (event.isReasoning) readyResolve();
				},
				onSteeringVerdict: (v) => order.push(`verdict:${v.verdict}`),
			}
		);

		await ready;
		const immediate = await run.steer('single chunk steer', 'steer-coalesced');
		expect(immediate).toEqual({
			type: 'steering',
			id: 'steer-coalesced',
			verdict: 'delivered',
		});

		const completed = await run.completed;
		order.push('completed');
		expect(completed.outcome).toBe('completed');
		expect(completed.answerText).toBe('Coalesced: single chunk steer');
		expect(order).toEqual(['verdict:absorbed', 'completed']);
	});

	it('never pauses an accepted steer in runtime steering when reply, userMessage, and turn/completed arrive together', async () => {
		const logFile = path.join(tmpDir, `log-${++seq}.jsonl`);
		const entries: LogEntryRecord[] = [];
		let idSeq = 0;
		const queue = createExecutionQueue<SteerableItem>({
			start: async () => ({ done: new Promise<void>(() => undefined), interrupt: () => undefined }),
			onEvent: () => undefined,
		});
		const steering = createRuntimeSteering<SteerableItem>({
			queueOf: () => queue,
			toolTypeOf: () => 'codex',
			appendEntry: async (_agentId, _tabId, entry) => {
				entries.push(entry);
			},
			stampSteerState: async (_agentId, _tabId, entryId, steerState) => {
				const idx = entries.findIndex((entry) => entry.id === entryId);
				if (idx !== -1) entries[idx] = { ...entries[idx], steerState };
			},
			newId: () => `rt-${++idSeq}`,
			now: () => 10,
		});

		queue.submit({ id: 'run-1', tabId: 't1', text: 'first' });
		queue.submit({ id: 'q-steer', tabId: 't1', text: 'single chunk runtime steer' });

		let readyResolve!: () => void;
		const ready = new Promise<void>((r) => {
			readyResolve = r;
		});
		let turnHandle: ReturnType<typeof steering.turnStarted> | undefined;
		const run = startCodexAppServerTurn(
			serverSpec('hold-for-steer-coalesced', logFile),
			{
				sessionId: 'agent-1-ai-tab-1',
				invocation: DEFAULT_INVOCATION,
				prompt: 'Initial prompt',
				fallback: makeFakeFallback(),
			},
			{
				onEvent: (event) => {
					if (event.isReasoning) readyResolve();
				},
				onSteeringVerdict: (verdict) => turnHandle?.verdict(verdict),
			}
		);
		turnHandle = steering.turnStarted('a1', 't1', {
			provider: 'codex',
			readOnly: false,
			steer: run.steer,
		});
		const endedDone = run.completed.then(() => turnHandle?.ended());

		await ready;
		const steerResult = await steering.steer('a1', 'q-steer');
		await endedDone;

		expect(steerResult.outcome).toMatch(/^(delivered|settled)$/);
		// Consumed message must NOT return to the queue paused as unconfirmed.
		expect(queue.items()).toEqual([]);
		expect(entries).toEqual([
			expect.objectContaining({
				source: 'user',
				text: 'single chunk runtime steer',
				steered: true,
				steerState: 'absorbed',
				queuedItemId: 'q-steer',
			}),
		]);
	});

	it('reports dropped BEFORE completed resolves when a steered turn ends without echoing the steer', async () => {
		const logFile = path.join(tmpDir, `log-${++seq}.jsonl`);
		const releaseFile = path.join(tmpDir, `release-${seq}.flag`);
		const order: string[] = [];
		let readyResolve!: () => void;
		const ready = new Promise<void>((r) => {
			readyResolve = r;
		});

		const run = track(
			startCodexAppServerTurn(
				serverSpec('hold-for-steer-drop', logFile, { FAKE_CODEX_RELEASE_FILE: releaseFile }),
				{
					sessionId: 'agent-1-ai-tab-1',
					invocation: DEFAULT_INVOCATION,
					prompt: 'Initial prompt',
					fallback: makeFakeFallback(),
				},
				{
					onEvent: (event) => {
						if (event.isReasoning) readyResolve();
					},
					onSteeringVerdict: (v) => order.push(`verdict:${v.verdict}`),
				}
			)
		);

		try {
			await ready;
			const immediate = await run.steer('late nudge', 'steer-drop');
			expect(immediate.verdict).toBe('delivered');
			// Hold item/completed and turn/completed until the parent has handled the steer reply.
			fs.writeFileSync(releaseFile, '1', 'utf8');
			await run.completed.then(() => order.push('completed'));
			expect(order).toEqual(['verdict:dropped', 'completed']);
		} finally {
			if (run.handle.child.exitCode === null) {
				run.terminateNow();
			}
			await run.handle.done;
		}
	});

	it('interrupts a running turn via turn/interrupt and settles as interrupted', async () => {
		const logFile = path.join(tmpDir, `log-${++seq}.jsonl`);
		let readyResolve!: () => void;
		const ready = new Promise<void>((r) => {
			readyResolve = r;
		});

		const run = startCodexAppServerTurn(
			serverSpec('hold-for-interrupt', logFile),
			{
				sessionId: 'agent-1-ai-tab-1',
				invocation: DEFAULT_INVOCATION,
				prompt: 'Long running',
				fallback: makeFakeFallback(),
			},
			{
				onEvent: (event) => {
					if (event.isReasoning) readyResolve();
				},
			}
		);

		await ready;
		run.interrupt();
		const completed = await run.completed;
		expect(completed.outcome).toBe('interrupted');
		expect(run.stopRequested()).toBe(true);
		expect(readLog(logFile).some((m) => m.method === 'turn/interrupt')).toBe(true);
	});

	it('answers server approval requests by sandbox policy (accepts in full access, declines in read-only)', async () => {
		const fullLog = path.join(tmpDir, `log-${++seq}.jsonl`);
		const fullRun = startCodexAppServerTurn(serverSpec('approval', fullLog), {
			sessionId: 'agent-1-ai-tab-1',
			invocation: { cwd: '/workspace', sandbox: 'danger-full-access', configArgs: [] },
			prompt: 'Run command',
			fallback: makeFakeFallback(),
		});
		expect((await fullRun.completed).answerText).toBe('decision=accept');

		const roLog = path.join(tmpDir, `log-${++seq}.jsonl`);
		const roRun = startCodexAppServerTurn(serverSpec('approval', roLog), {
			sessionId: 'agent-1-ai-tab-1',
			invocation: { cwd: '/workspace', sandbox: 'read-only', configArgs: [] },
			prompt: 'Run command',
			fallback: makeFakeFallback(),
		});
		expect((await roRun.completed).answerText).toBe('decision=decline');
	});

	it.each([
		['init-error', DEFAULT_INVOCATION],
		['exit-early', DEFAULT_INVOCATION],
		['sandbox-mismatch', { cwd: '/workspace', sandbox: 'read-only' as const, configArgs: [] }],
		['turn-start-error', DEFAULT_INVOCATION],
	])(
		'falls back cleanly to codex exec on %s without leaking held output',
		async (mode, invocation) => {
			const logFile = path.join(tmpDir, `log-${++seq}.jsonl`);
			const events: ParsedEvent[] = [];
			const fallbackCalled = vi.fn();

			const run = startCodexAppServerTurn(
				serverSpec(mode, logFile),
				{
					sessionId: 'agent-1-ai-tab-1',
					invocation,
					prompt: 'Run it',
					fallback: makeFakeFallback(`exec-${mode}`, fallbackCalled),
				},
				{ onEvent: (event) => events.push(event) }
			);

			const completed = await run.completed;
			expect(fallbackCalled).toHaveBeenCalledTimes(1);
			expect(completed.outcome).toBe('completed');
			expect(completed.answerText).toBe(`exec-${mode}`);
			// Nothing from the failed app-server attempt leaked before fallback.
			expect(events).toEqual([]);
			// Steering after fallback is cleanly refused (codex exec cannot be steered).
			const lateSteer = await run.steer('hello', 's-after-fb');
			expect(lateSteer).toMatchObject({ verdict: 'refused', refusal: 'not-running' });
		}
	);

	it('does NOT fall back if the child crashes while turn/start is unanswered', async () => {
		const logFile = path.join(tmpDir, `log-${++seq}.jsonl`);
		const fallbackCalled = vi.fn();

		const run = startCodexAppServerTurn(serverSpec('crash-during-turn-start', logFile), {
			sessionId: 'agent-1-ai-tab-1',
			invocation: DEFAULT_INVOCATION,
			prompt: 'Do not double-run me',
			fallback: makeFakeFallback('should-not-run', fallbackCalled),
		});

		const completed = await run.completed;
		expect(fallbackCalled).not.toHaveBeenCalled();
		expect(completed.outcome).toBe('crashed');
	});

	it.each([
		['with no answer', {}, undefined],
		['after partial text', { FAKE_CODEX_PARTIAL: '1' }, 'Partial before silent exit'],
	])(
		'reports crashed (missing-terminal) and does NOT replay when app-server exits 0 after turn/start without turn/completed (%s)',
		async (_label, extraEnv, expectedAnswer) => {
			const logFile = path.join(tmpDir, `log-${++seq}.jsonl`);
			const fallbackCalled = vi.fn();

			const run = track(
				startCodexAppServerTurn(serverSpec('exit-zero-no-terminal', logFile, extraEnv), {
					sessionId: 'agent-1-ai-tab-1',
					invocation: DEFAULT_INVOCATION,
					prompt: 'Do not report as completed',
					fallback: makeFakeFallback('should-not-run', fallbackCalled),
				})
			);

			const completed = await run.completed;
			expect(fallbackCalled).not.toHaveBeenCalled();
			expect(completed.outcome).toBe('crashed');
			expect(completed.answerText).toBe(expectedAnswer);
			expect(completed.error?.message).toContain('exited before completing');
		}
	);

	it('reports failed turn/completed status as crashed with the server error message', async () => {
		const logFile = path.join(tmpDir, `log-${++seq}.jsonl`);
		const run = startCodexAppServerTurn(serverSpec('turn-failed', logFile), {
			sessionId: 'agent-1-ai-tab-1',
			invocation: DEFAULT_INVOCATION,
			prompt: 'Fail',
			fallback: makeFakeFallback(),
		});

		const completed = await run.completed;
		expect(completed.outcome).toBe('crashed');
		expect(completed.error?.message).toMatch(/rate limit/i);
	});

	it('writes sshStdinScript ahead of JSON-RPC lines and signals remote on terminate', async () => {
		remoteSignals.length = 0;
		const logFile = path.join(tmpDir, `log-${++seq}.jsonl`);
		let readyResolve!: () => void;
		const ready = new Promise<void>((r) => {
			readyResolve = r;
		});

		const run = startCodexAppServerTurn(
			serverSpec('hold-for-interrupt', logFile),
			{
				sessionId: 'agent-1-ai-tab-1',
				invocation: DEFAULT_INVOCATION,
				prompt: 'Remote prompt',
				sshStdinScript: '# ssh-launch-preamble\n',
				remote: {
					sshCommand: 'ssh',
					sshArgs: ['box', '/bin/bash', '-s'],
					pidFile: '/tmp/maestro-remote-1.pid',
					sessionId: 'agent-1-ai-tab-1',
				},
				fallback: makeFakeFallback(),
			},
			{
				onEvent: (event) => {
					if (event.isReasoning) readyResolve();
				},
			}
		);

		await ready;
		run.terminate();
		await run.completed;

		const sent = readLog(logFile);
		expect(sent[0]).toEqual({ nonJson: '# ssh-launch-preamble' });
		expect(remoteSignals).toContainEqual({
			pidFile: '/tmp/maestro-remote-1.pid',
			mode: 'terminate',
		});
	});

	it('deterministically drains absorbed steer before completed when reply, userMessage, answer, and turn/completed arrive in one synchronous chunk', async () => {
		const harness = createControlledHarness();
		const order: string[] = [];
		const entries: LogEntryRecord[] = [];
		let idSeq = 0;
		const queue = createExecutionQueue<SteerableItem>({
			start: async () => ({ done: new Promise<void>(() => undefined), interrupt: () => undefined }),
			onEvent: () => undefined,
		});
		const steering = createRuntimeSteering<SteerableItem>({
			queueOf: () => queue,
			toolTypeOf: () => 'codex',
			appendEntry: async (_agentId, _tabId, entry) => {
				entries.push(entry);
			},
			stampSteerState: async (_agentId, _tabId, entryId, steerState) => {
				const idx = entries.findIndex((entry) => entry.id === entryId);
				if (idx !== -1) entries[idx] = { ...entries[idx], steerState };
			},
			newId: () => `ctrl-${++idSeq}`,
			now: () => 10,
		});
		queue.submit({ id: 'run-1', tabId: 't1', text: 'first' });
		queue.submit({ id: 'q-coalesced', tabId: 't1', text: 'deterministic coalesced steer' });

		let turnReady!: () => void;
		const ready = new Promise<void>((r) => {
			turnReady = r;
		});

		harness.setOnClientMessage((msg) => {
			if (msg.method === 'initialize') {
				harness.emitLines([{ id: msg.id, result: { userAgent: 'codex-ctrl/1.0' } }]);
			} else if (msg.method === 'thread/start') {
				harness.emitLines([
					{
						id: msg.id,
						result: { thread: { id: 't-ctrl' }, sandbox: { type: 'dangerFullAccess' } },
					},
				]);
			} else if (msg.method === 'turn/start') {
				harness.emitLines([
					{ id: msg.id, result: { turn: { id: 'turn-ctrl', status: 'inProgress' } } },
					{
						method: 'turn/started',
						params: { threadId: 't-ctrl', turn: { id: 'turn-ctrl', status: 'inProgress' } },
					},
				]);
				turnReady();
			} else if (msg.method === 'turn/steer') {
				const text = ((msg.params as { input: Array<{ text: string }> }).input[0] ?? { text: '' })
					.text;
				// Deliver all 4 frames synchronously in one read with zero microtask yields between them.
				harness.emitLines([
					{ id: msg.id, result: { turnId: 'turn-ctrl' } },
					{
						method: 'item/completed',
						params: {
							threadId: 't-ctrl',
							turnId: 'turn-ctrl',
							item: { id: 'u-ctrl', type: 'userMessage', content: [{ type: 'text', text }] },
						},
					},
					{
						method: 'item/completed',
						params: {
							threadId: 't-ctrl',
							turnId: 'turn-ctrl',
							item: { id: 'm-ctrl', type: 'agentMessage', text: 'Done after steer' },
						},
					},
					{
						method: 'turn/completed',
						params: { threadId: 't-ctrl', turn: { id: 'turn-ctrl', status: 'completed' } },
					},
				]);
			}
		});

		let turnHandle: ReturnType<typeof steering.turnStarted> | undefined;
		const run = startCodexAppServerTurnRaw(
			{ command: 'codex', args: ['app-server'], cwd: tmpDir, env: {} },
			{
				sessionId: 'agent-1-ai-tab-1',
				invocation: DEFAULT_INVOCATION,
				prompt: 'Initial',
				fallback: makeFakeFallback(),
				startTurnImpl: harness.startTurnImpl,
			},
			{
				onSteeringVerdict: (verdict) => {
					order.push(`verdict:${verdict.verdict}`);
					turnHandle?.verdict(verdict);
				},
			}
		);
		turnHandle = steering.turnStarted('a1', 't1', {
			provider: 'codex',
			readOnly: false,
			steer: run.steer,
		});
		const endedDone = run.completed.then((res) => {
			order.push('completed');
			turnHandle?.ended();
			return res;
		});

		await ready;
		const steerRes = await steering.steer('a1', 'q-coalesced');
		const completed = await endedDone;
		harness.exitChild({ exitCode: 0 });

		expect(completed.outcome).toBe('completed');
		expect(order).toEqual(['verdict:absorbed', 'completed']);
		expect(steerRes.outcome).toMatch(/^(delivered|settled)$/);
		expect(queue.items()).toEqual([]);
		expect(entries).toEqual([
			expect.objectContaining({
				source: 'user',
				text: 'deterministic coalesced steer',
				steered: true,
				steerState: 'absorbed',
			}),
		]);
	});

	it('leaves a delivered steer paused as unconfirmed (never dropped) when transport disconnects without echo or turn/completed', async () => {
		const harness = createControlledHarness();
		const verdicts: SteeringResultFrame[] = [];
		const entries: LogEntryRecord[] = [];
		let idSeq = 0;
		const queue = createExecutionQueue<SteerableItem>({
			start: async () => ({ done: new Promise<void>(() => undefined), interrupt: () => undefined }),
			onEvent: () => undefined,
		});
		const steering = createRuntimeSteering<SteerableItem>({
			queueOf: () => queue,
			toolTypeOf: () => 'codex',
			appendEntry: async (_agentId, _tabId, entry) => {
				entries.push(entry);
			},
			stampSteerState: async (_agentId, _tabId, entryId, steerState) => {
				const idx = entries.findIndex((entry) => entry.id === entryId);
				if (idx !== -1) entries[idx] = { ...entries[idx], steerState };
			},
			newId: () => `dc-${++idSeq}`,
			now: () => 10,
		});
		queue.submit({ id: 'run-1', tabId: 't1', text: 'first' });
		queue.submit({ id: 'q-dc', tabId: 't1', text: 'maybe received before ssh drop' });

		let turnReady!: () => void;
		const ready = new Promise<void>((r) => {
			turnReady = r;
		});

		harness.setOnClientMessage((msg) => {
			if (msg.method === 'initialize') {
				harness.emitLines([{ id: msg.id, result: { userAgent: 'codex-ctrl/1.0' } }]);
			} else if (msg.method === 'thread/start') {
				harness.emitLines([
					{ id: msg.id, result: { thread: { id: 't-dc' }, sandbox: { type: 'dangerFullAccess' } } },
				]);
			} else if (msg.method === 'turn/start') {
				harness.emitLines([
					{ id: msg.id, result: { turn: { id: 'turn-dc', status: 'inProgress' } } },
					{
						method: 'turn/started',
						params: { threadId: 't-dc', turn: { id: 'turn-dc', status: 'inProgress' } },
					},
				]);
				turnReady();
			} else if (msg.method === 'turn/steer') {
				// Reply delivered, then hold open (simulating SSH disconnect later with no echo/turn/completed).
				harness.emitLines([{ id: msg.id, result: { turnId: 'turn-dc' } }]);
			}
		});

		let turnHandle: ReturnType<typeof steering.turnStarted> | undefined;
		const run = startCodexAppServerTurnRaw(
			{ command: 'ssh', args: ['box', '/bin/bash', '-s'], cwd: tmpDir, env: {} },
			{
				sessionId: 'agent-1-ai-tab-1',
				invocation: DEFAULT_INVOCATION,
				prompt: 'Initial',
				fallback: makeFakeFallback(),
				startTurnImpl: harness.startTurnImpl,
			},
			{
				onSteeringVerdict: (verdict) => {
					verdicts.push(verdict);
					turnHandle?.verdict(verdict);
				},
			}
		);
		turnHandle = steering.turnStarted('a1', 't1', {
			provider: 'codex',
			readOnly: false,
			steer: run.steer,
		});
		const endedDone = run.completed.then((res) => {
			turnHandle?.ended();
			return res;
		});

		await ready;
		expect(await steering.steer('a1', 'q-dc')).toEqual({
			outcome: 'delivered',
			verdict: 'delivered',
		});

		// Simulate SSH disconnect (exit 255) with neither matching echo nor turn/completed.
		harness.exitChild({ exitCode: 255 });
		const completed = await endedDone;

		expect(completed.outcome).toBe('crashed');
		// Must NOT emit `dropped` on transport loss: Codex may already have taken the steer.
		expect(verdicts).toEqual([]);
		// Runtime must keep the message PAUSED in the queue as unconfirmed rather than runnable.
		expect(queue.items()).toEqual([
			expect.objectContaining({
				id: 'q-dc',
				text: 'maybe received before ssh drop',
				paused: true,
			}),
		]);
	});

	it('signals remote terminate when stdio-close watchdog force-closes after ssh exit (ControlMaster)', async () => {
		remoteSignals.length = 0;
		const harness = createControlledHarness();
		startCodexAppServerTurnRaw(
			{ command: 'ssh', args: ['box', '/bin/bash', '-s'], cwd: tmpDir, env: {} },
			{
				sessionId: 'agent-1-ai-tab-1',
				invocation: DEFAULT_INVOCATION,
				prompt: 'Remote prompt',
				stopGraceMs: 25,
				remote: {
					sshCommand: 'ssh',
					sshArgs: ['box', '/bin/bash', '-s'],
					pidFile: '/tmp/maestro-controlmaster.pid',
					sessionId: 'agent-1-ai-tab-1',
				},
				fallback: makeFakeFallback(),
				startTurnImpl: harness.startTurnImpl,
			}
		);

		// Emit `exit` WITHOUT `close` to simulate an SSH ControlMaster holding stdio open.
		harness.child.exitCode = 0;
		harness.childEmitter.emit('exit', 0, null);

		await vi.waitFor(() => {
			expect(remoteSignals).toContainEqual({
				pidFile: '/tmp/maestro-controlmaster.pid',
				mode: 'terminate',
			});
		});
		expect(harness.destroyedStreams).toEqual(expect.arrayContaining(['stdin', 'stdout', 'stderr']));
		harness.exitChild({ exitCode: 0 });
	});

	it('terminates the recorded remote agent when an SSH turn disconnects cleanly without turn/completed', async () => {
		const harness = createControlledHarness();
		harness.setOnClientMessage((msg) => {
			if (msg.method === 'initialize') {
				harness.emitLines([{ id: msg.id, result: { userAgent: 'codex-ctrl/1.0' } }]);
			} else if (msg.method === 'thread/start') {
				harness.emitLines([
					{
						id: msg.id,
						result: { thread: { id: 't-ssh' }, sandbox: { type: 'dangerFullAccess' } },
					},
				]);
			} else if (msg.method === 'turn/start') {
				harness.emitLines([
					{ id: msg.id, result: { turn: { id: 'turn-ssh', status: 'inProgress' } } },
					{
						method: 'turn/started',
						params: { threadId: 't-ssh', turn: { id: 'turn-ssh', status: 'inProgress' } },
					},
				]);
			}
		});

		const run = startCodexAppServerTurnRaw(
			{ command: 'ssh', args: ['box'], cwd: tmpDir, env: {} },
			{
				sessionId: 'agent-1-ai-tab-1',
				invocation: DEFAULT_INVOCATION,
				prompt: 'Hello',
				stopGraceMs: 5_000,
				remote: {
					sshCommand: 'ssh',
					sshArgs: ['box'],
					pidFile: '/tmp/maestro-ssh-drop.pid',
					sessionId: 'agent-1-ai-tab-1',
				},
				fallback: makeFakeFallback('should-not-run'),
				startTurnImpl: harness.startTurnImpl,
			}
		);

		await vi.waitFor(() => {
			expect(harness.sentMessages.some((m) => m.method === 'turn/start')).toBe(true);
		});

		// Local ssh exits with 255 and stdio closes cleanly (within watchdog grace),
		// so onForceClose never fires. Remote Codex must still be terminated before settling.
		harness.exitChild({ exitCode: 255 });
		const completed = await run.completed;
		expect(completed.outcome).toBe('crashed');
		expect(remoteSignals).toEqual([{ pidFile: '/tmp/maestro-ssh-drop.pid', mode: 'terminate' }]);
	});

	it('coalesces in-flight remote terminate, retries after failure, and suppresses after confirmation', async () => {
		const harness = createControlledHarness();
		harness.setOnClientMessage((msg) => {
			if (msg.method === 'initialize') {
				harness.emitLines([{ id: msg.id, result: { userAgent: 'codex-ctrl/1.0' } }]);
			} else if (msg.method === 'thread/start') {
				harness.emitLines([
					{
						id: msg.id,
						result: { thread: { id: 't-retry' }, sandbox: { type: 'dangerFullAccess' } },
					},
				]);
			} else if (msg.method === 'turn/start') {
				harness.emitLines([
					{ id: msg.id, result: { turn: { id: 'turn-retry', status: 'inProgress' } } },
					{
						method: 'turn/started',
						params: { threadId: 't-retry', turn: { id: 'turn-retry', status: 'inProgress' } },
					},
				]);
			}
		});

		const run = startCodexAppServerTurnRaw(
			{ command: 'ssh', args: ['box'], cwd: tmpDir, env: {} },
			{
				sessionId: 'agent-1-ai-tab-1',
				invocation: DEFAULT_INVOCATION,
				prompt: 'Hello',
				remote: {
					sshCommand: 'ssh',
					sshArgs: ['box'],
					pidFile: '/tmp/maestro-ssh-retry.pid',
					sessionId: 'agent-1-ai-tab-1',
				},
				fallback: makeFakeFallback('should-not-run'),
				startTurnImpl: harness.startTurnImpl,
			}
		);

		await vi.waitFor(() => {
			expect(harness.sentMessages.some((m) => m.method === 'turn/start')).toBe(true);
		});

		// First terminate starts remote cleanup; concurrent terminateNow coalesces while in flight.
		run.terminate();
		run.terminateNow();
		expect(remoteSignals).toHaveLength(1);
		expect(remoteSignalCallbacks[0]).toBeTypeOf('function');

		// First SSH cleanup fails (exit 255) -> subsequent terminateNow must retry.
		remoteSignalCallbacks[0]!(255);
		run.terminateNow();
		expect(remoteSignals).toHaveLength(2);
		expect(remoteSignalCallbacks[1]).toBeTypeOf('function');

		// Retry succeeds (exit 0) -> further terminateNow calls are suppressed.
		remoteSignalCallbacks[1]!(0);
		run.terminateNow();
		expect(remoteSignals).toHaveLength(2);

		harness.exitChild({ exitCode: 0 });
		await run.completed;
	});

	it('does not hang on transport loss when a second same-text steer arrives while the first claims the echo', async () => {
		const harness = createControlledHarness();
		const steerReplyQueue: Array<() => void> = [];
		const verdicts: SteeringResultFrame[] = [];
		harness.setOnClientMessage((msg) => {
			if (msg.method === 'initialize') {
				harness.emitLines([{ id: msg.id, result: { userAgent: 'codex-ctrl/1.0' } }]);
			} else if (msg.method === 'thread/start') {
				harness.emitLines([
					{
						id: msg.id,
						result: { thread: { id: 't-dup' }, sandbox: { type: 'dangerFullAccess' } },
					},
				]);
			} else if (msg.method === 'turn/start') {
				harness.emitLines([
					{ id: msg.id, result: { turn: { id: 'turn-dup', status: 'inProgress' } } },
					{
						method: 'turn/started',
						params: { threadId: 't-dup', turn: { id: 'turn-dup', status: 'inProgress' } },
					},
				]);
			} else if (msg.method === 'turn/steer') {
				steerReplyQueue.push(() => {
					harness.emitLines([{ id: msg.id, result: { turnId: 'turn-dup' } }]);
				});
			}
		});

		const run = startCodexAppServerTurnRaw(
			{ command: 'ssh', args: ['box'], cwd: tmpDir, env: {} },
			{
				sessionId: 'agent-1-ai-tab-1',
				invocation: DEFAULT_INVOCATION,
				prompt: 'Hello',
				fallback: makeFakeFallback('should-not-run'),
				startTurnImpl: harness.startTurnImpl,
			},
			{
				onSteeringVerdict: (v) => verdicts.push(v),
			}
		);

		await vi.waitFor(() => {
			expect(harness.sentMessages.some((m) => m.method === 'turn/start')).toBe(true);
		});

		// Steer A is delivered and stays subscribed waiting for its echo.
		const steerAPromise = run.steer('same pivot', 'st-dup-1');
		await vi.waitFor(() => expect(steerReplyQueue).toHaveLength(1));
		steerReplyQueue.shift()!();
		expect(await steerAPromise).toEqual({
			type: 'steering',
			id: 'st-dup-1',
			verdict: 'delivered',
		});

		// Steer B has the same text. While B's RPC is in flight, A's echo arrives and is
		// claimed by A's helper in steering.ts. B must NOT think it owns that echo.
		const steerBPromise = run.steer('same pivot', 'st-dup-2');
		await vi.waitFor(() => expect(steerReplyQueue).toHaveLength(1));
		harness.emitLines([
			{
				method: 'item/completed',
				params: {
					threadId: 't-dup',
					turnId: 'turn-dup',
					item: {
						id: 'u-shared-1',
						type: 'userMessage',
						content: [{ type: 'text', text: 'same pivot' }],
					},
				},
			},
		]);
		steerReplyQueue.shift()!();
		expect(await steerBPromise).toEqual({
			type: 'steering',
			id: 'st-dup-2',
			verdict: 'delivered',
		});

		// SSH disconnects before turn/completed: A already settled absorbed, B stays unconfirmed,
		// and completed MUST settle without hanging on a phantom deferred verdict for B.
		harness.exitChild({ exitCode: 255 });
		const completed = await run.completed;
		expect(completed.outcome).toBe('crashed');
		expect(verdicts).toEqual([{ type: 'steering', id: 'st-dup-1', verdict: 'absorbed' }]);
	});

	it('caps pre-commit held bytes: falls back in setup preserving stderr and fails without replay or committing held lines in starting', async () => {
		const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
		try {
			// Case 1: overflow during `setup` -> falls back to codex exec cleanly and preserves setup stderr in warning.
			const setupHarness = createControlledHarness();
			const setupFallback = vi.fn();
			const setupEvents: ParsedEvent[] = [];
			setupHarness.setOnClientMessage((msg) => {
				if (msg.method === 'initialize') {
					setupHarness.emitStderr('setup diagnostic before overflow\n');
					setupHarness.emitLines([{ id: msg.id, result: { userAgent: 'codex-ctrl/1.0' } }]);
				} else if (msg.method === 'thread/start') {
					setupHarness.emitLines([
						{
							id: msg.id,
							result: {
								thread: { id: 't-' + 'x'.repeat(300) },
								sandbox: { type: 'dangerFullAccess' },
							},
						},
					]);
				}
			});
			const setupRun = startCodexAppServerTurnRaw(
				{ command: 'codex', args: ['app-server'], cwd: tmpDir, env: {} },
				{
					sessionId: 'agent-1-ai-tab-1',
					invocation: DEFAULT_INVOCATION,
					prompt: 'Hello',
					heldLinesByteLimit: 128,
					fallback: makeFakeFallback('exec-after-overflow', setupFallback),
					startTurnImpl: setupHarness.startTurnImpl,
				},
				{ onEvent: (e) => setupEvents.push(e) }
			);
			const setupCompleted = await setupRun.completed;
			expect(setupFallback).toHaveBeenCalledTimes(1);
			expect(setupCompleted.answerText).toBe('exec-after-overflow');
			expect(setupEvents).toEqual([]);
			expect(warnSpy).toHaveBeenCalledWith(
				'Codex app-server setup failed; falling back to codex exec',
				'[CodexAppServerTurn]',
				expect.objectContaining({
					stderr: expect.stringContaining('setup diagnostic before overflow'),
				})
			);
			setupHarness.exitChild({ exitCode: 0 });

			// Case 2: overflow during `starting` (after turn/start sent) across several small lines that
			// each fit individually under the limit but exceed it in aggregate -> fails WITHOUT replay
			// and WITHOUT committing held lines.
			const startingHarness = createControlledHarness();
			const startingFallback = vi.fn();
			const startingEvents: ParsedEvent[] = [];
			startingHarness.setOnClientMessage((msg) => {
				if (msg.method === 'initialize') {
					startingHarness.emitLines([{ id: msg.id, result: { userAgent: 'codex-ctrl/1.0' } }]);
				} else if (msg.method === 'thread/start') {
					startingHarness.emitLines([
						{
							id: msg.id,
							result: { thread: { id: 't-ok' }, sandbox: { type: 'dangerFullAccess' } },
						},
					]);
				} else if (msg.method === 'turn/start') {
					// Emit several lines before turn/started or turn/start response commits the turn;
					// each translated line is ~90 bytes (< 220 limit) while their aggregate exceeds 220.
					startingHarness.emitLines([
						{
							method: 'item/completed',
							params: {
								threadId: 't-ok',
								item: { id: 'm-1', type: 'agentMessage', text: 'chunk-one-padding' },
							},
						},
						{
							method: 'item/completed',
							params: {
								threadId: 't-ok',
								item: { id: 'm-2', type: 'agentMessage', text: 'chunk-two-padding' },
							},
						},
						{
							method: 'item/completed',
							params: {
								threadId: 't-ok',
								item: { id: 'm-3', type: 'agentMessage', text: 'chunk-three-padding' },
							},
						},
					]);
				}
			});
			const startingRun = startCodexAppServerTurnRaw(
				{ command: 'codex', args: ['app-server'], cwd: tmpDir, env: {} },
				{
					sessionId: 'agent-1-ai-tab-1',
					invocation: DEFAULT_INVOCATION,
					prompt: 'Do not replay',
					heldLinesByteLimit: 220,
					fallback: makeFakeFallback('should-not-run', startingFallback),
					startTurnImpl: startingHarness.startTurnImpl,
				},
				{ onEvent: (e) => startingEvents.push(e) }
			);
			const startingCompleted = await startingRun.completed;
			expect(startingFallback).not.toHaveBeenCalled();
			expect(startingCompleted.outcome).toBe('crashed');
			expect(startingCompleted.error?.message).toContain('exceeded pre-commit output limit');
			expect(startingEvents).toEqual([]);
			startingHarness.exitChild({ exitCode: 1 });
		} finally {
			warnSpy.mockRestore();
		}
	});

	it('truncates huge provider RPC error messages in diagnostic warnings while preserving errorName and rpcCode', async () => {
		const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
		try {
			const harness = createControlledHarness();
			const hugeMessage = 'E'.repeat(2000);
			harness.setOnClientMessage((msg) => {
				if (msg.method === 'initialize') {
					harness.emitLines([{ id: msg.id, error: { code: -32042, message: hugeMessage } }]);
				}
			});
			const run = startCodexAppServerTurnRaw(
				{ command: 'codex', args: ['app-server'], cwd: tmpDir, env: {} },
				{
					sessionId: 'agent-1-ai-tab-1',
					invocation: DEFAULT_INVOCATION,
					prompt: 'Hello',
					fallback: makeFakeFallback('exec-fallback'),
					startTurnImpl: harness.startTurnImpl,
				}
			);
			const completed = await run.completed;
			expect(completed.answerText).toBe('exec-fallback');
			expect(warnSpy).toHaveBeenCalledWith(
				'Codex app-server setup failed; falling back to codex exec',
				'[CodexAppServerTurn]',
				expect.objectContaining({
					errorName: 'CodexRpcRequestError',
					rpcCode: -32042,
				})
			);
			const meta = warnSpy.mock.calls.find(
				(call) => call[0] === 'Codex app-server setup failed; falling back to codex exec'
			)?.[2] as { error?: string };
			expect(meta.error?.length).toBeLessThanOrEqual(503);
			expect(meta.error?.endsWith('...')).toBe(true);
			harness.exitChild({ exitCode: 0 });
		} finally {
			warnSpy.mockRestore();
		}
	});
});
