import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
	startCrossAgentRequest,
	cancelCrossAgentRequestsForSource,
	CROSS_AGENT_SESSION_PREFIX,
	buildCrossAgentPrompt,
	serializeTranscript,
	getCrossAgentConsultParties,
	type CrossAgentTargetSession,
} from '../../main/cross-agent/cross-agent-router';
import type {
	CrossAgentRequest,
	CrossAgentResponseChunk,
	CrossAgentTranscriptEntry,
} from '../../shared/crossAgentTypes';
import {
	CONSULT_BUDGET_FILE,
	readConsultBudgetSpent,
	spendConsultBudget,
} from '../../main/peer-consults/consult-budget';
import { describeConsultBudgetRefusal, isConsultChainId } from '../../shared/consultBudget';
import { spawnGroupChatAgent } from '../../main/group-chat/spawnGroupChatAgent';
import { extractTextFromStreamJson } from '../../main/group-chat/output-parser';
import { buildMaestroSystemPromptForSession } from '../../main/utils/maestro-system-prompt';
import { getAgentDefinition } from '../../main/agents/definitions';
import { isOpencodeReadOnlyConfig } from '../../shared/opencodePermissions';

/**
 * The desktop's binding of the consult service: the dispatch rules themselves (prompt, budgets,
 * completion, Stop) are tested over a fake runner in
 * `src/shared/maestro-lib/agents/__tests__/consult.test.ts`. What is left to prove here is what is
 * the desktop's own: the `ProcessManager` listeners the runner attaches, that they are filtered to
 * the consult's process id, and that every one of them is removed again.
 */

// The spawn collaborator is mocked so these tests exercise the listener lifecycle rather than the
// agent CLI. The parser is an identity fn: the buffer IS the answer.
vi.mock('../../main/group-chat/spawnGroupChatAgent', () => ({
	spawnGroupChatAgent: vi.fn(async () => ({ pid: 123, success: true })),
}));
// The consulted agent's Maestro system prompt is built from the persisted
// stores; stub the builder so the dispatch tests can assert it is threaded.
vi.mock('../../main/utils/maestro-system-prompt', () => ({
	buildMaestroSystemPromptForSession: vi.fn(async (id: string) => `SYSTEM PROMPT FOR ${id}`),
}));
vi.mock('../../main/group-chat/output-parser', () => ({
	extractTextFromStreamJson: vi.fn((raw: string) => raw),
}));

const IDLE_MS = 10 * 60 * 1000;
const HARD_MS = 30 * 60 * 1000;
const LISTENED = [
	'data',
	'thinking-chunk',
	'tool-execution',
	'usage',
	'exit',
	'session-id',
	'agent-error',
];

function request(overrides: Partial<CrossAgentRequest> = {}): CrossAgentRequest {
	return {
		requestId: 'r1',
		sourceSessionId: 'src',
		sourceTabId: 'tab',
		targetSessionId: 'tgt',
		userPrompt: 'What is your take?',
		transcript: [],
		strategy: { kind: 'full' },
		createdAt: 0,
		...overrides,
	};
}

/** Minimal ProcessManager stand-in: the runner only uses on/off/kill. */
class FakeProcessManager extends EventEmitter {
	kill = vi.fn();
}

const targetSession = (): CrossAgentTargetSession => ({
	id: 'tgt',
	name: 'Maestro Marketing',
	toolType: 'claude-code',
	cwd: '/proj',
});

/**
 * The consult budget counter for the test in progress. ALWAYS a temp directory:
 * `MAESTRO_USER_DATA` is set in an agent's shell, so the router's default would
 * be the live one.
 */
let budgetDir = '';
beforeEach(() => {
	budgetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-router-budget-'));
});
afterEach(() => {
	fs.rmSync(budgetDir, { recursive: true, force: true });
});

function harness(
	overrides: {
		sshStore?: unknown;
		getTargetSession?: () => CrossAgentTargetSession | null;
		writable?: boolean;
		maxConsultationsPerTurn?: number;
		request?: Partial<CrossAgentRequest>;
		agent?: Record<string, unknown>;
		target?: Partial<CrossAgentTargetSession>;
	} = {}
) {
	const definition = getAgentDefinition(overrides.target?.toolType ?? 'claude-code')!;
	const processManager = new FakeProcessManager();
	const chunks: CrossAgentResponseChunk[] = [];
	const dispatch = (fields: Partial<CrossAgentRequest> = {}) =>
		startCrossAgentRequest(request({ ...overrides.request, ...fields }), {
			processManager: processManager as never,
			agentDetector: {
				getAgent: async () => ({
					id: 'claude-code',
					name: 'Claude Code',
					command: 'claude',
					path: 'claude',
					args: [],
					available: true,
					fullAccessArgs: ['--dangerously-skip-permissions'],
					readOnlyArgs: definition.readOnlyArgs,
					resumeArgs: definition.resumeArgs,
					defaultEnvVars: definition.defaultEnvVars,
					readOnlyEnvOverrides: definition.readOnlyEnvOverrides,
					readOnlyCliEnforced: true,
					...overrides.agent,
				}),
			} as never,
			sshStore: (overrides.sshStore ?? null) as never,
			getTargetSession:
				overrides.getTargetSession ?? (() => ({ ...targetSession(), ...overrides.target })),
			writable: overrides.writable,
			maxConsultationsPerTurn: overrides.maxConsultationsPerTurn ?? 25,
			consultBudgetStore: { dataDir: budgetDir },
			onChunk: (c) => chunks.push(c),
		});
	// The runner keys its listeners on `cross-agent-<requestId>`; request() uses 'r1'.
	const sid = `${CROSS_AGENT_SESSION_PREFIX}r1`;
	return {
		processManager,
		chunks,
		dispatch,
		emitData: (text: string) => processManager.emit('data', sid, text),
		emitExit: (code: number) => processManager.emit('exit', sid, code),
		emitThinking: () => processManager.emit('thinking-chunk', sid, 'reasoning...'),
		emitTool: () => processManager.emit('tool-execution', sid, { name: 'Read' }),
		emitUsage: () => processManager.emit('usage', sid, { inputTokens: 1 }),
		emitSession: (id: string) => processManager.emit('session-id', sid, id),
	};
}

describe('the desktop consult runner', () => {
	it.each(['exit', 'stop'] as const)(
		'parses %s output with the captured launch provider',
		async (end) => {
			const { dispatch, emitData, emitExit } = harness({
				request: { targetProvider: 'codex' },
				agent: { id: 'codex' },
			});
			await dispatch();
			emitData('captured output');
			if (end === 'exit') emitExit(0);
			else cancelCrossAgentRequestsForSource('src');
			expect(extractTextFromStreamJson).toHaveBeenCalledWith('captured output', 'codex');
		}
	);
	beforeEach(() => {
		vi.useFakeTimers();
		vi.mocked(spawnGroupChatAgent).mockResolvedValue({ pid: 123, success: true });
	});
	afterEach(() => {
		cancelCrossAgentRequestsForSource('src');
		vi.useRealTimers();
		vi.clearAllMocks();
	});

	it('exports the prompt builders the renderer and tests still import from here', () => {
		expect(serializeTranscript([{ source: 'user', text: 'Hi' }])).toBe('**User:** Hi');
		expect(buildCrossAgentPrompt(request())).toContain('There is no prior conversation to read');
	});

	// `maestro-cli ask` spends in the CLI and sends the place the consulted agent
	// takes. The router's part is to state it in the consult's environment, so a
	// `maestro-cli ask` or `dispatch` the consulted agent runs spends the same chain.
	it('states an admitted consult chain in the environment, over the agent env vars', async () => {
		const { dispatch } = harness({
			getTargetSession: () => ({ ...targetSession(), customEnvVars: { FOO: 'bar' } }),
			request: { consultChain: { chainId: 'chain-a', depth: 2 } },
		});
		await dispatch();

		const config = vi.mocked(spawnGroupChatAgent).mock.calls[0][0];
		expect(config.customEnvVars).toMatchObject({
			FOO: 'bar',
			MAESTRO_CONSULT_CHAIN: 'chain-a',
			MAESTRO_CONSULT_DEPTH: '2',
		});
	});

	it('does not charge a consult that was admitted before it arrived', async () => {
		const { dispatch } = harness({
			request: {
				consultChain: { chainId: 'chain-a', depth: 2 },
				sourceConsultChain: { chainId: 'chain-a', depth: 1 },
			},
		});
		await dispatch();

		expect(spawnGroupChatAgent).toHaveBeenCalledTimes(1);
		expect(readConsultBudgetSpent('chain-a', { dataDir: budgetDir })).toBe(0);
	});

	describe('the consult budget of an @mention', () => {
		const spawnedEnv = () => vi.mocked(spawnGroupChatAgent).mock.calls[0][0].customEnvVars!;
		const counterFile = () => path.join(budgetDir, CONSULT_BUDGET_FILE);

		// The asymmetry the router states in its own comment: the user's mention is
		// the user's message, so it is free and roots a chain; an agent's is a spend.
		it('lets a mention the user typed through free, as the root of a new chain', async () => {
			const { dispatch } = harness({
				getTargetSession: () => ({ ...targetSession(), customEnvVars: { FOO: 'bar' } }),
			});
			await dispatch();

			expect(spawnedEnv()).toMatchObject({ FOO: 'bar', MAESTRO_CONSULT_DEPTH: '0' });
			expect(isConsultChainId(spawnedEnv().MAESTRO_CONSULT_CHAIN)).toBe(true);
			// Nothing was spent, so the counter was never written.
			expect(fs.existsSync(counterFile())).toBe(false);
		});

		it('lets a mention the user typed through even at a budget of 0', async () => {
			const { dispatch, chunks } = harness({ maxConsultationsPerTurn: 0 });
			await dispatch();

			expect(spawnGroupChatAgent).toHaveBeenCalledTimes(1);
			expect(chunks).toEqual([]);
		});

		it('roots a separate chain for each mention the user typed', async () => {
			await harness().dispatch();
			await harness().dispatch();

			const [first, second] = vi
				.mocked(spawnGroupChatAgent)
				.mock.calls.map(([config]) => config.customEnvVars!.MAESTRO_CONSULT_CHAIN);
			expect(first).not.toBe(second);
		});

		it('spends one from the chain of a mention an agent made, one hop further down', async () => {
			spendConsultBudget('chain-a', 25, { dataDir: budgetDir });
			const { dispatch } = harness({
				request: { sourceConsultChain: { chainId: 'chain-a', depth: 1 } },
			});
			await dispatch();

			expect(spawnedEnv()).toMatchObject({
				MAESTRO_CONSULT_CHAIN: 'chain-a',
				MAESTRO_CONSULT_DEPTH: '2',
			});
			expect(readConsultBudgetSpent('chain-a', { dataDir: budgetDir })).toBe(2);
		});

		// The prompt builder is told the chain the consult was just placed in, so
		// the consulted agent reads what is left of the budget it now shares.
		it('builds the consulted agent its prompt with the chain it was placed in', async () => {
			spendConsultBudget('chain-a', 25, { dataDir: budgetDir });
			const { dispatch } = harness({
				request: { sourceConsultChain: { chainId: 'chain-a', depth: 1 } },
			});
			await dispatch();

			expect(buildMaestroSystemPromptForSession).toHaveBeenCalledWith('tgt', {
				activeTabId: undefined,
				provider: 'claude-code',
				consultChain: { chainId: 'chain-a', depth: 2 },
				consultBudgetStore: { dataDir: budgetDir },
			});
		});

		it('builds the prompt of a consult admitted in the CLI with the chain it carries', async () => {
			const { dispatch } = harness({
				request: { consultChain: { chainId: 'chain-b', depth: 3 } },
			});
			await dispatch();

			expect(vi.mocked(buildMaestroSystemPromptForSession).mock.calls[0][1]).toMatchObject({
				consultChain: { chainId: 'chain-b', depth: 3 },
			});
		});

		it('refuses an agent mention once the chain has spent its budget', async () => {
			spendConsultBudget('chain-a', 2, { dataDir: budgetDir });
			spendConsultBudget('chain-a', 2, { dataDir: budgetDir });
			const { dispatch, chunks, processManager } = harness({
				maxConsultationsPerTurn: 2,
				request: { sourceConsultChain: { chainId: 'chain-a', depth: 1 } },
			});
			await dispatch();

			expect(spawnGroupChatAgent).not.toHaveBeenCalled();
			// The same wording every CLI verb prints: the budget, the spend, the setting.
			const refusal = describeConsultBudgetRefusal({ spent: 2, limit: 2 });
			expect(chunks).toEqual([
				expect.objectContaining({ done: true, chunk: '', error: refusal.message }),
			]);
			expect(refusal.message).toContain('maxConsultationsPerTurn');
			// A refusal does not count, and leaves nothing behind to Stop or to leak.
			expect(readConsultBudgetSpent('chain-a', { dataDir: budgetDir })).toBe(2);
			expect(getCrossAgentConsultParties('r1')).toBeNull();
			expect(processManager.listenerCount('exit')).toBe(0);
			expect(processManager.listenerCount('data')).toBe(0);
		});

		it('refuses every agent mention at a budget of 0', async () => {
			const { dispatch, chunks } = harness({
				maxConsultationsPerTurn: 0,
				request: { sourceConsultChain: { chainId: 'chain-a', depth: 0 } },
			});
			await dispatch();

			expect(spawnGroupChatAgent).not.toHaveBeenCalled();
			expect(chunks[0].error).toBe(describeConsultBudgetRefusal({ spent: 0, limit: 0 }).message);
		});

		it('fails closed, and says why, when the counter cannot be read', async () => {
			fs.writeFileSync(counterFile(), '{ not json');
			const { dispatch, chunks } = harness({
				request: { sourceConsultChain: { chainId: 'chain-a', depth: 1 } },
			});
			await dispatch();

			expect(spawnGroupChatAgent).not.toHaveBeenCalled();
			expect(chunks[0].error).toContain('Consultation budget unavailable');
			expect(chunks[0].error).toContain(counterFile());
			// The damaged file is left as it is: resetting it would hand out a fresh budget.
			expect(fs.readFileSync(counterFile(), 'utf-8')).toBe('{ not json');
		});

		it('spends nothing for a mention that was never going to start', async () => {
			const { dispatch, chunks } = harness({
				getTargetSession: () => null,
				request: { sourceConsultChain: { chainId: 'chain-a', depth: 1 } },
			});
			await dispatch();

			expect(chunks[0].error).toContain('Target agent not found');
			expect(readConsultBudgetSpent('chain-a', { dataDir: budgetDir })).toBe(0);
		});
	});

	it('spawns a read-only consult with the shell tools off', async () => {
		await harness().dispatch();

		const config = vi.mocked(spawnGroupChatAgent).mock.calls[0][0];
		expect(config.readOnlyMode).toBe(true);
		expect(config.args).toEqual(
			expect.arrayContaining(['--permission-mode', 'plan', '--disallowedTools=Bash'])
		);
	});

	it.each([
		['read-only consult', false, 'plan'],
		['writable delegation', true, 'build'],
	])('runs a %s to an OpenCode target on the right agent', async (_label, writable, agentName) => {
		const { dispatch } = harness({
			writable,
			agent: { ...getAgentDefinition('opencode'), path: 'opencode' },
			target: {
				toolType: 'opencode',
				customArgs: '--agent build',
				customEnvVars: { OPENCODE_CONFIG_CONTENT: '{"permission":"allow"}' },
			},
		});
		await dispatch();

		const config = vi.mocked(spawnGroupChatAgent).mock.calls[0][0];
		const agents = config.args.filter((_arg, i) => config.args[i - 1] === '--agent');
		expect(agents).toEqual([agentName]);
		expect(isOpencodeReadOnlyConfig(config.customEnvVars?.OPENCODE_CONFIG_CONTENT)).toBe(!writable);
	});

	it('hands the consulted agent its own Maestro system prompt (fresh session)', async () => {
		const { dispatch } = harness();
		await dispatch();

		expect(buildMaestroSystemPromptForSession).toHaveBeenCalledWith('tgt', expect.anything());
		const config = vi.mocked(spawnGroupChatAgent).mock.calls[0][0];
		expect(config.appendSystemPrompt).toBe('SYSTEM PROMPT FOR tgt');
		expect(config.isResume).toBe(false);
	});

	it('marks a consult that resumes the pairing session as a resume', async () => {
		const { dispatch } = harness({
			request: { resumeAgentSessionId: 'prov-1' },
			agent: { resumeArgs: (id: string) => ['--resume', id] },
		});
		await dispatch();

		const config = vi.mocked(spawnGroupChatAgent).mock.calls[0][0];
		expect(config.isResume).toBe(true);
		expect(config.appendSystemPrompt).toBe('SYSTEM PROMPT FOR tgt');
	});

	it('does not treat a resume id as a resume when the agent cannot resume', async () => {
		const { dispatch } = harness({
			request: { resumeAgentSessionId: 'prov-1' },
			agent: { resumeArgs: undefined },
		});
		await dispatch();

		const config = vi.mocked(spawnGroupChatAgent).mock.calls[0][0];
		expect(config.isResume).toBe(false);
	});

	it('already lists the consult at the moment its process is spawned', async () => {
		// A process listener asks while the spawn is still on the stack.
		let atSpawn: ReturnType<typeof getCrossAgentConsultParties> = null;
		vi.mocked(spawnGroupChatAgent).mockImplementationOnce(async () => {
			atSpawn = getCrossAgentConsultParties('r1');
			return { pid: 123, success: true };
		});

		await harness().dispatch();

		expect(atSpawn).toEqual({ sourceSessionId: 'src', targetSessionId: 'tgt' });
	});

	it('says who asks and who answers while a consult is in flight, and nothing once it settled', async () => {
		const { dispatch, emitExit } = harness();
		expect(getCrossAgentConsultParties('r1')).toBeNull();

		await dispatch();
		expect(getCrossAgentConsultParties('r1')).toEqual({
			sourceSessionId: 'src',
			targetSessionId: 'tgt',
		});

		emitExit(0);
		expect(getCrossAgentConsultParties('r1')).toBeNull();
	});

	it('spawns through the group chat spawn helper over this process manager and SSH store', async () => {
		const sshStore = { getSshRemotes: () => [] };
		const { dispatch, processManager } = harness({ sshStore });
		await dispatch();

		const config = vi.mocked(spawnGroupChatAgent).mock.calls[0][0];
		expect(config).toMatchObject({
			sessionId: 'cross-agent-r1',
			agentId: 'claude-code',
			cwd: '/proj',
			readOnlyMode: true,
		});
		expect(config.processManager).toBe(processManager);
		expect(config.sshStore).toBe(sshStore);
	});

	it('buffers the stream and delivers it, with the session id, when the process exits', async () => {
		const { chunks, dispatch, emitData, emitSession, emitExit } = harness();
		await dispatch();

		emitData('the ');
		emitData('answer');
		emitSession('prov-sess-1');
		emitExit(0);

		expect(chunks).toHaveLength(1);
		expect(chunks[0]).toMatchObject({
			chunk: 'the answer',
			done: true,
			targetAgentSessionId: 'prov-sess-1',
		});
	});

	it('attaches every listener before the spawn so no early event is missed', async () => {
		const { dispatch, processManager } = harness();
		vi.mocked(spawnGroupChatAgent).mockImplementationOnce(async () => {
			for (const evt of LISTENED) expect(processManager.listenerCount(evt)).toBeGreaterThan(0);
			return { pid: 1, success: true };
		});
		await dispatch();
		expect.assertions(LISTENED.length);
	});

	it.each([
		['thinking', 'emitThinking'],
		['a tool call', 'emitTool'],
		['a usage report', 'emitUsage'],
	] as const)('treats %s as proof of life, though it carries no data', async (_label, emit) => {
		// A `--print` stream-json consult emits `data` ONLY at the terminal result; intermediate
		// progress goes to these events. Arming the silence budget on `data` alone made it a hard
		// deadline that killed agents which were working perfectly.
		const h = harness();
		await h.dispatch();

		for (let elapsed = 0; elapsed < HARD_MS - IDLE_MS; elapsed += IDLE_MS - 60_000) {
			vi.advanceTimersByTime(IDLE_MS - 60_000);
			h[emit]();
		}

		expect(h.chunks).toHaveLength(0);
	});

	it('ignores events belonging to a different session', async () => {
		// The ProcessManager emitter is shared app-wide; another agent's activity must not keep a
		// genuinely wedged consult alive forever, and its output must not leak into this answer.
		const { chunks, dispatch, processManager, emitExit } = harness();
		await dispatch();

		processManager.emit('data', 'some-other-session', 'not ours');
		vi.advanceTimersByTime(IDLE_MS - 60_000);
		processManager.emit('thinking-chunk', 'some-other-session', 'not ours');
		processManager.emit('exit', 'some-other-session', 0);
		vi.advanceTimersByTime(60_000);

		expect(chunks).toHaveLength(1);
		expect(chunks[0].error).toContain('went silent');
		expect(chunks[0].chunk).toBe('');
		emitExit(0);
		expect(chunks).toHaveLength(1);
	});

	it('removes every listener once the consult ends', async () => {
		// These attach to the shared ProcessManager; leaking one per consult would accumulate for the
		// life of the app.
		const { dispatch, emitExit, processManager } = harness();
		await dispatch();
		expect(LISTENED.every((evt) => processManager.listenerCount(evt) > 0)).toBe(true);

		emitExit(0);

		for (const evt of LISTENED) expect(processManager.listenerCount(evt)).toBe(0);
	});

	// Only an older maestro-p (an SSH remote) still exits 7: current maestro-p
	// always answers claude's folder-trust prompt "Yes".
	it('names the untrusted folder when maestro-p exits 7, not "no visible output"', async () => {
		const { chunks, dispatch, emitExit } = harness();
		await dispatch();

		emitExit(7);

		expect(chunks[0].error).toContain('has not trusted the folder /proj');
		expect(chunks[0].error).not.toContain('no visible output');
	});

	it('keeps the generic message for exit 7 from a non-Claude target', async () => {
		const { chunks, dispatch, emitExit } = harness({ target: { toolType: 'codex' } });
		await dispatch();

		emitExit(7);

		expect(chunks[0].error).toContain('produced no visible output (exit code 7)');
	});

	describe('resuming a consult session the provider no longer has (#2487)', () => {
		const resumed = () => {
			const h = harness({ request: { resumeAgentSessionId: 'dead-session' } });
			const emit = (event: string, payload: unknown) =>
				h.processManager.emit(event, 'cross-agent-r1', payload);
			// maestro-p's order: an init naming the dead id, the error, then exit 9.
			const failResume = async () => {
				emit('session-id', 'dead-session');
				emit('agent-error', { type: 'session_not_found' });
				h.emitExit(9);
				// The fresh start awaits the system prompt again before it spawns.
				await vi.advanceTimersByTimeAsync(0);
			};
			return { ...h, emit, failResume };
		};
		const spawnArgs = (call: number) => vi.mocked(spawnGroupChatAgent).mock.calls[call][0].args;

		it('answers from a fresh session and hands back its id', async () => {
			const { chunks, dispatch, emit, emitData, emitExit, failResume } = resumed();
			await dispatch();
			expect(spawnArgs(0)).toEqual(expect.arrayContaining(['--resume', 'dead-session']));

			await failResume();
			expect(chunks).toHaveLength(0);
			expect(spawnGroupChatAgent).toHaveBeenCalledTimes(2);
			expect(spawnArgs(1)).not.toContain('--resume');

			emit('session-id', 'fresh-session');
			emitData('the answer');
			emitExit(0);

			expect(chunks).toHaveLength(1);
			expect(chunks[0]).toMatchObject({
				chunk: 'the answer',
				done: true,
				targetAgentSessionId: 'fresh-session',
			});
			expect(chunks[0].error).toBeUndefined();
		});

		it('retries once, then reports the failure', async () => {
			const { chunks, dispatch, failResume } = resumed();
			await dispatch();

			await failResume();
			await failResume();

			expect(spawnGroupChatAgent).toHaveBeenCalledTimes(2);
			expect(chunks).toHaveLength(1);
			expect(chunks[0].error).toContain('exit code 9');
			expect(chunks[0].targetAgentSessionId).toBeUndefined();
		});

		it('does not repeat work the target already started, and names the lost session', async () => {
			const { chunks, dispatch, emitTool, failResume } = resumed();
			await dispatch();

			emitTool();
			await failResume();

			expect(spawnGroupChatAgent).toHaveBeenCalledTimes(1);
			expect(chunks[0].error).toContain('transcript no longer exists');
		});

		it('keeps naming the lost session when the fresh retry also fails', async () => {
			const { chunks, dispatch, emitExit, failResume } = resumed();
			await dispatch();

			await failResume();
			emitExit(1);

			expect(spawnGroupChatAgent).toHaveBeenCalledTimes(2);
			expect(chunks).toHaveLength(1);
			expect(chunks[0].error).toContain('transcript no longer exists');
			expect(chunks[0].error).toContain('exit code 1');
		});

		it('does not retry a resume that failed for another reason', async () => {
			const { chunks, dispatch, emit, emitExit } = resumed();
			await dispatch();

			emit('agent-error', { type: 'rate_limited' });
			emitExit(1);

			expect(spawnGroupChatAgent).toHaveBeenCalledTimes(1);
			expect(chunks).toHaveLength(1);
		});

		it('kills the fresh process when Stop lands while it is spawning', async () => {
			const { chunks, dispatch, failResume, processManager } = resumed();
			await dispatch();

			let spawned!: (result: { pid: number; success: boolean }) => void;
			vi.mocked(spawnGroupChatAgent).mockReturnValueOnce(
				new Promise((resolve) => {
					spawned = resolve;
				})
			);
			await failResume();
			cancelCrossAgentRequestsForSource('src');
			processManager.kill.mockClear();
			spawned({ pid: 124, success: true });
			await vi.advanceTimersByTimeAsync(0);

			expect(processManager.kill).toHaveBeenCalledWith('cross-agent-r1');
			expect(chunks).toHaveLength(1);
			expect(chunks[0].canceled).toBe(true);
		});
	});

	it('kills the process and flushes the partial output once it goes silent', async () => {
		const { chunks, dispatch, emitData, processManager } = harness();
		await dispatch();

		emitData('half an answer');
		vi.advanceTimersByTime(IDLE_MS);

		expect(processManager.kill).toHaveBeenCalledWith('cross-agent-r1');
		expect(chunks).toHaveLength(1);
		expect(chunks[0].chunk).toBe('half an answer');
		expect(chunks[0].error).toContain('went silent');
		for (const evt of LISTENED) expect(processManager.listenerCount(evt)).toBe(0);
	});

	it('removes every listener, and kills nothing, when the spawner refuses', async () => {
		vi.mocked(spawnGroupChatAgent).mockResolvedValue({ pid: -1, success: false });
		const { chunks, dispatch, processManager } = harness();
		await dispatch();

		expect(chunks).toHaveLength(1);
		expect(chunks[0].error).toContain('could not be started');
		for (const evt of LISTENED) expect(processManager.listenerCount(evt)).toBe(0);
		expect(processManager.kill).not.toHaveBeenCalled();
	});

	it('removes every listener when the spawner throws', async () => {
		vi.mocked(spawnGroupChatAgent).mockRejectedValue(new Error('spawn exploded'));
		const { chunks, dispatch, processManager } = harness();
		await dispatch();

		expect(chunks).toHaveLength(1);
		expect(chunks[0].error).toBe('spawn exploded');
		for (const evt of LISTENED) expect(processManager.listenerCount(evt)).toBe(0);
	});
});

/**
 * Stop is an AGENT-level action, and a `@mention` fans one turn out across an ephemeral
 * `cross-agent-*` process per consulted target. The handler reaches them through the shim.
 */
describe('cancelCrossAgentRequestsForSource', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.mocked(spawnGroupChatAgent).mockResolvedValue({ pid: 123, success: true });
	});
	afterEach(() => {
		cancelCrossAgentRequestsForSource('src');
		vi.useRealTimers();
		vi.clearAllMocks();
	});

	it('kills a running consult and settles it as canceled, keeping what it had said', async () => {
		const { chunks, dispatch, processManager, emitData } = harness();
		await dispatch();
		emitData('half an answer');

		expect(cancelCrossAgentRequestsForSource('src')).toBe(1);

		expect(processManager.kill).toHaveBeenCalledWith('cross-agent-r1');
		expect(chunks).toHaveLength(1);
		expect(chunks[0]).toMatchObject({ done: true, canceled: true, chunk: 'half an answer' });
		expect(chunks[0].error).toBeUndefined();
		for (const evt of LISTENED) expect(processManager.listenerCount(evt)).toBe(0);
	});

	it('sees consults started by separate calls, since one service serves the whole app', async () => {
		const first = harness();
		await first.dispatch();

		expect(cancelCrossAgentRequestsForSource('src')).toBe(1);
		expect(cancelCrossAgentRequestsForSource('src')).toBe(0);
	});

	it('leaves consults belonging to another source agent alone', async () => {
		const { chunks, dispatch, processManager } = harness();
		await dispatch();

		expect(cancelCrossAgentRequestsForSource('some-other-agent')).toBe(0);
		expect(processManager.kill).not.toHaveBeenCalled();
		expect(chunks).toHaveLength(0);
	});

	it('kills a process that finished spawning after the Stop that ended it', async () => {
		const { chunks, dispatch, processManager } = harness();
		let releaseSpawn: () => void = () => {};
		vi.mocked(spawnGroupChatAgent).mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					releaseSpawn = () => resolve({ pid: 123, success: true });
				})
		);

		const pending = dispatch();
		await vi.waitFor(() => expect(spawnGroupChatAgent).toHaveBeenCalled());
		expect(cancelCrossAgentRequestsForSource('src')).toBe(1);
		processManager.kill.mockClear();

		releaseSpawn();
		await pending;

		expect(processManager.kill).toHaveBeenCalledWith('cross-agent-r1');
		expect(chunks).toHaveLength(1);
		expect(chunks[0].canceled).toBe(true);
	});
});

describe('consults that share a consult tab', () => {
	const spawned = () =>
		vi.mocked(spawnGroupChatAgent).mock.calls.map(([config]) => ({
			id: config.sessionId.replace('cross-agent-', ''),
			resume: config.args.includes('--resume')
				? config.args[config.args.indexOf('--resume') + 1]
				: undefined,
		}));
	const flush = () => vi.advanceTimersByTimeAsync(0);

	/** Requests on one consult tab, with a way to finish each one by id. */
	function thread() {
		const h = harness();
		const ask = (requestId: string, fields: Partial<CrossAgentRequest> = {}) =>
			h.dispatch({ requestId, targetTabId: 'consult-tab', ...fields });
		const finish = async (requestId: string, code = 0, agentSessionId?: string) => {
			const sid = `cross-agent-${requestId}`;
			if (agentSessionId) h.processManager.emit('session-id', sid, agentSessionId);
			h.processManager.emit('data', sid, `answer ${requestId}`);
			h.processManager.emit('exit', sid, code);
			await flush();
		};
		return { ...h, ask, finish };
	}

	beforeEach(() => {
		vi.useFakeTimers();
		vi.mocked(spawnGroupChatAgent).mockResolvedValue({ pid: 123, success: true });
	});
	afterEach(() => {
		cancelCrossAgentRequestsForSource('src');
		vi.useRealTimers();
		vi.clearAllMocks();
	});

	it('runs one process at a time, in order, however many are asked (#2540)', async () => {
		const { chunks, ask, finish } = thread();
		const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
		for (const id of ids) void ask(id, { resumeAgentSessionId: 'long-thread' });
		await flush();

		for (let i = 0; i < ids.length; i++) {
			expect(spawned().map((s) => s.id)).toEqual(ids.slice(0, i + 1));
			await finish(ids[i]);
		}
		expect(chunks.map((c) => c.chunk)).toEqual(ids.map((id) => `answer ${id}`));
	});

	it('resumes the session the previous consult opened, not the one known at send time', async () => {
		const { ask, finish } = thread();
		void ask('a');
		void ask('b');
		void ask('c');
		await flush();
		await finish('a', 0, 'opened-by-a');
		// A failed consult reports no session, so the last good one still stands.
		await finish('b', 1, 'dead');

		expect(spawned()).toEqual([
			{ id: 'a', resume: undefined },
			{ id: 'b', resume: 'opened-by-a' },
			{ id: 'c', resume: 'opened-by-a' },
		]);
		await finish('c');
	});

	it('does not hold back a consult on another tab', async () => {
		const { ask } = thread();
		void ask('a');
		void ask('b', { targetTabId: 'other-tab' });
		await flush();
		expect(spawned().map((s) => s.id)).toEqual(['a', 'b']);
	});

	it('lets the next one run when the one ahead cannot be started', async () => {
		const { chunks, ask } = thread();
		vi.mocked(spawnGroupChatAgent).mockResolvedValueOnce({ pid: -1, success: false });
		void ask('a');
		void ask('b');
		await flush();
		expect(chunks).toMatchObject([{ requestId: 'a', done: true, error: expect.any(String) }]);
		expect(spawned().map((s) => s.id)).toEqual(['a', 'b']);
	});

	it('Stop ends the waiting ones too, and starts none of them', async () => {
		const { chunks, ask } = thread();
		void ask('a');
		void ask('b');
		void ask('c');
		await flush();

		expect(cancelCrossAgentRequestsForSource('src')).toBe(3);
		await flush();
		expect(spawned().map((s) => s.id)).toEqual(['a']);
		expect(chunks.map((c) => [c.requestId, c.done, c.canceled])).toEqual([
			['a', true, true],
			['b', true, true],
			['c', true, true],
		]);
	});

	it('drops a request whose caller stopped waiting, and keeps the order behind it', async () => {
		const { chunks, ask, finish } = thread();
		void ask('a');
		void ask('b', { startBefore: Date.now() + 60_000 });
		void ask('c');
		await flush();
		await vi.advanceTimersByTimeAsync(60_000);

		expect(chunks).toMatchObject([{ requestId: 'b', done: true }]);
		expect(chunks[0].error).toContain('was not asked');
		// Its place is gone, but `c` still waits for `a`.
		expect(spawned().map((s) => s.id)).toEqual(['a']);
		await finish('a');
		expect(spawned().map((s) => s.id)).toEqual(['a', 'c']);
	});

	it('drops an expired request even when its turn comes before the timer has run', async () => {
		const { chunks, ask, finish } = thread();
		void ask('a');
		void ask('b', { startBefore: Date.now() + 60_000 });
		await flush();
		// The clock passes the deadline without running the timer, as on a busy event loop.
		vi.setSystemTime(Date.now() + 60_001);
		await finish('a');

		expect(spawned().map((s) => s.id)).toEqual(['a']);
		expect(chunks.find((c) => c.requestId === 'b')?.error).toContain('was not asked');
	});

	it('does not apply the wait limit to a consult that already started', async () => {
		const { chunks, ask, finish } = thread();
		void ask('a', { startBefore: Date.now() + 60_000 });
		await flush();
		await vi.advanceTimersByTimeAsync(120_000);
		expect(chunks).toEqual([]);
		await finish('a');
		expect(chunks).toMatchObject([{ requestId: 'a', chunk: 'answer a' }]);
	});
});
