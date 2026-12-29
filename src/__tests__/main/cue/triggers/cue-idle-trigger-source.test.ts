import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createCueIdleTriggerSource } from '../../../../main/cue/triggers/cue-idle-trigger-source';
import {
	IDLE_FIRE_GRACE_MS,
	IDLE_SAMPLE_MS,
	installCueIdleMonitor,
	resetCueIdleMonitorForTests,
	type AgentWorkItem,
} from '../../../../main/cue/cue-idle-monitor';
import type { CueEvent, CueSubscription } from '../../../../main/cue/cue-types';
import type { CueTriggerSourceContext } from '../../../../main/cue/triggers/cue-trigger-source';

const MINUTE = 60_000;

describe('cue-idle-trigger-source', () => {
	/** What each agent is doing right now. */
	let work: Record<string, AgentWorkItem[]>;

	function makeSource(sub: Partial<CueSubscription> = {}, agentId = 'agent-1') {
		const emit = vi.fn<(event: CueEvent) => void>();
		const onLog = vi.fn();
		const source = createCueIdleTriggerSource({
			session: { id: agentId, name: agentId },
			subscription: { name: 'idle', event: 'agent.idle', enabled: true, prompt: 'p', ...sub },
			registry: {},
			enabled: () => true,
			onLog,
			emit,
		} as unknown as CueTriggerSourceContext);
		return { source: source!, emit, onLog };
	}

	/** Let the agent do `items` long enough to be sampled, then finish. */
	function doWork(items: AgentWorkItem[], agentId = 'agent-1') {
		work[agentId] = items;
		vi.advanceTimersByTime(IDLE_SAMPLE_MS);
		work[agentId] = [];
		vi.advanceTimersByTime(IDLE_SAMPLE_MS);
	}

	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-12-27T08:00:00.000Z'));
		work = {};
		installCueIdleMonitor((agentId) => work[agentId] ?? []);
	});

	afterEach(() => {
		resetCueIdleMonitorForTests();
		vi.useRealTimers();
	});

	it('fires once when work ends and stays ended, then again after more work', () => {
		const { source, emit } = makeSource({ idle_minutes: 2 });
		source.start();
		doWork([{ key: 'turn:1' }]);

		vi.advanceTimersByTime(2 * MINUTE - IDLE_SAMPLE_MS);
		expect(emit).not.toHaveBeenCalled();
		vi.advanceTimersByTime(IDLE_SAMPLE_MS);
		expect(emit).toHaveBeenCalledTimes(1);
		expect(emit.mock.calls[0][0]).toMatchObject({
			type: 'agent.idle',
			payload: { idle_minutes: 2, idle_since: '2026-12-27T08:00:10.000Z' },
		});

		vi.advanceTimersByTime(60 * MINUTE);
		expect(emit).toHaveBeenCalledTimes(1);

		doWork([{ key: 'turn:2' }]);
		vi.advanceTimersByTime(2 * MINUTE);
		expect(emit).toHaveBeenCalledTimes(2);
	});

	it('does not fire for an agent that was idle when the subscription started', () => {
		const { source, emit } = makeSource();
		source.start();
		vi.advanceTimersByTime(60 * MINUTE);
		expect(emit).not.toHaveBeenCalled();
	});

	it('waits until every kind of work is gone, and restarts the clock on new work', () => {
		const { source, emit } = makeSource();
		source.start();
		work['agent-1'] = [{ key: 'turn:1' }, { key: 'queued:a' }];
		vi.advanceTimersByTime(IDLE_SAMPLE_MS);
		work['agent-1'] = [{ key: 'queued:a' }];
		vi.advanceTimersByTime(10 * MINUTE);
		expect(emit).not.toHaveBeenCalled();

		work['agent-1'] = [];
		vi.advanceTimersByTime(MINUTE / 2);
		doWork([{ key: 'turn:2' }]);
		vi.advanceTimersByTime(MINUTE / 2);
		expect(emit).not.toHaveBeenCalled();
		vi.advanceTimersByTime(MINUTE / 2);
		expect(emit).toHaveBeenCalledTimes(1);
	});

	describe('loop guard', () => {
		it('does not re-arm on the Cue run it started', () => {
			const { source, emit } = makeSource();
			source.start();
			doWork([{ key: 'turn:1' }]);
			vi.advanceTimersByTime(MINUTE);
			expect(emit).toHaveBeenCalledTimes(1);

			work['agent-1'] = [{ key: 'cue-run:1', fromIdleTrigger: true }];
			vi.advanceTimersByTime(10 * MINUTE);
			work['agent-1'] = [];
			vi.advanceTimersByTime(60 * MINUTE);
			expect(emit).toHaveBeenCalledTimes(1);
		});

		it('does not re-arm on a long turn or an Auto Run that its run started', () => {
			const { source, emit } = makeSource();
			source.start();
			doWork([{ key: 'turn:1' }]);
			vi.advanceTimersByTime(MINUTE);

			work['agent-1'] = [{ key: 'cue-run:1', fromIdleTrigger: true }];
			vi.advanceTimersByTime(MINUTE);
			// The run ends; what it started goes on far past the grace.
			work['agent-1'] = [{ key: 'turn:2' }, { key: 'autorun' }];
			vi.advanceTimersByTime(30 * MINUTE);
			work['agent-1'] = [];
			vi.advanceTimersByTime(60 * MINUTE);
			expect(emit).toHaveBeenCalledTimes(1);
		});

		it('does not re-arm on a turn delivered by a send run too short to be sampled', () => {
			const { source, emit } = makeSource();
			source.start();
			doWork([{ key: 'turn:1' }]);
			vi.advanceTimersByTime(MINUTE);
			expect(emit).toHaveBeenCalledTimes(1);
			doWork([{ key: 'turn:2' }]);
			vi.advanceTimersByTime(60 * MINUTE);
			expect(emit).toHaveBeenCalledTimes(1);
		});

		it('covers the agent a maestro-cli send command delivers to', () => {
			const a = makeSource({
				action: 'command',
				command: { mode: 'cli', cli: { command: 'send', target: 'agent-2' } },
			});
			const b = makeSource({}, 'agent-2');
			a.source.start();
			b.source.start();
			doWork([{ key: 'turn:1' }]);
			vi.advanceTimersByTime(MINUTE);
			expect(a.emit).toHaveBeenCalledTimes(1);

			doWork([{ key: 'turn:sent' }], 'agent-2');
			vi.advanceTimersByTime(60 * MINUTE);
			expect(b.emit).not.toHaveBeenCalled();
		});

		it('re-arms on a Cue run of another trigger, even inside the grace', () => {
			const { source, emit } = makeSource();
			source.start();
			doWork([{ key: 'turn:1' }]);
			vi.advanceTimersByTime(MINUTE);
			doWork([{ key: 'cue-run:heartbeat', fromIdleTrigger: false }]);
			vi.advanceTimersByTime(MINUTE);
			expect(emit).toHaveBeenCalledTimes(2);
		});

		it('re-arms on a turn that begins after the grace', () => {
			const { source, emit } = makeSource();
			source.start();
			doWork([{ key: 'turn:1' }]);
			vi.advanceTimersByTime(MINUTE + IDLE_FIRE_GRACE_MS + IDLE_SAMPLE_MS);
			doWork([{ key: 'turn:2' }]);
			vi.advanceTimersByTime(MINUTE);
			expect(emit).toHaveBeenCalledTimes(2);
		});

		it('lets a longer subscription wait out the run a shorter one started', () => {
			const short = makeSource({ name: 'short', idle_minutes: 1 });
			const long = makeSource({ name: 'long', idle_minutes: 3 });
			short.source.start();
			long.source.start();
			doWork([{ key: 'turn:1' }]);
			vi.advanceTimersByTime(MINUTE);
			work['agent-1'] = [{ key: 'cue-run:1', fromIdleTrigger: true }];
			vi.advanceTimersByTime(10 * MINUTE);
			expect(long.emit).not.toHaveBeenCalled();
			work['agent-1'] = [];
			vi.advanceTimersByTime(IDLE_SAMPLE_MS);
			expect(long.emit).toHaveBeenCalledTimes(1);
			expect(short.emit).toHaveBeenCalledTimes(1);
		});
	});

	describe('cue.yaml reload', () => {
		it('does not fire again for a period it already fired for', () => {
			const first = makeSource();
			first.source.start();
			doWork([{ key: 'turn:1' }]);
			vi.advanceTimersByTime(MINUTE);
			expect(first.emit).toHaveBeenCalledTimes(1);

			first.source.stop();
			const second = makeSource();
			second.source.start();
			vi.advanceTimersByTime(60 * MINUTE);
			expect(second.emit).not.toHaveBeenCalled();
		});

		it('still fires for a period that was counting down', () => {
			const first = makeSource({ idle_minutes: 5 });
			first.source.start();
			doWork([{ key: 'turn:1' }]);
			vi.advanceTimersByTime(2 * MINUTE);
			first.source.stop();

			const second = makeSource({ idle_minutes: 5 });
			second.source.start();
			expect(second.source.nextTriggerAt()).toBe(new Date('2026-12-27T08:05:10.000Z').getTime());
			vi.advanceTimersByTime(3 * MINUTE);
			expect(second.emit).toHaveBeenCalledTimes(1);
		});
	});

	it('stops sampling when the last subscription stops', () => {
		const { source } = makeSource();
		source.start();
		expect(vi.getTimerCount()).toBe(1);
		source.stop();
		expect(vi.getTimerCount()).toBe(0);
	});

	it('warns and stays off when nothing can report agent activity', () => {
		resetCueIdleMonitorForTests();
		const { source, onLog } = makeSource();
		expect(source).toBeNull();
		expect(onLog).toHaveBeenCalledWith('warn', expect.stringContaining('will not fire'));
	});
});
