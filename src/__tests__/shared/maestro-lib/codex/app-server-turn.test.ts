/**
 * Unit tests for `startCodexAppServerTurn` (src/shared/maestro-lib/codex/app-server-turn.ts).
 *
 * Exercises the headless Codex app-server turn driver against a real Node child process
 * speaking newline-delimited JSON-RPC 2.0 on stdio, verifying handshake, resume, reasoning,
 * usage, live in-turn steering, stop/abort, server-request policy, SSH stdin launch, and
 * automatic `codex exec` fallback boundaries.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const remoteSignals = vi.hoisted(() => [] as Array<{ pidFile: string; mode: string }>);
vi.mock('../../../../shared/maestro-lib/control/ssh-remote-signal', async (importOriginal) => ({
	...(await importOriginal<
		typeof import('../../../../shared/maestro-lib/control/ssh-remote-signal')
	>()),
	signalRemoteAgent: (target: { pidFile: string }, mode: string) => {
		remoteSignals.push({ pidFile: target.pidFile, mode });
		return true;
	},
}));

import type { SteeringResultFrame } from '../../../../shared/chatSteering';
import {
	startCodexAppServerTurn,
	type CodexAppServerFallbackTurn,
} from '../../../../shared/maestro-lib/codex/app-server-turn';
import type { CodexAppServerInvocation } from '../../../../shared/maestro-lib/codex/invocation';
import type { ParsedEvent } from '../../../../shared/maestro-lib/parsers/agent-output-parser';
import type { CompletedTurn } from '../../../../shared/maestro-lib/run/run-to-completion';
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

process.stdin.setEncoding('utf8');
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
				send({
					method: 'item/completed',
					params: {
						threadId,
						turnId,
						item: { id: 'm1', type: 'agentMessage', text: 'Partial before silent exit' },
					},
				});
			}
			process.exit(0);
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
			const poll = setInterval(() => {
				if (fs.existsSync(releaseFile)) {
					clearInterval(poll);
					finishAfterSteer();
				}
			}, 5);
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

describe('startCodexAppServerTurn', () => {
	beforeAll(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-codex-app-server-turn-'));
		scriptPath = path.join(tmpDir, 'fake-codex-app-server.cjs');
		fs.writeFileSync(scriptPath, FAKE_SERVER_SCRIPT, 'utf8');
	});

	afterAll(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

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
		expect(completed.usage).toMatchObject({ inputTokens: 120, outputTokens: 40 });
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
	});

	it('resumes an existing thread with excludeTurns: true and honors an explicit summary override', async () => {
		const logFile = path.join(tmpDir, `log-${++seq}.jsonl`);
		const run = startCodexAppServerTurn(serverSpec('plain', logFile), {
			sessionId: 'agent-1-ai-tab-1',
			invocation: { ...DEFAULT_INVOCATION, resumeId: 'thread-prev', summary: 'concise' },
			prompt: 'Continue',
			fallback: makeFakeFallback(),
		});

		const completed = await run.completed;
		expect(completed.outcome).toBe('completed');
		expect(completed.sessionId).toBe('thread-prev');

		const sent = readLog(logFile);
		const resume = sent.find((m) => m.method === 'thread/resume');
		expect(resume?.params).toMatchObject({ threadId: 'thread-prev', excludeTurns: true });
		const turnStart = sent.find((m) => m.method === 'turn/start');
		expect(turnStart?.params).toMatchObject({ summary: 'concise' });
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

		const run = startCodexAppServerTurn(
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
		);

		await ready;
		const immediate = await run.steer('late nudge', 'steer-drop');
		expect(immediate.verdict).toBe('delivered');
		// Hold item/completed and turn/completed until the parent has handled the steer reply.
		fs.writeFileSync(releaseFile, '1', 'utf8');
		await run.completed.then(() => order.push('completed'));
		expect(order).toEqual(['verdict:dropped', 'completed']);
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
		['with no answer', {}],
		['after partial text', { FAKE_CODEX_PARTIAL: '1' }],
	])(
		'reports crashed (missing-terminal) and does NOT replay when app-server exits 0 after turn/start without turn/completed (%s)',
		async (_label, extraEnv) => {
			const logFile = path.join(tmpDir, `log-${++seq}.jsonl`);
			const fallbackCalled = vi.fn();

			const run = startCodexAppServerTurn(serverSpec('exit-zero-no-terminal', logFile, extraEnv), {
				sessionId: 'agent-1-ai-tab-1',
				invocation: DEFAULT_INVOCATION,
				prompt: 'Do not report as completed',
				fallback: makeFakeFallback('should-not-run', fallbackCalled),
			});

			const completed = await run.completed;
			expect(fallbackCalled).not.toHaveBeenCalled();
			expect(completed.outcome).toBe('crashed');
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
});
