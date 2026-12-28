/**
 * Tests for the wake-stall guard: after a real sleep, a turn that was waiting
 * on the model and stays silent is failed so Agent Resilience can recover it;
 * anything that shows a sign of life, or was busy in a local tool, is left alone.
 */

import { EventEmitter } from 'events';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
	createWakeStallGuard,
	WAKE_STALL_GRACE_MS,
	WAKE_STALL_MIN_SLEEP_MS,
	WAKE_STALL_MESSAGE,
	type WakeStallProcessSource,
} from '../../../main/process-manager/wake-stall-guard';
import type { AgentError, ManagedProcess } from '../../../main/process-manager/types';

const NOW = 1_000_000_000;
const SLEPT = 10 * 60 * 1000;

class FakeProcessManager extends EventEmitter implements WakeStallProcessSource {
	processes = new Map<string, ManagedProcess>();
	failed: Array<{ sessionId: string; error: AgentError }> = [];

	getAll() {
		return [...this.processes.values()];
	}
	get(sessionId: string) {
		return this.processes.get(sessionId);
	}
	failStalledTurn(sessionId: string, error: AgentError) {
		this.failed.push({ sessionId, error });
		this.processes.delete(sessionId);
		return true;
	}
	add(sessionId: string, overrides: Partial<ManagedProcess> = {}): ManagedProcess {
		const proc = {
			sessionId,
			toolType: 'claude-code',
			cwd: '/tmp',
			pid: 1,
			isTerminal: false,
			startTime: NOW - SLEPT - 5000,
			...overrides,
		} as ManagedProcess;
		this.processes.set(sessionId, proc);
		return proc;
	}
}

const logger = { info: vi.fn(), warn: vi.fn() };

function setup() {
	const pm = new FakeProcessManager();
	const guard = createWakeStallGuard({ processManager: pm, logger, now: () => NOW });
	return { pm, guard };
}

beforeEach(() => {
	vi.useFakeTimers();
	logger.info.mockClear();
	logger.warn.mockClear();
});

describe('createWakeStallGuard', () => {
	it('fails a chat turn that stays silent past the grace period', () => {
		const { pm, guard } = setup();
		pm.add('agent-1-ai-tab-1');

		guard.noteResume(SLEPT);
		expect(guard.watching()).toEqual(['agent-1-ai-tab-1']);

		vi.advanceTimersByTime(WAKE_STALL_GRACE_MS - 1);
		expect(pm.failed).toHaveLength(0);
		vi.advanceTimersByTime(1);

		expect(pm.failed).toHaveLength(1);
		expect(pm.failed[0].sessionId).toBe('agent-1-ai-tab-1');
		expect(pm.failed[0].error).toMatchObject({
			type: 'network_error',
			message: WAKE_STALL_MESSAGE,
			recoverable: true,
			agentId: 'claude-code',
			interruption: 'system-sleep',
		});
	});

	it('also covers Auto Run task processes', () => {
		const { pm, guard } = setup();
		pm.add('agent-1-batch-1700000000000');
		guard.noteResume(SLEPT);
		vi.advanceTimersByTime(WAKE_STALL_GRACE_MS);
		expect(pm.failed.map((f) => f.sessionId)).toEqual(['agent-1-batch-1700000000000']);
	});

	it.each(['data', 'thinking-chunk', 'tool-execution', 'usage', 'raw-stdout', 'stderr'])(
		'drops the probe when the turn emits %s after wake',
		(event) => {
			const { pm, guard } = setup();
			pm.add('agent-1-ai-tab-1');
			guard.noteResume(SLEPT);

			pm.emit(event, 'agent-1-ai-tab-1', 'x');
			expect(guard.watching()).toEqual([]);

			vi.advanceTimersByTime(WAKE_STALL_GRACE_MS);
			expect(pm.failed).toHaveLength(0);
			// Listeners are detached once nothing is watched.
			expect(pm.listenerCount(event)).toBe(0);
		}
	);

	it('ignores sleeps too short to have dropped the connection', () => {
		const { pm, guard } = setup();
		pm.add('agent-1-ai-tab-1');
		guard.noteResume(WAKE_STALL_MIN_SLEEP_MS - 1);
		expect(guard.watching()).toEqual([]);
	});

	it('leaves a turn that was running a local tool alone', () => {
		const { pm, guard } = setup();
		pm.add('agent-1-ai-tab-1', { emittedToolCallIds: new Set(['toolu_1']) });
		guard.noteResume(SLEPT);
		expect(guard.watching()).toEqual([]);
	});

	it('skips finished, failed and stopped turns', () => {
		const { pm, guard } = setup();
		pm.add('a-ai-t1', { resultEmitted: true });
		pm.add('a-ai-t2', { errorEmitted: true });
		pm.add('a-ai-t3', { interrupted: true });
		guard.noteResume(SLEPT);
		expect(guard.watching()).toEqual([]);
	});

	it('skips turns that started after the machine went to sleep', () => {
		const { pm, guard } = setup();
		pm.add('agent-1-ai-tab-1', { startTime: NOW - 1000 });
		guard.noteResume(SLEPT);
		expect(guard.watching()).toEqual([]);
	});

	it('skips terminals, group chat, consults and background helpers', () => {
		const { pm, guard } = setup();
		pm.add('agent-1-terminal-1', { isTerminal: true });
		pm.add('agent-1-ai-tab-2', { isTerminal: true });
		pm.add('group-chat-0f0f0f0f-0000-0000-0000-000000000000-open-ai-bot-1');
		pm.add('cross-agent-req-1');
		pm.add('agent-1-synopsis-1700000000000');
		guard.noteResume(SLEPT);
		expect(guard.watching()).toEqual([]);
	});

	it('does not fail a turn whose process was replaced during the grace period', () => {
		const { pm, guard } = setup();
		pm.add('agent-1-ai-tab-1');
		guard.noteResume(SLEPT);
		// The user stopped and resent: same id, a different process.
		pm.add('agent-1-ai-tab-1', { startTime: NOW + 1000 });
		vi.advanceTimersByTime(WAKE_STALL_GRACE_MS);
		expect(pm.failed).toHaveLength(0);
	});

	it('does not fail a turn that finished during the grace period without output events', () => {
		const { pm, guard } = setup();
		const proc = pm.add('agent-1-ai-tab-1');
		guard.noteResume(SLEPT);
		proc.resultEmitted = true;
		vi.advanceTimersByTime(WAKE_STALL_GRACE_MS);
		expect(pm.failed).toHaveLength(0);
	});

	it('cancels the probe when the machine sleeps again', () => {
		const { pm, guard } = setup();
		pm.add('agent-1-ai-tab-1');
		guard.noteResume(SLEPT);
		guard.noteSuspend();
		expect(guard.watching()).toEqual([]);
		vi.advanceTimersByTime(WAKE_STALL_GRACE_MS);
		expect(pm.failed).toHaveLength(0);
	});

	it('restarts the grace period on a second wake instead of stacking timers', () => {
		const { pm, guard } = setup();
		pm.add('agent-1-ai-tab-1');
		guard.noteResume(SLEPT);
		vi.advanceTimersByTime(WAKE_STALL_GRACE_MS / 2);
		guard.noteResume(SLEPT);
		vi.advanceTimersByTime(WAKE_STALL_GRACE_MS / 2);
		expect(pm.failed).toHaveLength(0);
		vi.advanceTimersByTime(WAKE_STALL_GRACE_MS / 2);
		expect(pm.failed).toHaveLength(1);
	});
});
