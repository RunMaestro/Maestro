// @vitest-environment node
import { EventEmitter } from 'events';
import { spawn, type ChildProcess } from 'child_process';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import * as termination from '../../../shared/maestro-lib/control/termination';
import { createOutputParser } from '../../../shared/maestro-lib/parsers/parser-factory';
import {
	superviseAgentProcess,
	assertHeadlessIdleProfile,
} from '../../../cli/services/agent-process-supervisor';
import {
	CODEX_STARTUP_TIMEOUT_MS,
	HEADLESS_PROCESS_CLOSE_TIMEOUT_MS,
} from '../../../shared/plugins/headless-agent-timeouts';
import { FAKE_CHILD_PID } from '../../helpers/mockChildProcess';

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe('headless process supervision', () => {
	it.each([
		{ events: [], phase: 'no provider lifecycle observed' },
		{
			events: [{ type: 'thread.started', thread_id: 'private-id' }],
			phase: 'thread created at +10s',
		},
		{
			events: [{ type: 'session_meta', payload: { id: 'private-id' } }],
			phase: 'thread created at +10s',
		},
		{
			events: [{ type: 'thread.started', thread_id: 'private-id' }, { type: 'turn.started' }],
			phase: 'turn started at +20s',
		},
		{
			events: [{ type: 'event_msg', payload: { type: 'task_started' } }],
			phase: 'turn started at +10s',
		},
	])(
		'reports the observed startup phase at the unchanged 120s deadline: $phase',
		async ({ events, phase }) => {
			vi.useFakeTimers();
			const child = Object.assign(new EventEmitter(), {
				pid: FAKE_CHILD_PID,
				kill: vi.fn(),
				exitCode: null,
				signalCode: null,
			}) as unknown as ChildProcess;
			const onStop = vi.fn();
			const supervision = superviseAgentProcess(child, {
				startupMs: CODEX_STARTUP_TIMEOUT_MS,
				onStop,
				onForcedStop: vi.fn(),
			});
			const parser = createOutputParser('codex')!;
			try {
				expect(CODEX_STARTUP_TIMEOUT_MS).toBe(120_000);
				for (const event of events) {
					await vi.advanceTimersByTimeAsync(10_000);
					supervision.observe(parser.parseJsonLine(JSON.stringify(event))!);
				}
				await vi.advanceTimersByTimeAsync(119_999 - events.length * 10_000);
				expect(onStop).not.toHaveBeenCalled();
				await vi.advanceTimersByTimeAsync(1);
				expect(onStop).toHaveBeenCalledExactlyOnceWith(
					expect.stringContaining(`Last observed startup phase: ${phase}.`)
				);
				const reason = onStop.mock.calls[0][0];
				expect(reason).toContain('120 seconds (host startup deadline)');
				expect(reason).toContain('Cause unknown');
				expect(reason).toContain('exec can be silent during context compaction');
				expect(reason).toContain(
					'cannot distinguish compaction, provider waiting or other pre-output work'
				);
				expect(reason).not.toContain('private-id');
				expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
			} finally {
				supervision.dispose();
			}
		}
	);

	it('keeps startup bounded despite lifecycle, retry and unknown chatter', async () => {
		vi.useFakeTimers();
		const onStop = vi.fn();
		const onStatus = vi.fn();
		const supervision = superviseAgentProcess(
			Object.assign(new EventEmitter(), {
				pid: FAKE_CHILD_PID,
				kill: vi.fn(),
				exitCode: null,
				signalCode: null,
			}) as unknown as ChildProcess,
			{
				startupMs: CODEX_STARTUP_TIMEOUT_MS,
				idle: { warnMs: 150_000, idleMs: 200_000, toolMs: 300_000 },
				onStop,
				onStatus,
				onForcedStop: vi.fn(),
			}
		);
		const parser = createOutputParser('codex')!;
		try {
			await vi.advanceTimersByTimeAsync(1_000);
			supervision.observe(parser.parseJsonLine('{"type":"turn.started"}')!);
			for (let step = 0; step < 11; step++) {
				await vi.advanceTimersByTimeAsync(10_000);
				for (const raw of [
					{ type: 'thread.started', thread_id: 'private-id' },
					{ type: 'turn.started' },
					{ type: 'event_msg', payload: { type: 'task_started' } },
					{ type: 'turn_context', payload: {} },
					{ type: 'error', message: 'Reconnecting... 1/5' },
					{ type: 'event_msg', payload: { type: 'stream_error', message: 'retrying' } },
					{
						type: 'unknown',
						text: 'private-prompt',
						path: 'private-path',
						secret: 'private-secret',
					},
				])
					supervision.observe(parser.parseJsonLine(JSON.stringify(raw))!);
			}
			await vi.advanceTimersByTimeAsync(8_999);
			expect(onStop).not.toHaveBeenCalled();
			expect(onStatus).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect(onStop).toHaveBeenCalledExactlyOnceWith(
				expect.stringContaining('Last observed startup phase: turn started at +1s.')
			);
			expect(onStatus).toHaveBeenCalledExactlyOnceWith(onStop.mock.calls[0][0]);
			expect(onStop.mock.calls[0][0]).not.toContain('private-');
		} finally {
			supervision.dispose();
		}
	});

	it('does not invent a root startup phase from unknown or child-agent events', async () => {
		vi.useFakeTimers();
		const onStop = vi.fn();
		const supervision = superviseAgentProcess(
			Object.assign(new EventEmitter(), {
				pid: FAKE_CHILD_PID,
				kill: vi.fn(),
				exitCode: null,
				signalCode: null,
			}) as unknown as ChildProcess,
			{
				startupMs: CODEX_STARTUP_TIMEOUT_MS,
				onStop,
				onForcedStop: vi.fn(),
			}
		);
		const parser = createOutputParser('codex')!;
		try {
			for (const raw of [
				{ type: 'unknown', payload: { type: 'task_started' } },
				{ type: 'event_msg', payload: { type: 'unknown' } },
				{ type: 'unknown', phase: 'compacting' },
			])
				supervision.observe(parser.parseJsonLine(JSON.stringify(raw))!);
			for (const raw of [
				{ type: 'thread.started', thread_id: 'child-id' },
				{ type: 'turn.started' },
				{ type: 'event_msg', payload: { type: 'task_started' } },
			])
				supervision.observe({
					...parser.parseJsonLine(JSON.stringify(raw))!,
					parentToolUseId: 'child-owner',
				});
			await vi.advanceTimersByTimeAsync(120_000);
			expect(onStop).toHaveBeenCalledExactlyOnceWith(
				expect.stringContaining('Last observed startup phase: no provider lifecycle observed.')
			);
		} finally {
			supervision.dispose();
		}
	});

	it.each([
		{ type: 'item.completed', item: { id: 'answer', type: 'agent_message', text: 'OK' } },
		{ type: 'response_item', payload: { type: 'reasoning', summary: ['Thinking'] } },
		{ type: 'item.started', item: { id: 'cmd', type: 'command_execution', command: 'echo ok' } },
	])('disarms startup on real parsed model or tool activity: $type', async (raw) => {
		vi.useFakeTimers();
		const onStop = vi.fn();
		const supervision = superviseAgentProcess({} as ChildProcess, {
			startupMs: CODEX_STARTUP_TIMEOUT_MS,
			onStop,
			onForcedStop: vi.fn(),
		});
		const parser = createOutputParser('codex')!;
		try {
			supervision.observe(parser.parseJsonLine('{"type":"turn.started"}')!);
			await vi.advanceTimersByTimeAsync(119_999);
			supervision.observe(parser.parseJsonLine(JSON.stringify(raw))!);
			await vi.advanceTimersByTimeAsync(180_000);
			expect(onStop).not.toHaveBeenCalled();
		} finally {
			supervision.dispose();
		}
	});

	it('does not confuse a failed kill with process exit, and observes a late exit after forced stop', async () => {
		vi.useFakeTimers();
		const child = Object.assign(new EventEmitter(), {
			pid: FAKE_CHILD_PID,
			kill: vi.fn(),
			exitCode: null,
			signalCode: null,
			stdout: { destroy: vi.fn() },
			stderr: { destroy: vi.fn() },
		});
		const controller = new AbortController();
		const onForcedStop = vi.fn();
		const supervision = superviseAgentProcess(child as unknown as ChildProcess, {
			signal: controller.signal,
			onStop: vi.fn(),
			onForcedStop,
		});
		let exited = false;
		void supervision.processExited.then(() => {
			exited = true;
		});
		controller.abort();
		await vi.advanceTimersByTimeAsync(10_000);
		expect(child.kill).toHaveBeenLastCalledWith('SIGKILL');
		expect(onForcedStop).toHaveBeenCalledOnce();
		expect(child.stdout.destroy).toHaveBeenCalledOnce();
		expect(child.stderr.destroy).toHaveBeenCalledOnce();
		expect(vi.getTimerCount()).toBe(0);
		expect(exited).toBe(false);
		child.pid = 123;
		child.emit('error', new Error('synthetic kill failure'));
		await Promise.resolve();
		expect(exited).toBe(false);
		child.emit('exit', null, 'SIGKILL');
		await supervision.processExited;
		expect(exited).toBe(true);
		supervision.dispose();
		expect(child.listenerCount('error')).toBe(0);
	});

	it('confirms a failed spawn without waiting for an exit from a process that never existed', async () => {
		const child = Object.assign(new EventEmitter(), {
			pid: undefined,
			exitCode: null,
			signalCode: null,
		});
		const supervision = superviseAgentProcess(child as unknown as ChildProcess, {
			onStop: vi.fn(),
			onForcedStop: vi.fn(),
		});
		child.emit('error', new Error('synthetic ENOENT'));
		await supervision.processExited;
		supervision.dispose();
	});
	it('validates an optional lifetime independently of the idle profile', () => {
		const idle = { warnMs: 100, idleMs: 200, toolMs: 300 };
		expect(() => assertHeadlessIdleProfile(idle)).not.toThrow();
		for (const timeout of [0, -1, NaN, Infinity]) {
			expect(() => assertHeadlessIdleProfile(idle, timeout)).toThrow(
				'Invalid headless idle profile'
			);
			expect(() => assertHeadlessIdleProfile(undefined, timeout)).toThrow(
				'Invalid headless idle profile'
			);
		}
		expect(() => assertHeadlessIdleProfile(idle, 100)).not.toThrow();
	});

	it.each(['startup', 'idle', 'tool'] as const)(
		'retains %s stall protection without a lifetime',
		async (kind) => {
			vi.useFakeTimers();
			const child = Object.assign(new EventEmitter(), {
				pid: FAKE_CHILD_PID,
				kill: vi.fn(),
				exitCode: null,
				signalCode: null,
			}) as unknown as ChildProcess;
			const onStop = vi.fn();
			const supervision = superviseAgentProcess(child, {
				startupMs: 100,
				idle: { warnMs: 150, idleMs: 200, toolMs: 300 },
				onStop,
				onForcedStop: vi.fn(),
			});
			try {
				if (kind === 'idle') supervision.observe({ type: 'text', text: 'started', raw: {} });
				if (kind === 'tool')
					supervision.observe({
						type: 'tool_use',
						toolCallId: 'tool',
						toolState: { status: 'running' },
						raw: {},
					});
				await vi.advanceTimersByTimeAsync(kind === 'startup' ? 100 : kind === 'idle' ? 200 : 300);
				expect(onStop).toHaveBeenCalledExactlyOnceWith(
					expect.stringContaining(
						kind === 'startup'
							? 'host startup deadline'
							: kind === 'idle'
								? 'semantic inactivity'
								: 'tool or wait budget'
					)
				);
			} finally {
				supervision.dispose();
			}
		}
	);

	it('keeps new normalized model work alive beyond the old implicit lifetime', async () => {
		vi.useFakeTimers();
		const onStop = vi.fn();
		const supervision = superviseAgentProcess({} as ChildProcess, {
			startupMs: CODEX_STARTUP_TIMEOUT_MS,
			idle: { warnMs: 10 * 60_000, idleMs: 20 * 60_000, toolMs: 60 * 60_000 },
			onStop,
			onForcedStop: vi.fn(),
		});
		try {
			for (let step = 0; step < 74; step++) {
				supervision.observe({ type: 'text', text: `new work ${step}`, raw: {} });
				await vi.advanceTimersByTimeAsync(5 * 60_000);
			}
			expect(onStop).not.toHaveBeenCalled();
		} finally {
			supervision.dispose();
		}
	});

	it.each(['startup', 'lifetime', 'abort'] as const)(
		'terminates %s and releases the caller even when close never arrives',
		async (cause) => {
			vi.useFakeTimers();
			const child = Object.assign(new EventEmitter(), {
				pid: FAKE_CHILD_PID,
				kill: vi.fn(),
				exitCode: null,
				signalCode: null,
				stdout: { destroy: vi.fn() },
				stderr: { destroy: vi.fn() },
			}) as unknown as ChildProcess;
			const controller = new AbortController();
			const onStop = vi.fn();
			const onForcedStop = vi.fn(() => supervision.dispose());
			const supervision = superviseAgentProcess(child, {
				startupMs: cause === 'startup' ? CODEX_STARTUP_TIMEOUT_MS : undefined,
				timeoutMs: 3_600_000,
				signal: controller.signal,
				onStop,
				onForcedStop,
			});
			if (cause === 'abort') controller.abort();
			else
				await vi.advanceTimersByTimeAsync(
					cause === 'startup' ? CODEX_STARTUP_TIMEOUT_MS : 3_600_000
				);
			expect(onStop).toHaveBeenCalledTimes(1);
			expect(child.kill).toHaveBeenCalledWith('SIGTERM');
			expect(onForcedStop).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(5_000 + HEADLESS_PROCESS_CLOSE_TIMEOUT_MS);
			expect(child.kill).toHaveBeenLastCalledWith('SIGKILL');
			expect(onForcedStop).toHaveBeenCalledTimes(1);
			expect(child.stdout?.destroy).toHaveBeenCalled();
			expect(vi.getTimerCount()).toBe(0);
		}
	);

	it('uses the shared ownership-aware stop ladder before waiting for close', () => {
		vi.useFakeTimers();
		const stop = vi.spyOn(termination, 'stopProcess');
		const child = Object.assign(new EventEmitter(), {
			pid: FAKE_CHILD_PID,
			kill: vi.fn(),
			exitCode: null,
			signalCode: null,
		}) as unknown as ChildProcess;
		const controller = new AbortController();
		const onStop = vi.fn();
		const supervision = superviseAgentProcess(child, {
			signal: controller.signal,
			onStop,
			onForcedStop: vi.fn(),
		});
		controller.abort();
		expect(stop).toHaveBeenCalledWith(
			{ child },
			{ from: 'terminate', graceMs: 5_000, label: 'headless agent' }
		);
		expect(onStop).toHaveBeenCalledWith('Agent run cancelled');
		expect(child.kill).toHaveBeenCalledWith('SIGTERM');
		supervision.dispose();
		expect(vi.getTimerCount()).toBe(0);
	});

	it('disposes teardown idempotently when the launcher closes', async () => {
		vi.useFakeTimers();
		const child = Object.assign(new EventEmitter(), {
			pid: FAKE_CHILD_PID,
			kill: vi.fn(),
			exitCode: null,
			signalCode: null,
		}) as unknown as ChildProcess;
		const supervision = superviseAgentProcess(child, {
			startupMs: 100,
			onStop: vi.fn(),
			onForcedStop: vi.fn(),
		});
		await vi.advanceTimersByTimeAsync(100);
		expect(child.kill).toHaveBeenCalledWith('SIGTERM');
		// The caller disposes on close, including a repeated cleanup.
		supervision.dispose();
		supervision.dispose();
		expect(child.kill).toHaveBeenCalledTimes(1);
		expect(child.kill).toHaveBeenLastCalledWith('SIGTERM');
		expect(vi.getTimerCount()).toBe(0);
	});

	it('disarms startup alone on model activity, and all timers on normal completion', async () => {
		vi.useFakeTimers();
		const onStop = vi.fn();
		const supervision = superviseAgentProcess({} as ChildProcess, {
			startupMs: CODEX_STARTUP_TIMEOUT_MS,
			timeoutMs: 3_600_000,
			onStop,
			onForcedStop: vi.fn(),
		});
		supervision.modelActivity();
		await vi.advanceTimersByTimeAsync(CODEX_STARTUP_TIMEOUT_MS);
		expect(onStop).not.toHaveBeenCalled();
		// The lifetime budget and the heartbeat of the awake clock it runs on.
		expect(vi.getTimerCount()).toBe(2);
		supervision.dispose();
		expect(vi.getTimerCount()).toBe(0);
	});

	it.skipIf(process.platform === 'win32').each(['startup', 'lifetime', 'abort'] as const)(
		'ends a real SIGTERM-ignoring fixture on %s without credentials or a user profile',
		async (cause) => {
			const child = spawn(
				process.execPath,
				[
					'-e',
					'process.on("SIGTERM", () => {}); console.log("ready"); setInterval(() => {}, 1000);',
				],
				{ detached: true, stdio: ['ignore', 'pipe', 'pipe'] }
			);
			let supervision: ReturnType<typeof superviseAgentProcess> | undefined;
			try {
				await new Promise<void>((resolve) => child.stdout!.once('data', () => resolve()));
				const closed = new Promise((resolve) =>
					child.once('close', (code, signal) => resolve({ code, signal }))
				);
				vi.useFakeTimers();
				const controller = new AbortController();
				supervision = superviseAgentProcess(child, {
					startupMs: cause === 'startup' ? 100 : undefined,
					timeoutMs: cause === 'lifetime' ? 100 : undefined,
					signal: controller.signal,
					onStop: vi.fn(),
					onForcedStop: () => supervision?.dispose(),
				});
				if (cause === 'abort') controller.abort();
				else await vi.advanceTimersByTimeAsync(100);
				expect(child.exitCode).toBeNull();
				await vi.advanceTimersByTimeAsync(5_000 + HEADLESS_PROCESS_CLOSE_TIMEOUT_MS);
				vi.useRealTimers();
				expect(await closed).toEqual({ code: null, signal: 'SIGKILL' });
			} finally {
				supervision?.dispose();
				vi.useRealTimers();
				if (child.exitCode === null && child.signalCode === null)
					process.kill(-child.pid!, 'SIGKILL');
			}
		}
	);
});

describe('semantic inactivity policy', () => {
	let child: ChildProcess;
	let supervision: ReturnType<typeof superviseAgentProcess>;
	let onStop: ReturnType<typeof vi.fn>;
	let onStatus: ReturnType<typeof vi.fn>;
	beforeEach(() => {
		vi.useFakeTimers();
		child = Object.assign(new EventEmitter(), {
			pid: FAKE_CHILD_PID,
			kill: vi.fn(),
			exitCode: null,
			signalCode: null,
			stdout: { destroy: vi.fn() },
			stderr: { destroy: vi.fn() },
		}) as unknown as ChildProcess;
		onStop = vi.fn();
		onStatus = vi.fn();
		supervision = superviseAgentProcess(child, {
			timeoutMs: 21_600_000,
			idle: { warnMs: 600_000, idleMs: 1_200_000, toolMs: 3_600_000 },
			onStop,
			onStatus,
			onForcedStop: vi.fn(),
		});
	});
	afterEach(() => supervision.dispose());

	it('treats the first cumulative usage snapshot as a baseline, not fresh work', async () => {
		await vi.advanceTimersByTimeAsync(19 * 60_000);
		supervision.observe({ type: 'usage', usage: { inputTokens: 100, outputTokens: 20 }, raw: {} });
		await vi.advanceTimersByTimeAsync(60_000);
		expect(onStop).toHaveBeenCalledOnce();
	});

	it('preserves an ID-less tool deadline across delayed model events without poll renewal', async () => {
		supervision.observe({ type: 'tool_use', toolState: { status: 'running' }, raw: {} });
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		supervision.observe({ type: 'text', text: 'delayed model event', raw: {} });
		await vi.advanceTimersByTimeAsync(20 * 60_000);
		expect(onStop).not.toHaveBeenCalled();
		supervision.observe({ type: 'tool_use', toolState: { status: 'running' }, raw: {} });
		await vi.advanceTimersByTimeAsync(35 * 60_000);
		expect(onStop).toHaveBeenCalledOnce();
	});

	it('keeps the anonymous deadline when model work renews a simultaneous correlated tool', async () => {
		supervision.observe({ type: 'tool_use', toolState: { status: 'running' }, raw: {} });
		supervision.observe({
			type: 'tool_use',
			toolCallId: 'build',
			toolState: { status: 'running' },
			raw: {},
		});
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		supervision.observe({ type: 'text', text: 'new model work', raw: {} });
		await vi.advanceTimersByTimeAsync(25 * 60_000);
		supervision.observe({
			type: 'tool_use',
			toolCallId: 'build',
			toolState: { status: 'completed' },
			raw: {},
		});
		// The identified handoff ends at minute 50. Only the anonymous allowance
		// may keep this quiet run alive until its original minute-60 deadline.
		await vi.advanceTimersByTimeAsync(30 * 60_000 - 1);
		expect(onStop).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(onStop).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('tool or wait budget'));
	});

	it.each(['anonymous', 'correlated'] as const)(
		'keeps separate tool start deadlines when %s starts first',
		async (first) => {
			const anonymous = { type: 'tool_use' as const, toolState: { status: 'running' }, raw: {} };
			const correlated = { ...anonymous, toolCallId: 'build' };
			supervision.observe(first === 'anonymous' ? anonymous : correlated);
			await vi.advanceTimersByTimeAsync(10 * 60_000);
			supervision.observe(first === 'anonymous' ? correlated : anonymous);
			await vi.advanceTimersByTimeAsync(20 * 60_000);
			supervision.observe({
				type: 'tool_use',
				toolCallId: 'build',
				toolState: { status: 'completed' },
				raw: {},
			});
			await vi.advanceTimersByTimeAsync((first === 'anonymous' ? 30 : 40) * 60_000 - 1);
			expect(onStop).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect(onStop).toHaveBeenCalledOnce();
		}
	);

	it('lets a valid correlated allowance outlive an expired anonymous allowance', async () => {
		supervision.observe({ type: 'tool_use', toolState: { status: 'running' }, raw: {} });
		supervision.observe({
			type: 'tool_use',
			toolCallId: 'build',
			toolState: { status: 'running' },
			raw: {},
		});
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		supervision.observe({ type: 'text', text: 'new model work', raw: {} });
		await vi.advanceTimersByTimeAsync(55 * 60_000);
		expect(onStop).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
		expect(onStop).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(onStop).toHaveBeenCalledOnce();
	});

	it('keeps fresh model work alive on its own idle budget after both tool allowances end', async () => {
		supervision.observe({ type: 'tool_use', toolState: { status: 'running' }, raw: {} });
		supervision.observe({
			type: 'tool_use',
			toolCallId: 'build',
			toolState: { status: 'running' },
			raw: {},
		});
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		supervision.observe({ type: 'text', text: 'first model work', raw: {} });
		await vi.advanceTimersByTimeAsync(25 * 60_000);
		supervision.observe({
			type: 'tool_use',
			toolCallId: 'build',
			toolState: { status: 'completed' },
			raw: {},
		});
		await vi.advanceTimersByTimeAsync(25 * 60_000);
		supervision.observe({ type: 'text', text: 'fresh model work', raw: {} });
		await vi.advanceTimersByTimeAsync(20 * 60_000 - 1);
		expect(onStop).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(onStop).toHaveBeenCalledOnce();
	});

	it('signals before publishing a timeout status', async () => {
		await vi.advanceTimersByTimeAsync(1_200_000);
		const signalOrder = vi.mocked(child.kill).mock.invocationCallOrder[0];
		const stoppedOrder = onStatus.mock.invocationCallOrder.at(-1)!;
		expect(signalOrder).toBeLessThan(stoppedOrder);
	});

	it.each(['opencode', 'codex'] as const)(
		'gives real %s ID-less tools a finite allowance',
		async (provider) => {
			const parser = createOutputParser(provider)!;
			const raw =
				provider === 'opencode'
					? { type: 'tool_use', part: { tool: 'bash', state: { status: 'running' } } }
					: { type: 'item.completed', item: { type: 'tool_call', tool: 'shell', args: {} } };
			const event = parser.parseJsonLine(JSON.stringify(raw))!;
			expect(event.type).toBe('tool_use');
			expect(event.toolCallId).toBeUndefined();
			supervision.observe(event);
			await vi.advanceTimersByTimeAsync(1_200_000);
			expect(onStop).not.toHaveBeenCalled();
			supervision.observe(event);
			await vi.advanceTimersByTimeAsync(2_400_000);
			expect(onStop).toHaveBeenCalledOnce();
		}
	);

	it.each(['copilot-cli', 'omp'] as const)(
		'counts distinct %s model steps with equal or smaller usage but ignores replays',
		async (provider) => {
			supervision.dispose();
			supervision = superviseAgentProcess(child, {
				timeoutMs: 21_600_000,
				usageReporting: 'per-step',
				idle: { warnMs: 600_000, idleMs: 1_200_000, toolMs: 3_600_000 },
				onStop,
				onStatus,
				onForcedStop: vi.fn(),
			});
			const parser = createOutputParser(provider)!;
			let lastEvent;
			for (let n = 0; n < 14; n++) {
				lastEvent = parser.parseJsonLine(
					JSON.stringify({
						...(provider === 'omp'
							? {
									type: 'message_end',
									message: {
										role: 'assistant',
										responseId: `step-${n}`,
										usage: { input: 20, output: 20 - n },
									},
								}
							: {
									type: 'assistant.message',
									id: `step-${n}`,
									data: { content: '', outputTokens: 10 },
								}),
					})
				)!;
				supervision.observe(lastEvent);
				await vi.advanceTimersByTimeAsync(300_000);
			}
			expect(onStop).not.toHaveBeenCalled();
			for (let n = 0; n < 4; n++) {
				supervision.observe(lastEvent!);
				await vi.advanceTimersByTimeAsync(300_000);
			}
			expect(onStop).toHaveBeenCalledOnce();
		}
	);

	it('bounds provider exit with inherited stdio instead of waiting for the idle budget', async () => {
		supervision.observe({ type: 'text', text: 'initial work', raw: {} });
		child.emit('exit', 1, null);
		await vi.advanceTimersByTimeAsync(5_000);
		expect(onStop).toHaveBeenCalledExactlyOnceWith(
			expect.stringContaining('exited without closing')
		);
		expect(child.stdout?.destroy).toHaveBeenCalled();
	});

	it('warns once at ten minutes and stops at twenty; warning does not renew', async () => {
		await vi.advanceTimersByTimeAsync(600_000);
		expect(onStatus).toHaveBeenCalledTimes(1);
		expect(onStatus).toHaveBeenLastCalledWith(expect.stringContaining('Warning:'));
		await vi.advanceTimersByTimeAsync(599_999);
		expect(onStop).not.toHaveBeenCalled();
		expect(onStatus).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(onStop).toHaveBeenCalledWith(expect.stringContaining('semantic inactivity'));
		// Timeout requests graceful termination, then the shared ladder escalates.
		expect(child.kill).toHaveBeenCalledWith('SIGTERM');
		expect(child.kill).not.toHaveBeenCalledWith('SIGKILL');
		await vi.advanceTimersByTimeAsync(5_000);
		expect(child.kill).toHaveBeenCalledWith('SIGKILL');
	});

	it('recovers on new private reasoning then warns again without exposing content', async () => {
		await vi.advanceTimersByTimeAsync(600_000);
		supervision.observe({ type: 'text', isReasoning: true, text: 'PRIVATE_REASONING', raw: {} });
		expect(onStatus).toHaveBeenLastCalledWith(expect.stringContaining('recovered'));
		await vi.advanceTimersByTimeAsync(600_000);
		expect(onStatus).toHaveBeenCalledTimes(3);
		expect(onStatus.mock.calls.flat().join()).not.toContain('PRIVATE_REASONING');
		expect(onStop).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(600_000);
		expect(onStop).toHaveBeenCalledOnce();
	});

	it('ignores duplicate/replayed text, unchanged or declining usage, retry and noise', async () => {
		const event = { type: 'text' as const, text: 'same', raw: {} };
		supervision.observe(event);
		supervision.observe({ type: 'usage', usage: { inputTokens: 20, outputTokens: 5 }, raw: {} });
		for (let n = 0; n < 4; n++) {
			await vi.advanceTimersByTimeAsync(300_000);
			supervision.observe(event);
			supervision.observe({ type: 'usage', usage: { inputTokens: 20, outputTokens: 4 }, raw: {} });
			supervision.observe({ type: 'text', text: `retry ${n}`, isRetryNotice: true, raw: {} });
			supervision.observe({ type: 'system', text: `typing ${n}`, raw: {} });
			supervision.observe({ type: 'text', text: `stdout ${n}`, raw: 'not parsed' });
		}
		expect(onStop).toHaveBeenCalledOnce();
	});

	it('accepts increasing token counts and caps active work at six hours', async () => {
		for (let n = 1; n <= 72; n++) {
			supervision.observe({ type: 'usage', usage: { inputTokens: 20, outputTokens: n }, raw: {} });
			await vi.advanceTimersByTimeAsync(300_000);
		}
		expect(onStop).toHaveBeenCalledExactlyOnceWith(
			expect.stringContaining('absolute runtime ceiling')
		);
	});

	it.each(['shell', 'functions.wait', 'functions.request_user_input'])(
		'protects a quiet %s within a finite allowance and ignores repeated polls',
		async (toolName) => {
			supervision.observe({
				type: 'tool_use',
				toolName,
				toolCallId: 'one',
				toolState: { status: 'running', input: 'PRIVATE_TOOL' },
				raw: {},
			});
			await vi.advanceTimersByTimeAsync(1_200_000);
			expect(onStop).not.toHaveBeenCalled();
			for (let n = 0; n < 8; n++) {
				supervision.observe({
					type: 'tool_use',
					toolCallId: `poll-${n}`,
					toolState: { status: 'running' },
					raw: {},
				});
				await vi.advanceTimersByTimeAsync(300_000);
			}
			expect(onStop).toHaveBeenCalledExactlyOnceWith(
				expect.stringContaining('tool or wait budget')
			);
			expect(onStatus.mock.calls.flat().join()).not.toContain('PRIVATE_TOOL');
		}
	);

	it('allows a correlated long tool completion to hand back to the model', async () => {
		supervision.observe({
			type: 'tool_use',
			toolCallId: 'build',
			toolState: { status: 'running' },
			raw: {},
		});
		await vi.advanceTimersByTimeAsync(30 * 60_000);
		supervision.observe({
			type: 'tool_use',
			toolCallId: 'build',
			toolState: { status: 'completed' },
			raw: {},
		});
		await vi.advanceTimersByTimeAsync(10_000);
		expect(onStop).not.toHaveBeenCalled();
		supervision.observe({ type: 'text', text: 'build verified', raw: {} });
		await vi.advanceTimersByTimeAsync(10 * 60_000);
		expect(onStop).not.toHaveBeenCalled();
	});

	it('ignores orphan completions and children without an open registered parent', async () => {
		await vi.advanceTimersByTimeAsync(19 * 60_000);
		supervision.observe({
			type: 'tool_use',
			toolCallId: 'unknown',
			toolState: { status: 'completed' },
			raw: {},
		});
		supervision.observe({ type: 'text', text: 'orphan', parentToolUseId: 'unknown', raw: {} });
		await vi.advanceTimersByTimeAsync(60_000);
		expect(onStop).toHaveBeenCalledOnce();
	});

	it('accepts new work from a correlated child but not after its parent closes', async () => {
		supervision.observe({
			type: 'tool_use',
			toolCallId: 'parent',
			toolState: { status: 'running' },
			raw: {},
		});
		await vi.advanceTimersByTimeAsync(30 * 60_000);
		supervision.observe({ type: 'text', text: 'child work', parentToolUseId: 'parent', raw: {} });
		expect(onStatus).toHaveBeenLastCalledWith(expect.stringContaining('recovered'));
		supervision.observe({
			type: 'tool_use',
			toolCallId: 'parent',
			toolState: { status: 'completed' },
			raw: {},
		});
		await vi.advanceTimersByTimeAsync(19 * 60_000);
		supervision.observe({ type: 'text', text: 'late child', parentToolUseId: 'parent', raw: {} });
		await vi.advanceTimersByTimeAsync(60_000);
		expect(onStop).toHaveBeenCalledOnce();
	});
});
