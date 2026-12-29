/** A refused turn with no tab, asked again under one process id, through the real emit path. */
import * as os from 'os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir(), getVersion: () => '0.0.0' } }));

import { ProcessManager } from '../../../main/process-manager/ProcessManager';
import type { RefusalSideStepRequest } from '../../../main/process-manager/refusal-hold';
import type { ProcessConfig } from '../../../main/process-manager/types';
import type { EndedAttempt, SideStepAttempt } from '../../../shared/maestro-lib/refusal/unattended';

const ID = 'agent-1-batch-1';
const REFUSED = { refusal: { eventId: 'row-1' }, recovered: false };
const attempt = (kind: SideStepAttempt['kind'], provider?: 'codex'): SideStepAttempt => ({
	kind,
	prompt: 'p',
	disableProviderFallback: kind === 'own',
	...(provider && { target: { provider, runOn: { type: 'provider' } } }),
});

describe('refusal hold', () => {
	let manager: ProcessManager;
	let seen: Array<[string, ...unknown[]]>;
	let spawnProcess: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		manager = new ProcessManager();
		seen = [];
		for (const event of ['data', 'agent-error', 'exit', 'session-id', 'spawn', 'turn-refused'])
			manager.on(event, (_id: string, ...args: unknown[]) => seen.push([event, args[0]]));
		spawnProcess = vi.fn(() => ({ pid: 1, success: true }));
		(manager as unknown as { spawnProcess: unknown }).spawnProcess = spawnProcess;
	});
	afterEach(() => manager.removeAllListeners());

	function start(
		steps: Array<SideStepAttempt | null>,
		respawn: RefusalSideStepRequest['respawn'] = async () => ({ success: true })
	) {
		const ended: EndedAttempt[] = [];
		const respawned = vi.fn(respawn);
		manager.spawn({
			sessionId: ID,
			refusalSideStep: {
				provider: 'claude-code',
				sideStep: {
					first: attempt('own'),
					next: async (result) => {
						ended.push(result);
						return result.stopped ? null : (steps.shift() ?? null);
					},
				},
				respawn: respawned,
			},
		} as unknown as ProcessConfig);
		return { ended, respawned };
	}

	function end(code: number, outcome = code === 0 ? 'completed' : 'crashed') {
		manager.emit('exit', ID, code, undefined, { outcome, answerCaptured: code === 0 });
	}
	function refuse() {
		manager.emit('session-id', ID, 'sess-1');
		manager.emit('turn-refused', ID, 'claude-code', REFUSED, 0);
		manager.emit('data', ID, 'API Error: refused');
		manager.emit('agent-error', ID, { message: 'refused' });
		end(1);
	}
	const settle = () => new Promise((resolve) => setImmediate(resolve));
	const names = () => seen.map(([event]) => event);

	it('passes a turn that is not refused through at once', () => {
		start([]);
		manager.emit('data', ID, 'answer');
		end(0);
		expect(seen).toEqual([
			['data', 'answer'],
			['exit', 0],
		]);
	});

	it('shows the listeners one turn that ends on the second answer', async () => {
		const { ended, respawned } = start([attempt('refusal-model')]);
		refuse();
		await settle();
		// The refusal is counted; its error and its exit are not the turn's.
		expect(names()).toEqual(['session-id', 'turn-refused']);
		expect(ended[0]).toMatchObject({ refusal: REFUSED, sessionId: 'sess-1', succeeded: false });
		expect(respawned).toHaveBeenCalledOnce();

		manager.emit('spawn', ID);
		manager.emit('data', ID, 'answer');
		end(0);
		await settle();
		expect(seen.slice(2)).toEqual([
			['data', 'answer'],
			['exit', 0],
		]);
		expect(ended[1]).toMatchObject({ succeeded: true });
	});

	it('goes on to the last attempt when the second does not start, and lets that one speak live', async () => {
		const { respawned } = start(
			[attempt('refusal-model'), attempt('own-fallback')],
			async ({ kind }) => {
				if (kind === 'refusal-model') throw new Error('source is down');
				return { success: true };
			}
		);
		refuse();
		await settle();
		expect(respawned).toHaveBeenCalledTimes(2);
		manager.emit('data', ID, 'answer');
		expect(seen.at(-1)).toEqual(['data', 'answer']);
		end(0);
		expect(names().filter((event) => event === 'exit')).toHaveLength(1);
	});

	it('releases the refused ending when nothing follows it', async () => {
		start([]);
		refuse();
		await settle();
		expect(names()).toEqual(['session-id', 'turn-refused', 'data', 'agent-error', 'exit']);
	});

	it('hears an attempt that ends while it is being started', async () => {
		start([attempt('refusal-model')], async () => {
			manager.emit('data', ID, 'answer');
			end(0);
			return { success: true };
		});
		refuse();
		await settle();
		expect(seen.slice(2)).toEqual([
			['data', 'answer'],
			['exit', 0],
		]);
	});

	it('keeps a session of another provider from the listeners', async () => {
		start([attempt('refusal-model', 'codex')]);
		refuse();
		await settle();
		manager.emit('session-id', ID, 'codex-thread');
		expect(seen).not.toContainEqual(['session-id', 'codex-thread']);
	});

	it.each(['kill', 'interrupt'] as const)(
		'a %s between two processes ends the turn as stopped and starts nothing more',
		async (stop) => {
			const { respawned } = start([attempt('refusal-model'), attempt('own-fallback')], async () => {
				expect(manager[stop](ID)).toBe(true);
				throw new Error('aborted');
			});
			const outcomes: unknown[] = [];
			manager.on('exit', (_id, _code, _signal, settlement) => outcomes.push(settlement?.outcome));
			refuse();
			await settle();
			expect(respawned).toHaveBeenCalledOnce();
			expect(outcomes).toEqual(['interrupted']);
			expect(names()).not.toContain('agent-error');
		}
	);

	it('forgets a turn whose first process did not start', () => {
		spawnProcess.mockReturnValue({ pid: -1, success: false });
		start([attempt('refusal-model')]);
		refuse();
		expect(names()).toContain('exit');
	});
});

describe('refusal hold over real processes', () => {
	it('ends one turn on the second process, which runs under the same id', async () => {
		const manager = new ProcessManager();
		const line = (record: Record<string, unknown>) =>
			`console.log(${JSON.stringify(JSON.stringify(record))});`;
		const childOf = (script: string): ProcessConfig => ({
			sessionId: ID,
			toolType: 'claude-code',
			cwd: process.cwd(),
			command: process.execPath,
			args: ['-e', script, '--', '--output-format', 'stream-json'],
			prompt: 'p',
		});
		const refused =
			line({ type: 'assistant', session_id: 's1', message: { id: 'm1', stop_reason: 'refusal' } }) +
			line({ type: 'result', is_error: true, result: 'refused', session_id: 's1' }) +
			'process.exitCode = 1;';
		const answered = line({ type: 'result', is_error: false, result: 'blue', session_id: 's1' });

		const events: string[] = [];
		manager.on('data', (_id, text) => events.push(`data:${text}`));
		manager.on('agent-error', () => events.push('agent-error'));
		const exited = new Promise<number>((resolve) =>
			manager.on('exit', (_id, code) => {
				events.push('exit');
				resolve(code);
			})
		);
		const steps = [attempt('refusal-model')];
		manager.spawn({
			...childOf(refused),
			refusalSideStep: {
				provider: 'claude-code',
				sideStep: { first: attempt('own'), next: async () => steps.shift() ?? null },
				respawn: async () => manager.spawn(childOf(answered)),
			},
		});
		expect(await exited).toBe(0);
		expect(events).toEqual(['data:blue', 'exit']);
		expect(manager.get(ID)).toBeUndefined();
	});
});
