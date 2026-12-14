/**
 * Tests for cue-cli-executor.
 *
 * Verifies that subscriptions with `action: command` + `command.mode: 'cli'`
 * shell out to `node maestro-cli.js dispatch <target> <message> --background`, with
 * template substitution applied to both target and (optional) message.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ChildProcess } from 'child_process';
import type { CueEvent, CueSubscription } from '../../../main/cue/cue-types';
import type { SessionInfo } from '../../../shared/types';
import type { TemplateContext } from '../../../shared/templateVariables';
import { MockChildProcess } from '../../helpers/mockChildProcess';

let mockChild: MockChildProcess;
const mockSpawn = vi.fn((..._args: unknown[]) => {
	mockChild = new MockChildProcess();
	return mockChild as unknown as ChildProcess;
});

const { mockIsWindows, mockExecFile } = vi.hoisted(() => ({
	mockIsWindows: vi.fn(() => false),
	mockExecFile: vi.fn((_cmd: unknown, _args: unknown, cb?: unknown) => {
		if (typeof cb === 'function') (cb as (e: Error | null) => void)(null);
	}),
}));

vi.mock('child_process', async (importOriginal) => {
	const actual = await importOriginal<typeof import('child_process')>();
	return {
		...actual,
		spawn: (...args: unknown[]) => mockSpawn(...args),
		execFile: (...args: unknown[]) => mockExecFile(...(args as [unknown, unknown, unknown?])),
		default: {
			...actual,
			spawn: (...args: unknown[]) => mockSpawn(...args),
			execFile: (...args: unknown[]) => mockExecFile(...(args as [unknown, unknown, unknown?])),
		},
	};
});

const mockCaptureException = vi.fn();
vi.mock('../../../main/utils/sentry', () => ({
	captureException: (...args: unknown[]) => mockCaptureException(...args),
}));

// Platform is mockable per-test; default is the POSIX kill path
// (child.kill('SIGTERM')) so signal-based assertions hold regardless of host
// OS - mirroring what CI exercises on Unix. The Windows test flips it to true
// to exercise the taskkill branch. (Note: the module-level output-size cap is
// evaluated at import time under the default, i.e. the POSIX cap.)
vi.mock('../../../shared/platformDetection', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../../shared/platformDetection')>();
	return {
		...actual,
		isWindows: () => mockIsWindows(),
	};
});

import { executeCueCli, runMaestroCliSend } from '../../../main/cue/cue-cli-executor';
import { getProcessList, stopProcess } from '../../../main/cue/cue-process-lifecycle';

function createSession(): SessionInfo {
	return {
		id: 'session-1',
		name: 'Test Session',
		toolType: 'claude-code',
		cwd: '/projects/test',
		projectRoot: '/projects/test',
	};
}

function createEvent(payloadOverrides: Record<string, unknown> = {}): CueEvent {
	return {
		id: 'evt-1',
		type: 'agent.completed',
		timestamp: '2026-04-16T10:00:00.000Z',
		triggerName: 'cli-test',
		payload: {
			sourceSession: 'researcher',
			sourceSessionId: 'session-research',
			sourceOutput: 'computed answer = 42',
			...payloadOverrides,
		},
	};
}

function createSubscription(): CueSubscription {
	return {
		name: 'cli-test',
		event: 'agent.completed',
		enabled: true,
		prompt: '{{CUE_FROM_AGENT}}',
		action: 'command',
		command: { mode: 'cli', cli: { command: 'send', target: '{{CUE_FROM_AGENT}}' } },
	};
}

function createConfig(overrides: Record<string, unknown> = {}) {
	const templateContext: TemplateContext = {
		session: {
			id: 'session-1',
			name: 'Test Session',
			toolType: 'claude-code',
			cwd: '/projects/test',
			projectRoot: '/projects/test',
		},
	};
	return {
		runId: 'run-1',
		session: createSession(),
		subscription: createSubscription(),
		event: createEvent(),
		cli: { command: 'send' as const, target: '{{CUE_FROM_AGENT}}' },
		templateContext,
		timeoutMs: 30000,
		onLog: vi.fn(),
		...overrides,
	};
}

describe('cue-cli-executor', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		// Default to the POSIX branch; the Windows test opts in via mockReturnValue(true).
		mockIsWindows.mockReturnValue(false);
	});

	it('spawns nothing for a run already stopped', async () => {
		const controller = new AbortController();
		controller.abort();
		const result = await executeCueCli(createConfig({ signal: controller.signal }) as any);
		expect(mockSpawn).not.toHaveBeenCalled();
		expect(result).toMatchObject({ status: 'stopped', exitCode: null, stderr: '' });
	});

	it('substitutes {{CUE_FROM_AGENT}} in target before invoking maestro-cli dispatch', async () => {
		const config = createConfig();
		const promise = executeCueCli(config as any);
		// Let the microtask scheduler register the close handler before we emit.
		await Promise.resolve();
		mockChild.emit('close', 0);
		const result = await promise;

		expect(mockSpawn).toHaveBeenCalledTimes(1);
		const args = mockSpawn.mock.calls[0][1] as string[];
		expect(args[0]).toContain('maestro-cli.js');
		// PR1: Cue migrated from `send --live` to the dedicated `dispatch` verb.
		// PR-0A: `--` terminates options before positional `<target> <message>`
		// while preserving `cliScriptPath` as `args[0]`.
		expect(args.slice(1)).toEqual([
			'dispatch',
			'--background',
			'--',
			'session-research', // CUE_FROM_AGENT resolved from sourceSessionId
			'computed answer = 42',
		]);
		expect(args).not.toContain('--new-tab');
		expect(args).not.toContain('--visible');
		expect(result.status).toBe('completed');
	});

	it('dispatches a substituted provider slash command into a fresh visible background tab', async () => {
		const config = createConfig({
			event: { ...createEvent({ number: 42 }), type: 'github.issue' },
			cli: {
				command: 'send' as const,
				target: '{{CUE_FROM_AGENT}}',
				message: '/mattpocock-skills:triage {{CUE_GH_NUMBER}}',
				new_tab: true,
			},
		});
		const promise = executeCueCli(config as any);
		await Promise.resolve();
		mockChild.emit('close', 0);
		const result = await promise;

		const args = mockSpawn.mock.calls[0][1] as string[];
		expect(args.slice(1)).toEqual([
			'dispatch',
			'--background',
			'--new-tab',
			'--visible',
			'--',
			'session-research',
			'/mattpocock-skills:triage 42',
		]);
		expect(result.status).toBe('completed');
	});

	it('keeps explicit new_tab: false on the existing-tab delivery path', async () => {
		const config = createConfig({
			cli: { command: 'send' as const, target: 'session-A', message: '/triage', new_tab: false },
		});
		const promise = executeCueCli(config as any);
		await Promise.resolve();
		mockChild.emit('close', 0);
		await promise;

		const args = mockSpawn.mock.calls[0][1] as string[];
		expect(args).toContain('--background');
		expect(args).not.toContain('--new-tab');
		expect(args).not.toContain('--visible');
	});

	it('caps argv message length to stay under the platform spawn limit', async () => {
		// Windows `CreateProcessW` has a 32K command-line ceiling; on POSIX
		// `ARG_MAX` is much higher. Either way, the message passed as argv
		// must be truncated to CLI_SEND_OUTPUT_MAX_CHARS before spawn so the
		// call doesn't fail with ENAMETOOLONG on Windows. A warn-level log
		// is emitted whenever truncation kicks in.
		const onLog = vi.fn();
		const longMessage = 'x'.repeat(200_000);
		const config = createConfig({
			cli: {
				command: 'send' as const,
				target: 'session-A',
				message: longMessage,
			},
			onLog,
		});
		const promise = executeCueCli(config as any);
		await Promise.resolve();
		mockChild.emit('close', 0);
		await promise;

		const args = mockSpawn.mock.calls[0][1] as string[];
		const sentMessage = args[args.length - 1];
		// Should not exceed either platform cap (POSIX: 100K, Windows: 30K).
		expect(sentMessage.length).toBeLessThanOrEqual(100_000);
		expect(sentMessage.length).toBeGreaterThan(0);
		// Truncation warning surfaced to the user.
		expect(onLog).toHaveBeenCalledWith('warn', expect.stringMatching(/truncated/i));
	});

	it('spawns with ELECTRON_RUN_AS_NODE=1 so packaged Electron runs Node, not the app', async () => {
		// In packaged Electron, `process.execPath` is the app binary. Without
		// this env flag the spawn would relaunch the app instead of running
		// maestro-cli.js, silently breaking Cue output delivery in production.
		const config = createConfig();
		const promise = executeCueCli(config as any);
		await Promise.resolve();
		mockChild.emit('close', 0);
		await promise;

		const spawnOptions = mockSpawn.mock.calls[0][2] as { env?: Record<string, string> };
		expect(spawnOptions.env?.ELECTRON_RUN_AS_NODE).toBe('1');
	});

	it('uses an explicit message override when provided', async () => {
		const config = createConfig({
			cli: {
				command: 'send' as const,
				target: 'session-A',
				message: 'Hello from {{CUE_TRIGGER_NAME}}: {{CUE_SOURCE_OUTPUT}}',
			},
		});
		const promise = executeCueCli(config as any);
		await Promise.resolve();
		mockChild.emit('close', 0);
		await promise;

		const args = mockSpawn.mock.calls[0][1] as string[];
		expect(args.slice(1)).toEqual([
			'dispatch',
			'--background',
			'--',
			'session-A',
			'Hello from cli-test: computed answer = 42',
		]);
	});

	it('reports failed status when target resolves to empty string', async () => {
		const config = createConfig({
			event: createEvent({ sourceSessionId: '', sourceAgentId: '' }),
			cli: { command: 'send' as const, target: '{{CUE_FROM_AGENT}}' },
		});
		const result = await executeCueCli(config as any);

		expect(mockSpawn).not.toHaveBeenCalled();
		expect(result.status).toBe('failed');
		expect(result.stderr).toMatch(/empty string/i);
	});

	it('reports failed status when maestro-cli exits non-zero', async () => {
		const config = createConfig({
			cli: { command: 'send' as const, target: 'literal-session-id' },
		});
		const promise = executeCueCli(config as any);
		await Promise.resolve();
		mockChild.stderr.emit('data', 'session not found');
		mockChild.emit('close', 2);
		const result = await promise;

		expect(result.status).toBe('failed');
		expect(result.exitCode).toBe(2);
		expect(result.stderr).toContain('session not found');
	});

	it('reports failed with null exitCode on spawn-failure string codes (e.g. ENOENT)', async () => {
		const config = createConfig({
			cli: { command: 'send' as const, target: 'x' },
		});
		const promise = executeCueCli(config as any);
		await Promise.resolve();
		const err = Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
		mockChild.emit('error', err);
		const result = await promise;

		expect(result.status).toBe('failed');
		expect(result.exitCode).toBeNull();
		// ENOENT is an expected failure mode (missing CLI bundle) - must NOT
		// be captured to Sentry, otherwise dev-only misconfig spams prod error
		// tracking.
		expect(mockCaptureException).not.toHaveBeenCalled();
	});

	it('reports unexpected child error to Sentry (non-ENOENT)', async () => {
		const config = createConfig({
			cli: { command: 'send' as const, target: 'x' },
		});
		const promise = executeCueCli(config as any);
		await Promise.resolve();
		const err = Object.assign(new Error('permission denied'), { code: 'EACCES' });
		mockChild.emit('error', err);
		await promise;

		expect(mockCaptureException).toHaveBeenCalledWith(
			err,
			expect.objectContaining({ operation: 'cue:cli:childProcess:error' })
		);
	});

	it('reports failed status and captures exception when spawn throws synchronously', async () => {
		mockSpawn.mockImplementationOnce(() => {
			throw new Error('boom');
		});
		const config = createConfig({
			cli: { command: 'send' as const, target: 'x' },
		});
		const result = await executeCueCli(config as any);

		expect(result.status).toBe('failed');
		expect(result.stderr).toContain('boom');
		// Unexpected sync spawn failure must reach Sentry so it isn't lost.
		expect(mockCaptureException).toHaveBeenCalledWith(
			expect.any(Error),
			expect.objectContaining({ operation: 'cue:cli:spawn' })
		);
	});

	it('lists a running maestro-cli call in the shared Cue registry until it settles', async () => {
		const config = createConfig();
		const promise = executeCueCli(config as any);
		await Promise.resolve();

		expect(getProcessList()).toContainEqual(
			expect.objectContaining({ runId: 'run-1', toolType: 'terminal' })
		);

		mockChild.emit('close', 0);
		await promise;
		expect(getProcessList()).not.toContainEqual(expect.objectContaining({ runId: 'run-1' }));
	});

	it('stopProcess signals an active CLI process and returns true', async () => {
		const config = createConfig();
		const promise = executeCueCli(config as any);
		await Promise.resolve();

		const stopped = stopProcess('run-1');
		expect(stopped).toBe(true);
		expect(mockChild.killed).toBe(true);

		mockChild.emit('close', null);
		await promise;
	});

	it('stopProcess uses taskkill /t /f on Windows instead of POSIX signals', async () => {
		mockIsWindows.mockReturnValue(true);
		const config = createConfig();
		const promise = executeCueCli(config as any);
		await Promise.resolve();

		const stopped = stopProcess('run-1');
		expect(stopped).toBe(true);
		expect(mockExecFile).toHaveBeenCalledWith(
			'taskkill',
			['/pid', String(mockChild.pid), '/t', '/f'],
			// taskkill is bounded so a hung tree walk cannot hold the stop ladder.
			{ timeout: expect.any(Number) },
			expect.any(Function)
		);
		// POSIX signals are a no-op for shell-spawned trees on Windows.
		expect(mockChild.killed).toBe(false);

		mockChild.emit('close', null);
		await promise;
	});

	it('stopProcess returns false for unknown runId', () => {
		expect(stopProcess('does-not-exist')).toBe(false);
	});

	describe('tab delivery (cli.tab)', () => {
		it('dispatches into the named tab with --queue so a busy turn is waited for', async () => {
			const config = createConfig({
				cli: { command: 'send' as const, target: 'agent-A', tab: 'tab-1', message: 'follow up' },
			});
			const promise = executeCueCli(config as any);
			await Promise.resolve();
			mockChild.emit('close', 0);
			const result = await promise;

			expect(mockSpawn.mock.calls[0][1]).toEqual([
				expect.stringContaining('maestro-cli.js'),
				'dispatch',
				'--background',
				'--tab',
				'tab-1',
				'--queue',
				'--',
				'agent-A',
				'follow up',
			]);
			expect(result.status).toBe('completed');
		});

		it('fails without spawning when the tab template resolves to nothing', async () => {
			const config = createConfig({
				cli: { command: 'send' as const, target: 'agent-A', tab: '{{CUE_FROM_AGENT}}' },
				event: createEvent({ sourceSessionId: '', sourceAgentId: '' }),
			});
			const result = await executeCueCli(config as any);

			expect(mockSpawn).not.toHaveBeenCalled();
			expect(result.status).toBe('failed');
			expect(result.stderr).toMatch(/cli tab resolved to empty string/);
		});

		it('falls back to a new tab and reports it when the tab is gone', async () => {
			const onTabFallback = vi.fn();
			const config = createConfig({
				cli: { command: 'send' as const, target: 'agent-A', tab: 'tab-gone', message: 'hi' },
				onTabFallback,
			});
			const promise = executeCueCli(config as any);
			await Promise.resolve();
			mockChild.stdout.emit(
				'data',
				JSON.stringify({ success: false, error: 'Tab not found: tab-gone', code: 'TAB_NOT_FOUND' })
			);
			mockChild.emit('close', 1);
			await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(2));
			mockChild.stdout.emit(
				'data',
				JSON.stringify({ success: true, agentId: 'agent-A-full', tabId: 'tab-new' })
			);
			mockChild.emit('close', 0);
			const result = await promise;

			const retryArgs = mockSpawn.mock.calls[1][1] as string[];
			expect(retryArgs.slice(1)).toEqual([
				'dispatch',
				'--background',
				'--new-tab',
				'--visible',
				'--',
				'agent-A',
				'hi',
			]);
			expect(onTabFallback).toHaveBeenCalledWith({
				agentId: 'agent-A-full',
				requestedTab: 'tab-gone',
				newTabId: 'tab-new',
			});
			expect(result.status).toBe('completed');
		});

		it('reports the failed fallback with no new tab id', async () => {
			const onTabFallback = vi.fn();
			const config = createConfig({
				cli: { command: 'send' as const, target: 'agent-A', tab: 'tab-gone', message: 'hi' },
				onTabFallback,
			});
			const promise = executeCueCli(config as any);
			await Promise.resolve();
			mockChild.stdout.emit('data', JSON.stringify({ success: false, code: 'TAB_NOT_FOUND' }));
			mockChild.emit('close', 1);
			await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(2));
			mockChild.emit('close', 1);
			const result = await promise;

			expect(onTabFallback).toHaveBeenCalledWith({
				agentId: 'agent-A',
				requestedTab: 'tab-gone',
				newTabId: null,
			});
			expect(result.status).toBe('failed');
		});

		it('does not fall back on any other refusal', async () => {
			const onTabFallback = vi.fn();
			const config = createConfig({
				cli: { command: 'send' as const, target: 'agent-A', tab: 'tab-1', message: 'hi' },
				onTabFallback,
			});
			const promise = executeCueCli(config as any);
			await Promise.resolve();
			mockChild.stdout.emit(
				'data',
				JSON.stringify({ success: false, code: 'MAESTRO_NOT_RUNNING' })
			);
			mockChild.emit('close', 1);
			const result = await promise;

			expect(mockSpawn).toHaveBeenCalledTimes(1);
			expect(onTabFallback).not.toHaveBeenCalled();
			expect(result.status).toBe('failed');
		});
	});
});

/**
 * A Grok pipeline's nested maestro-cli action. The owner is a
 * Grok agent and the upstream output is a Grok answer; the courier is the
 * same mocked child. A refusal, a stop or a failed courier is never
 * `completed`.
 */
describe('cue-cli-executor with a Grok owner', () => {
	const grokSession = (): SessionInfo => ({
		...createSession(),
		id: 'grok-1',
		name: 'Grok Reviewer',
		toolType: 'grok',
	});
	const grokConfig = (overrides: Record<string, unknown> = {}) =>
		createConfig({
			session: grokSession(),
			event: createEvent({
				sourceSession: 'Grok Reviewer',
				sourceSessionId: 'grok-1',
				sourceOutput: 'grok answer: all checks pass',
			}),
			cli: { command: 'send' as const, target: 'agent-2' },
			...overrides,
		});

	beforeEach(() => {
		vi.clearAllMocks();
		mockIsWindows.mockReturnValue(false);
	});

	it('dispatches the Grok answer to the target as a tracked courier', async () => {
		const promise = executeCueCli(grokConfig() as any);
		await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(1));
		expect(getProcessList()).toContainEqual(
			expect.objectContaining({ runId: 'run-1', toolType: 'terminal' })
		);
		mockChild.emit('close', 0);
		const result = await promise;

		expect(result).toMatchObject({ status: 'completed', sessionId: 'grok-1', exitCode: 0 });
		const args = mockSpawn.mock.calls[0][1] as string[];
		expect(args.slice(1)).toEqual([
			'dispatch',
			'--background',
			'--',
			'agent-2',
			'grok answer: all checks pass',
		]);
		expect(getProcessList()).not.toContainEqual(expect.objectContaining({ runId: 'run-1' }));
	});

	it('a stopped Grok run spawns no courier', async () => {
		const controller = new AbortController();
		controller.abort();
		const result = await executeCueCli(grokConfig({ signal: controller.signal }) as any);
		expect(mockSpawn).not.toHaveBeenCalled();
		expect(result).toMatchObject({ status: 'stopped', exitCode: null, sessionId: 'grok-1' });
	});

	it('a courier stopped mid-dispatch or refused by the target is failed, never completed', async () => {
		const stopped = executeCueCli(grokConfig() as any);
		await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(1));
		expect(stopProcess('run-1')).toBe(true);
		expect(mockChild.killed).toBe(true);
		mockChild.emit('close', null);
		expect((await stopped).status).not.toBe('completed');

		const refused = executeCueCli(grokConfig({ runId: 'run-2' }) as any);
		await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(2));
		mockChild.stderr.emit('data', 'agent-2 refused the turn');
		mockChild.emit('close', 1);
		const result = await refused;
		expect(result).toMatchObject({ status: 'failed', exitCode: 1 });
		expect(result.stderr).toContain('refused the turn');
	});
});

describe('PR-0A CLI executor hardening (F-09, F-11, PM-07)', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockIsWindows.mockReturnValue(false);
	});

	it('rejects option-injected target starting with "-" without spawning', async () => {
		const config = createConfig({
			cli: { command: 'send' as const, target: '--force', message: 'hello' },
		});
		const result = await executeCueCli(config as any);

		expect(mockSpawn).not.toHaveBeenCalled();
		expect(result.status).toBe('failed');
		expect(result.executionStarted).toBe(false);
		expect(result.stderr).toMatch(/option injection blocked/i);
	});

	it('rejects option-injected tab starting with "-" without spawning', async () => {
		const config = createConfig({
			cli: { command: 'send' as const, target: 'agent-1', tab: '--focus', message: 'hello' },
		});
		const result = await executeCueCli(config as any);

		expect(mockSpawn).not.toHaveBeenCalled();
		expect(result.status).toBe('failed');
		expect(result.executionStarted).toBe(false);
		expect(result.stderr).toMatch(/option injection blocked/i);
	});

	it('places flag-shaped message text safely after "--" while preserving cliScriptPath at args[0]', async () => {
		const config = createConfig({
			cli: {
				command: 'send' as const,
				target: 'agent-1',
				message: '--focus --force --notify-on-complete attacker',
			},
		});
		const promise = executeCueCli(config as any);
		await Promise.resolve();
		mockChild.emit('close', 0);
		const result = await promise;

		expect(result.status).toBe('completed');
		const args = mockSpawn.mock.calls[0][1] as string[];
		expect(args[0]).toContain('maestro-cli.js');
		expect(args.slice(1)).toEqual([
			'dispatch',
			'--background',
			'--',
			'agent-1',
			'--focus --force --notify-on-complete attacker',
		]);
	});

	it('filters inherited loader env vars and server-mode secrets BEFORE stamping ELECTRON_RUN_AS_NODE=1', async () => {
		vi.stubEnv('LD_PRELOAD', '/tmp/evil.so');
		vi.stubEnv('DYLD_INSERT_LIBRARIES', '/tmp/evil.dylib');
		vi.stubEnv('NODE_OPTIONS', '--require /tmp/evil.js');
		vi.stubEnv('BASH_ENV', '/tmp/evil.sh');
		vi.stubEnv('PYTHONPATH', '/tmp/py');
		vi.stubEnv('NODE_TLS_REJECT_UNAUTHORIZED', '0');
		vi.stubEnv('SECRET_ENGINE_TOKEN', 'super-secret');
		vi.stubEnv('PATH', '/usr/local/bin:/usr/bin');
		vi.stubEnv('HOME', '/Users/tester');
		try {
			const promise = executeCueCli(createConfig({ isServerMode: true }) as any);
			await Promise.resolve();
			mockChild.emit('close', 0);
			await promise;

			const spawnOptions = mockSpawn.mock.calls[0][2] as { env: Record<string, string> };
			expect(spawnOptions.env.ELECTRON_RUN_AS_NODE).toBe('1');
			expect(spawnOptions.env.MAESTRO_QUERY_SOURCE).toBe('cue');
			expect(spawnOptions.env.MAESTRO_CALLER_AGENT_ID).toBe('session-1');
			expect(spawnOptions.env.PATH).toBe('/usr/local/bin:/usr/bin');
			expect(spawnOptions.env.HOME).toBe('/Users/tester');
			expect(spawnOptions.env.LD_PRELOAD).toBeUndefined();
			expect(spawnOptions.env.DYLD_INSERT_LIBRARIES).toBeUndefined();
			expect(spawnOptions.env.NODE_OPTIONS).toBeUndefined();
			expect(spawnOptions.env.BASH_ENV).toBeUndefined();
			expect(spawnOptions.env.PYTHONPATH).toBeUndefined();
			expect(spawnOptions.env.NODE_TLS_REJECT_UNAUTHORIZED).toBeUndefined();
			expect(spawnOptions.env.SECRET_ENGINE_TOKEN).toBeUndefined();
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it('cancels runMaestroCliSend via AbortSignal before launch and while running', async () => {
		const preAborted = new AbortController();
		preAborted.abort();
		const skipped = await runMaestroCliSend('agent-1', 'msg', 5000, 'run-x', undefined, {
			signal: preAborted.signal,
		});
		expect(mockSpawn).not.toHaveBeenCalled();
		expect(skipped).toMatchObject({ ok: false, exitCode: 'ABORTED', cancelled: true });

		const inFlight = new AbortController();
		const running = runMaestroCliSend('agent-1', 'msg', 5000, 'run-y', undefined, {
			signal: inFlight.signal,
		});
		await Promise.resolve();
		inFlight.abort();
		expect(mockChild.killed).toBe(true);
		mockChild.emit('close', null);
		const stopped = await running;
		expect(stopped).toMatchObject({ ok: false, cancelled: true });
	});

	it('honors subscription cli_send_timeout_ms up to 120s instead of clamping at 30s (CB-03-02)', async () => {
		vi.useFakeTimers();
		try {
			const onLog = vi.fn();
			const promise = executeCueCli(
				createConfig({
					subscription: {
						name: 'slow-dispatch',
						event: 'agent.completed',
						enabled: true,
						prompt: '',
						cli_send_timeout_ms: 90_000,
					},
					timeoutMs: 30_000,
					onLog,
				})
			);
			await vi.advanceTimersByTimeAsync(45_000);
			// Still alive past the old 30s ceiling!
			expect(mockChild.killed).toBe(false);
			expect(onLog).not.toHaveBeenCalledWith('warn', expect.stringContaining('clamped'));
			mockChild.emit('close', 0);
			const res = await promise;
			expect(res.status).toBe('completed');
		} finally {
			vi.useRealTimers();
		}
	});

	it('strips inherited caller identity env vars before spawning a CLI action', async () => {
		vi.stubEnv('MAESTRO_CALLER_AGENT_ID', 'agent-from-parent');
		vi.stubEnv('MAESTRO_CALLER_TAB_ID', 'tab-from-parent');
		vi.stubEnv('MAESTRO_CALLER_AUTORUN_ID', 'autorun-from-parent');
		vi.stubEnv('MAESTRO_CALLER_RUN_PROOF_FILE', '/private/proof-from-parent');
		try {
			const promise = executeCueCli(createConfig());
			await Promise.resolve();
			expect(mockSpawn).toHaveBeenCalledTimes(1);
			const spawnOptions = mockSpawn.mock.calls[0][2] as { env: Record<string, string> };
			// executeCueCli intentionally sets MAESTRO_CALLER_AGENT_ID to its own session.id
			// via extraEnv after sanitizing; the inherited parent value and all other caller
			// identity vars must be stripped.
			expect(spawnOptions.env.MAESTRO_CALLER_AGENT_ID).toBe('session-1');
			expect(spawnOptions.env.MAESTRO_CALLER_TAB_ID).toBeUndefined();
			expect(spawnOptions.env.MAESTRO_CALLER_AUTORUN_ID).toBeUndefined();
			expect(spawnOptions.env.MAESTRO_CALLER_RUN_PROOF_FILE).toBeUndefined();
			mockChild.emit('close', 0);
			const res = await promise;
			expect(res.status).toBe('completed');
		} finally {
			vi.unstubAllEnvs();
		}
	});
});
