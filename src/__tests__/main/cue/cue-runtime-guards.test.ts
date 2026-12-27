/**
 * Unit tests for CB-03-02 (PR-2B): runtime runaway/cost/rate/file-watcher guards,
 * outbound notify webhook SSRF + DNS IP pinning, and fan-in/filter/manual-trigger/poller fixes
 * (F-05, F-10, F-12, F-14, F-15, F-16, PM-08).
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
	CueRuntimeGuards,
	DEFAULT_CIRCUIT_BREAKER_COOLDOWN_MS,
} from '../../../main/cue/policy/cue-runtime-guards';
import { createCueRunManager, type CueRunManagerDeps } from '../../../main/cue/cue-run-manager';
import { createCueDispatchService } from '../../../main/cue/cue-dispatch-service';
import { createCueCompletionService } from '../../../main/cue/cue-completion-service';
import { extractRunBudgetContribution } from '../../../main/cue/stats/cue-token-accessor';
import {
	detectCueSubscriptionCycles,
	validateCueConfigDocument,
	validateSettings,
} from '../../../main/cue/config/cue-config-validator';
import { getCueBoundaryPresetConfig } from '../../../shared/cue/policy-registry';
import { setDesktopCuePolicyService } from '../../../main/cue/policy/cue-policy-runtime';
import type { CuePolicyService } from '../../../main/cue/policy/cue-policy-service';
import { setInstalledCueEnterprisePolicyProvider } from '../../../main/enterprise/cue-policy';
import { resolveSusFactorMaxChars } from '../../../main/cue/cue-susfactor';
import {
	createCueFileWatcher,
	CUE_WATCH_SKIPPED_DIR_NAMES,
	resolveFileWatcherDebounceMs,
} from '../../../main/cue/cue-file-watcher';
import {
	createCueNotifyWebhook,
	createPinnedWebhookAgent,
	CueNotifyWebhookSsrfError,
	isPrivateOrReservedIp,
	parseNotifyWebhookUrl,
	resolveAndValidateWebhookTarget,
	type CueExternalNotification,
} from '../../../main/cue/cue-notify-webhook';
import {
	createCueFanInTracker,
	makeFanInKey,
	parseFanInKey,
} from '../../../main/cue/cue-fan-in-tracker';
import { createCueCleanupService } from '../../../main/cue/cue-cleanup-service';
import { createCueSessionRegistry } from '../../../main/cue/cue-session-registry';
import { resolveSourceOutputMaxChars } from '../../../main/cue/cue-output-filter';
import { buildCueTemplateContext } from '../../../main/cue/cue-template-context-builder';
import { matchesFilter } from '../../../main/cue/cue-filter';
import { GITHUB_CLI_MAX_BUFFER_BYTES } from '../../../main/cue/cue-github-poller';
import {
	createCueEvent,
	type CueConfig,
	type CueRunResult,
	type CueSettings,
	type CueSubscription,
} from '../../../main/cue/cue-types';
import { CueEngine } from '../../../main/cue/cue-engine';
import { createMockSession, createMockDeps, createMockConfig, makeSub } from './cue-test-helpers';
import * as yamlLoader from '../../../main/cue/cue-yaml-loader';

function makeRunResult(overrides: Partial<CueRunResult> = {}): CueRunResult {
	const now = new Date().toISOString();
	return {
		runId: 'run-1',
		sessionId: 's1',
		sessionName: 'Agent 1',
		subscriptionName: 'sub-1',
		event: createCueEvent('time.heartbeat', 'sub-1', {}),
		status: 'completed',
		stdout: 'ok',
		stderr: '',
		exitCode: 0,
		durationMs: 100,
		startedAt: now,
		endedAt: now,
		...overrides,
	};
}

describe('CB-03-02: CueRuntimeGuards & CueRunManager enforcement (F-05, PM-08)', () => {
	it('enforces max_global_concurrent across sessions and drains waiting sessions on slot release', async () => {
		const guards = new CueRuntimeGuards();
		const started: Array<{ sessionId: string; runId: string }> = [];
		const resolvers: Array<() => void> = [];

		const settings: CueSettings = {
			max_concurrent: 2,
			max_global_concurrent: 2,
			queue_size: 10,
			timeout_minutes: 30,
		};

		const deps: CueRunManagerDeps = {
			getSessions: () => [
				{ id: 's1', name: 'Session 1' },
				{ id: 's2', name: 'Session 2' },
			],
			getSessionSettings: () => settings,
			runtimeGuards: guards,
			onCueRun: vi.fn(async (req) => {
				started.push({ sessionId: req.sessionId, runId: req.runId });
				await new Promise<void>((resolve) => {
					resolvers.push(resolve);
				});
				return makeRunResult({ runId: req.runId, sessionId: req.sessionId });
			}),
			onLog: vi.fn(),
			onRunCompleted: vi.fn(),
			onRunStopped: vi.fn(),
		};

		const manager = createCueRunManager(deps);
		const ev1 = createCueEvent('file.changed', 'a', { path: 'a.ts' });
		const ev2 = createCueEvent('file.changed', 'b', { path: 'b.ts' });
		const ev3 = createCueEvent('file.changed', 'c', { path: 'c.ts' });

		manager.execute('s1', 'p1', ev1, 'sub-a');
		manager.execute('s1', 'p2', ev2, 'sub-b');
		// Global cap (2) is now full even though s2 has 0 active runs.
		manager.execute('s2', 'p3', ev3, 'sub-c');

		await vi.waitFor(() => expect(started).toHaveLength(2));
		expect(started.map((r) => r.sessionId)).toEqual(['s1', 's1']);
		expect(manager.getQueueStatus().get('s2')).toBe(1);

		// Completing one run on s1 frees a global slot and drains s2's queued run.
		resolvers[0]();
		await vi.waitFor(() => expect(started).toHaveLength(3));
		expect(started[2].sessionId).toBe('s2');

		resolvers[1]();
		resolvers[2]();
		await manager.whenIdle();
	});

	it('pauses fan-out / chained dispatches once max_chain_runs is reached for a chainRootId', async () => {
		const guards = new CueRuntimeGuards();
		const onLog = vi.fn();
		const onCueRun = vi.fn(async (req) =>
			makeRunResult({ runId: req.runId, sessionId: req.sessionId })
		);

		const manager = createCueRunManager({
			getSessions: () => [{ id: 's1', name: 'S1' }],
			getSessionSettings: () => ({
				max_concurrent: 10,
				max_chain_runs: 3,
				queue_size: 10,
			}),
			runtimeGuards: guards,
			onCueRun,
			onLog,
			onRunCompleted: vi.fn(),
			onRunStopped: vi.fn(),
		});

		const ev = createCueEvent('agent.completed', 'hop', {});
		// Simulate root + 2 descendants sharing chainRootId 'root-1' -> 3 runs allowed.
		expect(
			manager.execute(
				's1',
				'hop1',
				ev,
				'sub-1',
				undefined,
				1,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				'root-1'
			)
		).toBe(true);
		expect(
			manager.execute(
				's1',
				'hop2',
				ev,
				'sub-2',
				undefined,
				1,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				'root-1'
			)
		).toBe(true);
		expect(
			manager.execute(
				's1',
				'hop3',
				ev,
				'sub-3',
				undefined,
				1,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				'root-1'
			)
		).toBe(true);

		// 4th dispatch in the same chain is refused and logged.
		const fourth = manager.execute(
			's1',
			'hop4',
			ev,
			'sub-4',
			undefined,
			2,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			'root-1'
		);
		expect(fourth).toBe(false);
		expect(onLog).toHaveBeenCalledWith('error', expect.stringContaining('max_chain_runs (3)'));

		await manager.whenIdle();
		expect(onCueRun).toHaveBeenCalledTimes(3);
	});

	it('enforces per-subscription max_runs_per_hour sliding-window rate limit', async () => {
		const guards = new CueRuntimeGuards();
		const onLog = vi.fn();
		const onCueRun = vi.fn(async (req) =>
			makeRunResult({ runId: req.runId, sessionId: req.sessionId })
		);

		const manager = createCueRunManager({
			getSessions: () => [{ id: 's1', name: 'S1' }],
			getSessionSettings: () => ({
				max_concurrent: 4,
				max_runs_per_hour: 2,
				queue_size: 5,
			}),
			runtimeGuards: guards,
			onCueRun,
			onLog,
			onRunCompleted: vi.fn(),
			onRunStopped: vi.fn(),
		});

		const ev = createCueEvent('time.heartbeat', 'hourly-sub', {});
		expect(manager.execute('s1', 'p', ev, 'hourly-sub')).toBe(true);
		await manager.whenIdle();
		expect(manager.execute('s1', 'p', ev, 'hourly-sub')).toBe(true);
		await manager.whenIdle();

		// 3rd run within the same hour is refused.
		expect(manager.execute('s1', 'p', ev, 'hourly-sub')).toBe(false);
		expect(onLog).toHaveBeenCalledWith('warn', expect.stringContaining('rate limit exceeded'));
		expect(onCueRun).toHaveBeenCalledTimes(2);
	});

	it('trips consecutive-failure circuit breaker after 5 failures and recovers on manual success', async () => {
		const guards = new CueRuntimeGuards();
		const onLog = vi.fn();
		const onCircuitBreakerTripped = vi.fn();
		let nextStatus: 'failed' | 'completed' = 'failed';

		const onCueRun = vi.fn(async (req) =>
			makeRunResult({
				runId: req.runId,
				sessionId: req.sessionId,
				status: nextStatus,
				exitCode: nextStatus === 'completed' ? 0 : 1,
			})
		);

		const manager = createCueRunManager({
			getSessions: () => [{ id: 's1', name: 'S1' }],
			getSessionSettings: () => ({
				max_concurrent: 1,
				queue_size: 5,
				circuit_breaker_failures: 5,
			}),
			runtimeGuards: guards,
			onCueRun,
			onLog,
			onRunCompleted: vi.fn(),
			onRunStopped: vi.fn(),
			onCircuitBreakerTripped,
		});

		const autoEvent = createCueEvent('time.heartbeat', 'flaky', {});
		for (let i = 0; i < 5; i++) {
			expect(manager.execute('s1', 'p', autoEvent, 'flaky')).toBe(true);
			await manager.whenIdle();
		}

		expect(onCircuitBreakerTripped).toHaveBeenCalledTimes(1);
		expect(onCircuitBreakerTripped).toHaveBeenCalledWith(
			expect.objectContaining({
				sessionId: 's1',
				subscriptionName: 'flaky',
				consecutiveFailures: 5,
			})
		);

		// 6th automated fire is auto-paused by circuit breaker.
		expect(manager.execute('s1', 'p', autoEvent, 'flaky')).toBe(false);
		expect(onCueRun).toHaveBeenCalledTimes(5);

		// Operator manual probe bypasses cooldown and succeeds -> breaker resets.
		nextStatus = 'completed';
		const manualEvent = createCueEvent('time.heartbeat', 'flaky', { manual: true });
		expect(manager.execute('s1', 'p', manualEvent, 'flaky')).toBe(true);
		await manager.whenIdle();
		expect(onCueRun).toHaveBeenCalledTimes(6);

		// Automated runs resume once breaker is reset.
		expect(manager.execute('s1', 'p', autoEvent, 'flaky')).toBe(true);
		await manager.whenIdle();
		expect(onCueRun).toHaveBeenCalledTimes(7);
	});

	it.each([
		['the cue.yaml circuit_breaker_cooldown_minutes', 2, 2 * 60_000],
		[
			'the default cooldown when cue.yaml sets none',
			undefined,
			DEFAULT_CIRCUIT_BREAKER_COOLDOWN_MS,
		],
	] as const)(
		'pauses a tripped subscription for %s',
		async (_label, cooldownMinutes, expectedMs) => {
			const onCircuitBreakerTripped = vi.fn();
			const manager = createCueRunManager({
				getSessions: () => [{ id: 's1', name: 'S1' }],
				getSessionSettings: () => ({
					max_concurrent: 1,
					queue_size: 5,
					circuit_breaker_failures: 1,
					...(cooldownMinutes === undefined
						? {}
						: { circuit_breaker_cooldown_minutes: cooldownMinutes }),
				}),
				runtimeGuards: new CueRuntimeGuards(),
				onCueRun: vi.fn(async (req) =>
					makeRunResult({
						runId: req.runId,
						sessionId: req.sessionId,
						status: 'failed',
						exitCode: 1,
					})
				),
				onLog: vi.fn(),
				onRunCompleted: vi.fn(),
				onRunStopped: vi.fn(),
				onCircuitBreakerTripped,
			});

			const before = Date.now();
			expect(
				manager.execute('s1', 'p', createCueEvent('time.heartbeat', 'flaky', {}), 'flaky')
			).toBe(true);
			await manager.whenIdle();
			const after = Date.now();

			expect(onCircuitBreakerTripped).toHaveBeenCalledTimes(1);
			const { cooldownUntil } = onCircuitBreakerTripped.mock.calls[0][0] as {
				cooldownUntil: number;
			};
			expect(cooldownUntil).toBeGreaterThanOrEqual(before + expectedMs);
			expect(cooldownUntil).toBeLessThanOrEqual(after + expectedMs);
		}
	);

	it('enforces rolling 24h max_cost_usd_per_day AND deterministic max_tokens_per_day fallback (PM-08)', async () => {
		// 1. USD spend cap path
		const usdGuards = new CueRuntimeGuards();
		const usdLog = vi.fn();
		const usdManager = createCueRunManager({
			getSessions: () => [{ id: 's1', name: 'S1' }],
			getSessionSettings: () => ({
				max_concurrent: 1,
				queue_size: 5,
				max_cost_usd_per_day: 2.0,
			}),
			runtimeGuards: usdGuards,
			onCueRun: vi.fn(async (req) =>
				makeRunResult({
					runId: req.runId,
					usage: { inputTokens: 1000, outputTokens: 500, totalCostUsd: 2.25 },
				})
			),
			onLog: usdLog,
			onRunCompleted: vi.fn(),
			onRunStopped: vi.fn(),
		});

		const ev = createCueEvent('time.heartbeat', 'expensive', {});
		expect(usdManager.execute('s1', 'p', ev, 'expensive')).toBe(true);
		await usdManager.whenIdle();
		expect(usdManager.execute('s1', 'p', ev, 'expensive')).toBe(false);
		expect(usdLog).toHaveBeenCalledWith(
			'warn',
			expect.stringContaining('Daily Cue spend cap reached')
		);

		// 2. Deterministic token fallback when provider omits totalCostUsd
		const sample = extractRunBudgetContribution({
			inputTokens: 6000,
			outputTokens: 4000,
			cacheReadInputTokens: 500,
			cacheCreationInputTokens: 250,
		});
		expect(sample).toEqual({ costUsd: null, totalTokens: 10_750 });

		const tokenGuards = new CueRuntimeGuards();
		const tokenLog = vi.fn();
		const tokenManager = createCueRunManager({
			getSessions: () => [{ id: 's1', name: 'S1' }],
			getSessionSettings: () => ({
				max_concurrent: 1,
				queue_size: 5,
				max_cost_usd_per_day: 50,
				max_tokens_per_day: 10_000,
			}),
			runtimeGuards: tokenGuards,
			onCueRun: vi.fn(async (req) =>
				makeRunResult({
					runId: req.runId,
					// No totalCostUsd (local model / Codex / Claude TUI / SSH stream)
					usage: { inputTokens: 7000, outputTokens: 4000 },
				})
			),
			onLog: tokenLog,
			onRunCompleted: vi.fn(),
			onRunStopped: vi.fn(),
		});

		expect(tokenManager.execute('s1', 'p', ev, 'local-model-sub')).toBe(true);
		await tokenManager.whenIdle();
		expect(tokenManager.execute('s1', 'p', ev, 'local-model-sub')).toBe(false);
		expect(tokenLog).toHaveBeenCalledWith(
			'warn',
			expect.stringContaining('Daily Cue token budget cap reached')
		);
	});

	it('honors configurable max_output_chars (up to 100K) and webhook_body_max_chars', () => {
		expect(resolveSourceOutputMaxChars(undefined)).toBe(5_000);
		expect(resolveSourceOutputMaxChars({ max_output_chars: 40_000 })).toBe(40_000);
		expect(resolveSourceOutputMaxChars({ source_output_max_chars: 150_000 })).toBe(100_000);

		const bigBody = 'x'.repeat(50_000);
		const event = createCueEvent('webhook.received', 'hook', { body: bigBody });
		const sub: CueSubscription = {
			name: 'hook',
			event: 'webhook.received',
			enabled: true,
			prompt: 'handle',
			webhook_body_max_chars: 30_000,
		};
		const ctx = buildCueTemplateContext(event, sub, 'run-1', { susfactorEnabled: false });
		expect(ctx.webhookBody?.length).toBeGreaterThan(25_000);
		expect(ctx.webhookBody?.length).toBeLessThanOrEqual(30_020);
		expect(ctx.webhookBody).toContain('(truncated)');
	});
});

describe('Issue #2381: daily spend cap vs zero-cost shell runs and granted waivers', () => {
	function makeCappedManager(guards: CueRuntimeGuards, holds: string[]) {
		const started: string[] = [];
		const manager = createCueRunManager({
			getSessions: () => [{ id: 's1', name: 'Session 1' }],
			getSessionSettings: () => ({ max_concurrent: 5, queue_size: 5, max_cost_usd_per_day: 1 }),
			runtimeGuards: guards,
			onQueuedGuardHold: (hit) => holds.push(`${hit.guardKind}:${hit.subscriptionName}`),
			onCueRun: vi.fn(async (req) => {
				started.push(req.subscriptionName);
				return makeRunResult({ runId: req.runId, sessionId: req.sessionId });
			}),
			onLog: vi.fn(),
			onRunCompleted: vi.fn(),
			onRunStopped: vi.fn(),
		});
		return { manager, started };
	}

	it('admits a shell command run past the USD cap but still blocks prompt and cli runs', async () => {
		const guards = new CueRuntimeGuards();
		guards.recordUsage({ costUsd: 5, totalTokens: 1000 });
		const holds: string[] = [];
		const { manager, started } = makeCappedManager(guards, holds);
		const ev = () => createCueEvent('time.heartbeat', 'poll', {});

		manager.execute('s1', '', ev(), 'shell-poll', undefined, 0, undefined, 'command', {
			mode: 'shell',
			shell: 'echo hi',
		});
		manager.execute('s1', 'summarize', ev(), 'agent-prompt');
		manager.execute('s1', '', ev(), 'cli-send', undefined, 0, undefined, 'command', {
			mode: 'cli',
			cli: { command: 'send', target: 'other', message: 'hi' },
		});

		await manager.whenIdle();
		expect(started).toEqual(['shell-poll']);
		expect(holds).toEqual(['cost_cap:agent-prompt', 'cost_cap:cli-send']);
	});

	it('skips a heartbeat tick a limit refuses, holds a manual run or another trigger, and never asks', async () => {
		const guards = new CueRuntimeGuards();
		const hits: string[] = [];
		const holds: string[] = [];
		const started: string[] = [];
		const manager = createCueRunManager({
			getSessions: () => [{ id: 's1', name: 'Session 1' }],
			getSessionSettings: () => ({ max_concurrent: 5, queue_size: 5, max_runs_per_hour: 1 }),
			runtimeGuards: guards,
			onRuntimeGuardHit: (hit) => hits.push(`${hit.guardKind}:${hit.subscriptionName}`),
			onQueuedGuardHold: (hit) => holds.push(`${hit.guardKind}:${hit.subscriptionName}`),
			onCueRun: vi.fn(async (req) => {
				started.push(req.subscriptionName);
				return makeRunResult({ runId: req.runId, sessionId: req.sessionId });
			}),
			onLog: vi.fn(),
			onRunCompleted: vi.fn(),
			onRunStopped: vi.fn(),
		});
		const tick = (payload: Record<string, unknown> = {}) =>
			createCueEvent('time.heartbeat', 'poll', payload);

		// The first tick uses the hour's one run; the second is past the cap.
		expect(manager.execute('s1', 'p', tick(), 'poll')).toBe(true);
		await manager.whenIdle();
		expect(manager.execute('s1', 'p', tick(), 'poll')).toBe(false);
		expect(hits).toEqual([]);
		// The engine is still told, so a waiver granted for the cap lifts it.
		expect(holds).toEqual(['rate_limit:poll']);

		// A person asking for a run gets the run when the window opens, not a skip.
		expect(manager.execute('s1', 'p', tick({ manual: true }), 'poll')).toBe(true);
		expect(manager.getQueueStatus().get('s1')).toBe(1);

		// A file change is not replaced by a later tick, so it is held too.
		const change = () => createCueEvent('file.changed', 'watch', {});
		expect(manager.execute('s1', 'p', change(), 'watch')).toBe(true);
		await manager.whenIdle();
		expect(manager.execute('s1', 'p', change(), 'watch')).toBe(true);
		expect(manager.getQueueStatus().get('s1')).toBe(2);

		// An open breaker skips the tick the same way, with nothing to look up.
		guards.recordRunOutcome('s1\u0000flaky', 'failed', { failureThreshold: 1 });
		expect(manager.execute('s1', 'p', createCueEvent('time.heartbeat', 'flaky', {}), 'flaky')).toBe(
			false
		);
		expect(manager.getQueueStatus().get('s1')).toBe(2);
		expect(hits).toEqual([]);
		expect(started).toEqual(['poll', 'watch']);
		manager.stopAll();
	});

	it('skips new events for a held subscription when the queue is full, without evicting work', async () => {
		const guards = new CueRuntimeGuards();
		guards.recordUsage({ costUsd: 5, totalTokens: 1000 });
		const onQueueOverflow = vi.fn();
		const manager = createCueRunManager({
			getSessions: () => [{ id: 's1', name: 'Session 1' }],
			getSessionSettings: () => ({ max_concurrent: 5, queue_size: 1, max_cost_usd_per_day: 1 }),
			runtimeGuards: guards,
			onCueRun: vi.fn(async (req) => makeRunResult({ runId: req.runId })),
			onLog: vi.fn(),
			onRunCompleted: vi.fn(),
			onRunStopped: vi.fn(),
			onQueueOverflow,
		});
		const change = () => createCueEvent('file.changed', 'watch', {});
		expect(manager.execute('s1', 'first', change(), 'watch')).toBe(true);
		expect(manager.execute('s1', 'second', change(), 'watch')).toBe(false);
		expect(manager.getQueueStatus().get('s1')).toBe(1);
		expect(onQueueOverflow).not.toHaveBeenCalled();
		manager.stopAll();
	});

	it('refuses a run at once where nobody can wait for it (headless), a spent budget included', () => {
		const guards = new CueRuntimeGuards();
		guards.recordUsage({ costUsd: 5, totalTokens: 1000 });
		const hits: string[] = [];
		const manager = createCueRunManager({
			getSessions: () => [{ id: 's1', name: 'Session 1' }],
			getSessionSettings: () => ({ max_concurrent: 5, queue_size: 5, max_cost_usd_per_day: 1 }),
			runtimeGuards: guards,
			failClosedOnTimedGuards: true,
			onRuntimeGuardHit: (hit) => hits.push(`${hit.guardKind}:${hit.subscriptionName}`),
			onCueRun: vi.fn(async (req) => makeRunResult({ runId: req.runId })),
			onLog: vi.fn(),
			onRunCompleted: vi.fn(),
			onRunStopped: vi.fn(),
		});
		expect(manager.execute('s1', 'p', createCueEvent('file.changed', 'watch', {}), 'watch')).toBe(
			false
		);
		expect(manager.execute('s1', 'p', createCueEvent('time.heartbeat', 'poll', {}), 'poll')).toBe(
			false
		);
		expect(hits).toEqual(['cost_cap:watch', 'cost_cap:poll']);
		expect(manager.getQueueStatus().size).toBe(0);
	});

	it('a waiver lift admits the lifted subscription only, and revoking the waiver ends it', async () => {
		let waiverActive = true;
		const guards = new CueRuntimeGuards({ isWaiverActive: () => waiverActive });
		guards.recordUsage({ costUsd: 5, totalTokens: 1000 });
		guards.liftGuard('cost_cap', 's1\u0000lifted', {
			waiverId: 'w-1',
			expiresAt: Date.now() + 60_000,
		});
		const holds: string[] = [];
		const { manager, started } = makeCappedManager(guards, holds);
		const ev = () => createCueEvent('time.heartbeat', 'poll', {});

		manager.execute('s1', 'go', ev(), 'lifted');
		manager.execute('s1', 'go', ev(), 'other');
		await manager.whenIdle();
		expect(started).toEqual(['lifted']);
		expect(holds).toEqual(['cost_cap:other']);

		waiverActive = false;
		manager.execute('s1', 'go', ev(), 'lifted');
		await manager.whenIdle();
		expect(started).toEqual(['lifted']);
		expect(holds).toEqual(['cost_cap:other', 'cost_cap:lifted']);
	});

	it('a queued entry held on the cap reports the hold, and a lift admits it on the next drain', async () => {
		const guards = new CueRuntimeGuards();
		const holds: string[] = [];
		const started: string[] = [];
		let finishFirst!: () => void;
		const manager = createCueRunManager({
			getSessions: () => [{ id: 's1', name: 'Session 1' }],
			getSessionSettings: () => ({ max_concurrent: 1, queue_size: 5, max_cost_usd_per_day: 1 }),
			runtimeGuards: guards,
			onQueuedGuardHold: (hit) => holds.push(`${hit.guardKind}:${hit.subscriptionName}`),
			onCueRun: vi.fn(async (req) => {
				started.push(req.prompt);
				if (req.prompt === 'first') {
					await new Promise<void>((resolve) => {
						finishFirst = resolve;
					});
				}
				return makeRunResult({ runId: req.runId, sessionId: req.sessionId });
			}),
			onLog: vi.fn(),
			onRunCompleted: vi.fn(),
			onRunStopped: vi.fn(),
		});
		const ev = () => createCueEvent('time.heartbeat', 'poll', {});
		manager.execute('s1', 'first', ev(), 'poll');
		manager.execute('s1', 'second', ev(), 'poll');
		expect(started).toEqual(['first']);

		guards.recordUsage({ costUsd: 5, totalTokens: 1000 });
		finishFirst();
		await vi.waitFor(() => expect(holds).toEqual(['cost_cap:poll']), { interval: 5 });
		expect(started).toEqual(['first']);

		guards.liftGuard('cost_cap', 's1\u0000poll', { waiverId: 'w', expiresAt: Date.now() + 60_000 });
		manager.drainAllQueues();
		await manager.whenIdle();
		expect(started).toEqual(['first', 'second']);
	});

	describe('engine waiver lookups for queued holds', () => {
		type HoldEngine = {
			enabled: boolean;
			runManager: { drainAllQueues: () => void; stopAll: () => void };
			liftQueuedGuardHold: (hit: unknown) => void;
			stopAll: () => void;
		};
		const hit = {
			guardKind: 'cost_cap',
			reason: 'cap',
			sessionId: 's1',
			subscriptionName: 'poll',
			event: createCueEvent('time.heartbeat', 'poll', {}),
			prompt: 'go',
		};
		function makeEngine(findGuardWaiver: () => Promise<unknown>) {
			const engine = new CueEngine(
				createMockDeps({
					getSessions: () => [createMockSession({ id: 's1' })],
					escalationGate: { findGuardWaiver, isGuardBypassActive: () => true } as never,
				})
			) as unknown as HoldEngine;
			engine.enabled = true;
			const drains = vi.spyOn(engine.runManager, 'drainAllQueues').mockImplementation(() => {});
			vi.spyOn(engine.runManager, 'stopAll').mockImplementation(() => {});
			return { engine, drains };
		}

		afterEach(() => {
			vi.useRealTimers();
		});

		it('a config reload ends a lift, so an edited subscription is matched against the waiver again', async () => {
			const findGuardWaiver = vi.fn(async () => ({
				waiverId: 'w',
				expiresAt: Date.now() + 60_000,
			}));
			const { engine } = makeEngine(findGuardWaiver);
			const internals = engine as unknown as {
				runtimeGuards: CueRuntimeGuards;
				sessionRuntimeService: { refreshSession: (...args: unknown[]) => Promise<unknown> };
				refreshSession: (id: string, root: string) => Promise<void>;
			};
			engine.liftQueuedGuardHold(hit);
			await vi.waitFor(() => expect(findGuardWaiver).toHaveBeenCalledTimes(1), { interval: 5 });
			await vi.waitFor(
				() =>
					expect(internals.runtimeGuards.isGuardLifted('cost_cap', 's1\u0000poll', undefined)).toBe(
						true
					),
				{ interval: 5 }
			);

			vi.spyOn(internals.sessionRuntimeService, 'refreshSession').mockResolvedValue({
				reloaded: true,
				configRemoved: false,
				sessionName: 'Agent',
				activeCount: 1,
			});
			await internals.refreshSession('s1', '/p');

			expect(internals.runtimeGuards.isGuardLifted('cost_cap', 's1\u0000poll', undefined)).toBe(
				false
			);
		});

		it('a waiver lookup that a config reload overtakes installs no lift', async () => {
			let answer!: (waiver: { waiverId: string; expiresAt: number }) => void;
			const findGuardWaiver = vi.fn(
				() =>
					new Promise<{ waiverId: string; expiresAt: number }>((resolve) => {
						answer = resolve;
					})
			);
			vi.useFakeTimers();
			const { engine, drains } = makeEngine(findGuardWaiver);
			const guards = (engine as unknown as { runtimeGuards: CueRuntimeGuards }).runtimeGuards;
			engine.liftQueuedGuardHold(hit);
			await vi.advanceTimersByTimeAsync(0);
			expect(findGuardWaiver).toHaveBeenCalledTimes(1);

			// The reload lands while the lookup is still matching the old config.
			guards.clearGuardLiftsForSession('s1');
			answer({ waiverId: 'w', expiresAt: Date.now() + 60_000 });
			await vi.advanceTimersByTimeAsync(0);

			expect(guards.isGuardLifted('cost_cap', 's1\u0000poll', undefined)).toBe(false);
			expect(drains).not.toHaveBeenCalled();
		});

		it('drains again when a "no waiver" answer expires, so a later grant admits held work', async () => {
			vi.useFakeTimers();
			const findGuardWaiver = vi.fn(async () => null);
			const { engine, drains } = makeEngine(findGuardWaiver);
			engine.liftQueuedGuardHold(hit);
			await vi.advanceTimersByTimeAsync(0);
			expect(findGuardWaiver).toHaveBeenCalledTimes(1);
			expect(drains).not.toHaveBeenCalled();

			await vi.advanceTimersByTimeAsync(30_000);
			expect(drains).toHaveBeenCalledTimes(1);
			// The drain reports the hold again, and the expired answer lets it look again.
			engine.liftQueuedGuardHold(hit);
			await vi.advanceTimersByTimeAsync(0);
			expect(findGuardWaiver).toHaveBeenCalledTimes(2);
		});

		it('a later hold keeps its own retry when the earlier hold leaves the queue first', async () => {
			vi.useFakeTimers();
			const findGuardWaiver = vi.fn(async () => null);
			const { engine, drains } = makeEngine(findGuardWaiver);
			const later = { ...hit, subscriptionName: 'poll-b' };
			// Only the later subscription is still held when the queues drain.
			drains.mockImplementation(() => engine.liftQueuedGuardHold(later));
			engine.liftQueuedGuardHold(hit);
			await vi.advanceTimersByTimeAsync(10_000);
			engine.liftQueuedGuardHold(later);
			await vi.advanceTimersByTimeAsync(0);
			expect(findGuardWaiver).toHaveBeenCalledTimes(2);

			// The first answer expires: the drain finds the later hold still cached.
			await vi.advanceTimersByTimeAsync(20_000);
			expect(drains).toHaveBeenCalledTimes(1);
			expect(findGuardWaiver).toHaveBeenCalledTimes(2);

			// The later answer expires: a second drain looks for its waiver again.
			await vi.advanceTimersByTimeAsync(10_000);
			expect(drains).toHaveBeenCalledTimes(2);
			expect(findGuardWaiver).toHaveBeenCalledTimes(3);
		});

		it('a waiver replay runs only while its subscription is loaded and enabled', () => {
			const { engine } = makeEngine(async () => null);
			const live = engine as unknown as {
				registry: ReturnType<typeof createCueSessionRegistry>;
				isGuardHitSubscriptionLive: (hit: unknown) => boolean;
			};
			expect(live.isGuardHitSubscriptionLive(hit)).toBe(false);
			const sub = makeSub({ name: 'poll', event: 'time.heartbeat' });
			live.registry.register('s1', {
				config: createMockConfig({ subscriptions: [sub] }),
				triggerSources: [],
			});
			expect(live.isGuardHitSubscriptionLive(hit)).toBe(true);
			expect(live.isGuardHitSubscriptionLive({ ...hit, subscriptionName: 'poll:output' })).toBe(
				true
			);
			sub.enabled = false;
			expect(live.isGuardHitSubscriptionLive(hit)).toBe(false);
			expect(live.isGuardHitSubscriptionLive({ ...hit, subscriptionName: 'poll:output' })).toBe(
				false
			);
		});

		it('Stop All during a lookup does not block later lookups for that subscription', async () => {
			let answer!: (value: null) => void;
			const findGuardWaiver = vi
				.fn<() => Promise<unknown>>()
				.mockImplementationOnce(
					() =>
						new Promise((resolve) => {
							answer = resolve;
						})
				)
				.mockResolvedValue(null);
			const { engine } = makeEngine(findGuardWaiver);
			engine.liftQueuedGuardHold(hit);
			expect(findGuardWaiver).toHaveBeenCalledTimes(1);
			engine.stopAll();
			answer(null);
			await Promise.resolve();
			await Promise.resolve();

			engine.liftQueuedGuardHold(hit);
			expect(findGuardWaiver).toHaveBeenCalledTimes(2);
		});
	});

	it('a lift ends at its expiry', () => {
		const guards = new CueRuntimeGuards();
		const now = 1_000_000;
		guards.liftGuard('rate_limit', 'k', { waiverId: 'w', expiresAt: now + 1000 }, now);
		expect(guards.isGuardLifted('rate_limit', 'k', undefined, now + 999)).toBe(true);
		expect(guards.isGuardLifted('cost_cap', 'k', undefined, now + 999)).toBe(false);
		expect(guards.isGuardLifted('rate_limit', 'k', undefined, now + 1000)).toBe(false);
	});

	it('a lift stays in the pipeline its waiver matched', () => {
		const guards = new CueRuntimeGuards();
		const now = 1_000_000;
		guards.liftGuard(
			'cost_cap',
			'k',
			{ waiverId: 'w', expiresAt: now + 1000, pipelineName: 'p' },
			now
		);
		expect(guards.isGuardLifted('cost_cap', 'k', 'p', now)).toBe(true);
		expect(guards.isGuardLifted('cost_cap', 'k', 'q', now)).toBe(false);
		expect(guards.isGuardLifted('cost_cap', 'k', undefined, now)).toBe(false);
	});

	it('a config reload drops the session lifts so an edited subscription is matched again', () => {
		const guards = new CueRuntimeGuards();
		const now = 1_000_000;
		const lift = { waiverId: 'w', expiresAt: now + 60_000, pipelineName: 'p' };
		guards.liftGuard('cost_cap', 's1\u0000sub', lift, now);
		guards.liftGuard('rate_limit', 's1\u0000sub', lift, now);
		guards.liftGuard('cost_cap', 's2\u0000sub', lift, now);

		guards.clearGuardLiftsForSession('s1');

		expect(guards.isGuardLifted('cost_cap', 's1\u0000sub', 'p', now)).toBe(false);
		expect(guards.isGuardLifted('rate_limit', 's1\u0000sub', 'p', now)).toBe(false);
		expect(guards.isGuardLifted('cost_cap', 's2\u0000sub', 'p', now)).toBe(true);
	});

	it('refuses a lift whose epoch predates a clear or a reset, and takes a current one', () => {
		const guards = new CueRuntimeGuards();
		const now = 1_000_000;
		const lift = { waiverId: 'w', expiresAt: now + 60_000 };

		const beforeClear = guards.guardLiftEpoch('s1');
		guards.clearGuardLiftsForSession('s1');
		expect(guards.liftGuard('cost_cap', 's1\u0000sub', { ...lift, epoch: beforeClear }, now)).toBe(
			false
		);
		expect(guards.isGuardLifted('cost_cap', 's1\u0000sub', undefined, now)).toBe(false);

		const beforeReset = guards.guardLiftEpoch('s1');
		guards.reset();
		expect(guards.liftGuard('cost_cap', 's1\u0000sub', { ...lift, epoch: beforeReset }, now)).toBe(
			false
		);

		const current = guards.guardLiftEpoch('s1');
		expect(guards.liftGuard('cost_cap', 's1\u0000sub', { ...lift, epoch: current }, now)).toBe(
			true
		);
		expect(guards.isGuardLifted('cost_cap', 's1\u0000sub', undefined, now)).toBe(true);
	});
});

describe('CB-03-02: Config validator hardening & static cycle detection', () => {
	it('detects static agent.completed cycles via source_sub and agent graphs', () => {
		const subCycle = detectCueSubscriptionCycles([
			{ name: 'step-a', event: 'agent.completed', source_sub: 'step-b', prompt: 'a' },
			{ name: 'step-b', event: 'agent.completed', source_sub: 'step-a', prompt: 'b' },
		]);
		expect(subCycle.length).toBeGreaterThan(0);
		expect(subCycle[0]).toMatch(/cycle/i);

		const docResult = validateCueConfigDocument({
			subscriptions: [
				{
					name: 'step-a',
					event: 'agent.completed',
					source_session: 'AgentA',
					source_sub: 'step-b',
					prompt: 'a',
				},
				{
					name: 'step-b',
					event: 'agent.completed',
					source_session: 'AgentB',
					source_sub: 'step-a',
					prompt: 'b',
				},
			],
		});
		expect(docResult.valid).toBe(true);
		expect(docResult.warnings?.some((w) => /cycle/i.test(w))).toBe(true);
	});

	it('rejects ":" in subscription names, non-integer sub-minute heartbeats by default, and high fan_out', () => {
		const res = validateCueConfigDocument({
			subscriptions: [
				{ name: 'bad:name', event: 'app.startup', prompt: 'hi' },
				{ name: 'sub-min', event: 'time.heartbeat', interval_minutes: 0.5, prompt: 'tick' },
				{
					name: 'huge-fanout',
					event: 'app.startup',
					prompt: 'go',
					fan_out: Array.from({ length: 26 }, (_, i) => `Agent-${i}`),
				},
			],
			settings: {
				max_chain_depth: 12,
			},
		});
		expect(res.valid).toBe(false);
		expect(res.errors.some((e) => e.includes('must not contain ":"'))).toBe(true);
		expect(res.errors.some((e) => e.includes('interval_minutes'))).toBe(true);
		expect(res.errors.some((e) => e.includes('fan_out'))).toBe(true);
		expect(res.errors.some((e) => e.includes('max_chain_runs'))).toBe(true);

		// Sub-minute heartbeat allowed when Tier 1 flex option is explicitly enabled.
		const flexRes = validateCueConfigDocument(
			{
				subscriptions: [
					{ name: 'fast-tick', event: 'time.heartbeat', interval_minutes: 0.25, prompt: 'tick' },
				],
				settings: {
					max_chain_depth: 12,
					max_chain_runs: 50,
				},
			},
			{ allowSubMinuteHeartbeat: true }
		);
		expect(flexRes.valid).toBe(true);
	});
});

describe('CB-03-02: File watcher self-edit loop guard, default ignores & realpath symlink check (F-05, F-16)', () => {
	let tmpDir: string;
	let outsideDir: string;

	beforeEach(() => {
		tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cue-watch-guard-')));
		outsideDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cue-watch-outside-')));
	});

	afterEach(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
		fs.rmSync(outsideDir, { recursive: true, force: true });
	});

	it('includes .git, .maestro, and node_modules in CUE_WATCH_SKIPPED_DIR_NAMES and bounds debounce', () => {
		expect(CUE_WATCH_SKIPPED_DIR_NAMES).toContain('.git');
		expect(CUE_WATCH_SKIPPED_DIR_NAMES).toContain('.maestro');
		expect(CUE_WATCH_SKIPPED_DIR_NAMES).toContain('node_modules');

		expect(resolveFileWatcherDebounceMs(50)).toBe(250);
		expect(resolveFileWatcherDebounceMs(120_000)).toBe(60_000);
		expect(resolveFileWatcherDebounceMs(750)).toBe(750);
	});

	it('tracks active runs and 2s post-run cooldown in CueRuntimeGuards.isSelfEditSuppressed', () => {
		const guards = new CueRuntimeGuards();
		expect(guards.isSelfEditSuppressed(tmpDir, 2_000, 10_000)).toBe(false);

		guards.markRunStartedInRoot(tmpDir);
		expect(guards.isSelfEditSuppressed(tmpDir, 2_000, 10_000)).toBe(true);

		guards.markRunEndedInRoot(tmpDir, 10_000);
		expect(guards.isSelfEditSuppressed(tmpDir, 2_000, 11_500)).toBe(true);
		expect(guards.isSelfEditSuppressed(tmpDir, 2_000, 12_000)).toBe(false);
	});

	it('suppresses self-edits during active run, ignores .git/.maestro, and drops outside symlinks', async () => {
		let suppressed = true;
		const received: string[] = [];
		const logs: string[] = [];

		const stop = createCueFileWatcher({
			watchGlob: '**/*.md',
			projectRoot: tmpDir,
			debounceMs: 250,
			triggerName: 'watch-md',
			isSelfEditSuppressed: () => suppressed,
			onLog: (_lvl, msg) => logs.push(msg),
			onEvent: (ev) => received.push(String(ev.payload.path)),
		});

		try {
			// Give chokidar a moment to finish initial scan.
			await new Promise((r) => setTimeout(r, 200));

			// 1. Write inside .git and .maestro -> ignored
			fs.mkdirSync(path.join(tmpDir, '.git'), { recursive: true });
			fs.mkdirSync(path.join(tmpDir, '.maestro'), { recursive: true });
			fs.writeFileSync(path.join(tmpDir, '.git', 'note.md'), 'git internal');
			fs.writeFileSync(path.join(tmpDir, '.maestro', 'note.md'), 'maestro internal');

			// 2. Write normal file while suppressed -> dropped by self-edit guard
			fs.writeFileSync(path.join(tmpDir, 'suppressed.md'), 'self edit');

			// 3. Symlink pointing outside projectRoot -> dropped by realpath containment
			const outsideFile = path.join(outsideDir, 'secret.md');
			fs.writeFileSync(outsideFile, 'outside secret');
			let symlinkCreated = false;
			if (process.platform !== 'win32') {
				fs.symlinkSync(outsideFile, path.join(tmpDir, 'escape.md'));
				symlinkCreated = true;
			}

			await new Promise((r) => setTimeout(r, 450));
			expect(received).toEqual([]);

			// 4. Lift suppression: normal inside file fires; outside symlink still dropped
			suppressed = false;
			if (symlinkCreated) {
				fs.writeFileSync(path.join(tmpDir, 'escape.md'), 'outside secret updated');
			}
			fs.writeFileSync(path.join(tmpDir, 'allowed.md'), 'user edit');

			await vi.waitFor(() => expect(received.some((p) => p.endsWith('allowed.md'))).toBe(true), {
				timeout: 3000,
			});
			if (symlinkCreated) {
				expect(received.some((p) => p.endsWith('escape.md'))).toBe(false);
			}
			expect(received.some((p) => p.includes('.git') || p.includes('.maestro'))).toBe(false);
		} finally {
			stop();
		}
	});
});

describe('CB-03-02: Outbound notify webhook SSRF, DNS IP pinning & redirect refusal (F-10, PM-08)', () => {
	const sampleNotification: CueExternalNotification = {
		type: 'cue.notify',
		agent: { id: 'a-1', name: 'Coder', toolType: 'claude-code' },
		subscription: 'done',
		pipeline: null,
		runId: 'run-1',
		title: 'Coder',
		message: 'Done',
		sticky: false,
	};

	it('classifies private, loopback, link-local, metadata, ULA, and IPv4-mapped IPv6 addresses', () => {
		for (const blocked of [
			'169.254.169.254',
			'127.0.0.1',
			'127.255.255.254',
			'10.0.0.1',
			'172.16.0.1',
			'192.168.1.1',
			'::1',
			'fc00::1',
			'fd12:3456::1',
			'fe80::1',
			'::ffff:127.0.0.1',
			'::ffff:169.254.169.254',
		]) {
			expect(isPrivateOrReservedIp(blocked), blocked).toBe(true);
		}
		expect(isPrivateOrReservedIp('93.184.216.34')).toBe(false);
		expect(isPrivateOrReservedIp('2606:2800:220:1:248:1893:25c8:1946')).toBe(false);
	});

	it('blocks private targets and plaintext http Basic auth unless waived', () => {
		for (const url of [
			'http://169.254.169.254/latest/meta-data/',
			'http://127.0.0.1:8080/hook',
			'http://[::1]:8080/hook',
			'http://10.0.0.5/hook',
			'http://localhost:3000/hook',
			'http://[fc00::1]/hook',
		]) {
			expect(() => parseNotifyWebhookUrl(url), url).toThrow(CueNotifyWebhookSsrfError);
		}

		// Plaintext http Basic auth refused unless explicitly waived
		expect(() => parseNotifyWebhookUrl('http://user:pass@hooks.example.com/in')).toThrow(
			CueNotifyWebhookSsrfError
		);
		expect(
			parseNotifyWebhookUrl('http://user:pass@hooks.example.com/in', {
				allowInsecureBasicAuth: true,
			}).authorization
		).toMatch(/^Basic /);

		// Private target allowed when explicitly waived
		expect(
			parseNotifyWebhookUrl('http://127.0.0.1:8080/hook', {
				allowPrivateTargets: true,
			}).display
		).toBe('http://127.0.0.1:8080/hook');
	});

	it('blocks DNS rebinding to private IPs and pins validated public IP on custom agent lookup', async () => {
		await expect(
			resolveAndValidateWebhookTarget('https://rebind.example.com/hook', {
				lookupImpl: async () => [{ address: '169.254.169.254', family: 4 }],
			})
		).rejects.toThrow(CueNotifyWebhookSsrfError);

		// Mixed DNS answer (one public, one private) must fail closed.
		await expect(
			resolveAndValidateWebhookTarget('https://mixed.example.com/hook', {
				lookupImpl: async () => [
					{ address: '93.184.216.34', family: 4 },
					{ address: '127.0.0.1', family: 4 },
				],
			})
		).rejects.toThrow(CueNotifyWebhookSsrfError);

		const resolved = await resolveAndValidateWebhookTarget('https://hooks.example.com/in', {
			lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
		});
		expect(resolved).toEqual({
			address: '93.184.216.34',
			family: 4,
			hostname: 'hooks.example.com',
		});

		const agent = createPinnedWebhookAgent('https:', resolved);
		try {
			const lookup = (agent as unknown as { options: { lookup: Function } }).options.lookup;
			const pinnedResult = await new Promise<{ address: string; family: number }>((res, rej) => {
				lookup('hooks.example.com', {}, (err: Error | null, addr: string, fam: number) => {
					if (err) rej(err);
					else res({ address: addr, family: fam });
				});
			});
			expect(pinnedResult).toEqual({ address: '93.184.216.34', family: 4 });
		} finally {
			agent.destroy();
		}
	});

	it('passes redirect: "error" and refuses 3xx redirect responses', async () => {
		const onLog = vi.fn();
		const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
			expect(init.redirect).toBe('error');
			return new Response(null, {
				status: 302,
				headers: { Location: 'http://169.254.169.254/latest/meta-data/' },
			});
		});
		const webhook = createCueNotifyWebhook({
			target: parseNotifyWebhookUrl('https://hooks.example.com/in'),
			onLog,
			fetchImpl,
		});
		webhook.send(sampleNotification);
		await webhook.flush(1000);
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		expect(onLog).toHaveBeenCalledWith(
			'warn',
			expect.stringContaining('CUE_OUTBOUND_WEBHOOK_SSRF_BLOCKED')
		);
	});
});

describe('CB-03-02: Fan-in filter, lineage, \\u0000 keys, filter prototype safety, manual trigger & poller (F-12, F-14, F-15, F-16)', () => {
	it('evaluates sub.filter on multi-source fan-in and propagates chainRootId/parentEventId', () => {
		vi.useFakeTimers();
		try {
			const dispatchSubscription = vi.fn(() => 1);
			const tracker = createCueFanInTracker({
				onLog: vi.fn(),
				getSessions: () => [
					{ id: 's-a', name: 'Agent A' },
					{ id: 's-b', name: 'Agent B' },
					{ id: 'owner', name: 'Owner' },
				],
				dispatchSubscription,
			});

			// 1. Filter blocks dispatch when condition fails
			const filteredSub: CueSubscription = {
				name: 'join-filtered',
				event: 'agent.completed',
				enabled: true,
				prompt: 'merge',
				source_session: ['Agent A', 'Agent B'],
				filter: { status: 'completed' },
			};
			const settings: CueSettings = { timeout_minutes: 10, timeout_on_fail: 'continue' };

			tracker.handleCompletion(
				'owner',
				settings,
				filteredSub,
				['Agent A', 'Agent B'],
				's-a',
				'Agent A',
				{ status: 'completed', exitCode: 0, durationMs: 10, stdout: 'a', chainDepth: 1 }
			);
			tracker.handleCompletion(
				'owner',
				settings,
				filteredSub,
				['Agent A', 'Agent B'],
				's-b',
				'Agent B',
				{ status: 'failed', exitCode: 1, durationMs: 10, stdout: 'b', chainDepth: 2 }
			);
			expect(dispatchSubscription).not.toHaveBeenCalled();

			// 2. When filter passes, chainRootId and parentEventId propagate
			tracker.handleCompletion(
				'owner',
				settings,
				filteredSub,
				['Agent A', 'Agent B'],
				's-a',
				'Agent A',
				{
					status: 'completed',
					exitCode: 0,
					durationMs: 10,
					stdout: 'a',
					chainDepth: 1,
					chainRootId: 'root-xyz',
					parentRunId: 'run-a',
				}
			);
			tracker.handleCompletion(
				'owner',
				settings,
				filteredSub,
				['Agent A', 'Agent B'],
				's-b',
				'Agent B',
				{
					status: 'completed',
					exitCode: 0,
					durationMs: 10,
					stdout: 'b',
					chainDepth: 2,
					chainRootId: 'root-xyz',
					parentRunId: 'run-b',
				}
			);
			expect(dispatchSubscription).toHaveBeenCalledTimes(1);
			const call = dispatchSubscription.mock.calls[0];
			expect(call[4]).toBe(2); // max chainDepth
			expect(call[6]).toBe('root-xyz'); // chainRootId
			expect(call[7]).toBe('run-b'); // parentEventId
		} finally {
			vi.useRealTimers();
		}
	});

	it('honors sub.fan_in_timeout_minutes and \\u0000 keys in CueCleanupService', () => {
		const key = makeFanInKey('session-1', 'long-fan-in');
		expect(parseFanInKey(key)).toEqual({
			ownerSessionId: 'session-1',
			subscriptionName: 'long-fan-in',
		});

		const createdAt = Date.now() - 90 * 60_000; // 90 min old
		const expireTracker = vi.fn();
		const service = createCueCleanupService({
			fanInTracker: {
				getActiveTrackerKeys: () => [key],
				getTrackerCreatedAt: () => createdAt,
				expireTracker,
			} as unknown as ReturnType<typeof createCueFanInTracker>,
			registry: createCueSessionRegistry(),
			getSessions: () => [{ id: 'session-1' }],
			// Session timeout is only 30 min (2x = 60 min < 90 min),
			// but sub.fan_in_timeout_minutes is 120 min (2x = 240 min > 90 min).
			getSessionTimeoutMs: () => 30 * 60_000,
			getFanInTimeoutMs: (_owner, subName) =>
				subName === 'long-fan-in' ? 120 * 60_000 : undefined,
			getCurrentMinute: () => '12:00',
			onLog: vi.fn(),
		});

		const result = service.sweep();
		expect(result.fanInEvicted).toBe(0);
		expect(expireTracker).not.toHaveBeenCalled();
	});

	it('blocks prototype-chain walks and non-own properties in matchesFilter (F-14)', () => {
		expect(matchesFilter({}, { '__proto__.toString': '*' })).toBe(false);
		expect(matchesFilter({}, { constructor: '*' })).toBe(false);
		expect(matchesFilter({}, { 'constructor.prototype': '*' })).toBe(false);
		expect(matchesFilter({}, { toString: '*' })).toBe(false);

		const proto = { inherited: 'secret' };
		const obj = Object.create(proto) as Record<string, unknown>;
		obj.own = 'visible';
		expect(matchesFilter(obj, { inherited: 'secret' })).toBe(false);
		expect(matchesFilter(obj, { own: 'visible' })).toBe(true);
	});

	it('enforces ownershipWarning and sub.enabled in CueEngine.triggerSubscription (F-15)', async () => {
		const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-runtime-guards-userdata-'));
		const prevUserData = process.env.MAESTRO_USER_DATA;
		process.env.MAESTRO_USER_DATA = userDataDir;
		const sharedRoot = '/tmp/shared-cue-root';
		const sessions = [
			createMockSession({ id: 'owner-session', name: 'Owner', projectRoot: sharedRoot }),
			createMockSession({ id: 'other-session', name: 'Other', projectRoot: sharedRoot }),
		];

		const config: CueConfig = {
			settings: { owner_agent_id: 'owner-session', max_concurrent: 2, queue_size: 5 },
			subscriptions: [
				{ name: 'unowned-sub', event: 'app.startup', enabled: true, prompt: 'go' },
				{ name: 'disabled-sub', event: 'app.startup', enabled: false, prompt: 'no' },
			],
		};

		const loadSpy = vi
			.spyOn(yamlLoader, 'loadCueConfigDetailed')
			.mockReturnValue({ ok: true, config, warnings: [] });
		const watchSpy = vi.spyOn(yamlLoader, 'watchCueYaml').mockReturnValue(() => {});

		const triggeredSessions: string[] = [];
		const deps = createMockDeps({
			getSessions: () => sessions,
			onCueRun: vi.fn(async (req) => {
				triggeredSessions.push(req.sessionId);
				return makeRunResult({ runId: req.runId, sessionId: req.sessionId });
			}),
		});
		const engine = new CueEngine(deps);

		try {
			await engine.start();

			// 1. Disabled subscription must NOT fire by default.
			expect(engine.triggerSubscription('disabled-sub')).toBe(false);
			expect(triggeredSessions).toEqual([]);

			// 2. Explicit allowDisabled permits manual fire on owner only.
			expect(
				engine.triggerSubscription('disabled-sub', undefined, undefined, { allowDisabled: true })
			).toBe(true);
			await vi.waitFor(() => expect(triggeredSessions).toEqual(['owner-session']));

			// 3. Unowned subscription fires ONLY on the config owner (not other-session).
			triggeredSessions.length = 0;
			expect(engine.triggerSubscription('unowned-sub')).toBe(true);
			await vi.waitFor(() => expect(triggeredSessions).toEqual(['owner-session']));
		} finally {
			engine.stop();
			loadSpy.mockRestore();
			watchSpy.mockRestore();
			if (prevUserData === undefined) {
				delete process.env.MAESTRO_USER_DATA;
			} else {
				process.env.MAESTRO_USER_DATA = prevUserData;
			}
			fs.rmSync(userDataDir, { recursive: true, force: true });
		}
	});

	it('raises GitHub CLI maxBuffer to at least 16 MB (F-16)', () => {
		expect(GITHUB_CLI_MAX_BUFFER_BYTES).toBeGreaterThanOrEqual(16 * 1024 * 1024);
	});
});

describe('CueRuntimeGuards: independent per-grant expiry for rate limit & daily budget bumps', () => {
	const BASE_NOW = 1_700_000_000_000;
	const MIN = 60_000;

	it.each(['long-then-short', 'short-then-long'] as const)(
		'tracks hourly rate limit bump expiries independently (%s)',
		(order) => {
			const guards = new CueRuntimeGuards();
			const subKey = 's1\u0000hourly-sub';
			const baseLimit = 2;

			if (order === 'long-then-short') {
				guards.grantRateLimitBump(subKey, 1, 60 * MIN, BASE_NOW);
				guards.grantRateLimitBump(subKey, 10, 5 * MIN, BASE_NOW);
			} else {
				guards.grantRateLimitBump(subKey, 10, 5 * MIN, BASE_NOW);
				guards.grantRateLimitBump(subKey, 1, 60 * MIN, BASE_NOW);
			}

			// Record base + 1 (3) runs at t = 0: within base + 11 (13) before 5m.
			for (let i = 0; i < 3; i++) {
				guards.recordSubscriptionRunStart(subKey, BASE_NOW + i);
			}

			// Before 5m: effective limit is 2 + 11 = 13 -> 3 runs allowed, 12 runs allowed, 13 blocked.
			expect(guards.checkRateLimit(subKey, baseLimit, BASE_NOW + 4 * MIN).allowed).toBe(true);
			for (let i = 3; i < 12; i++) {
				guards.recordSubscriptionRunStart(subKey, BASE_NOW + i);
			}
			expect(guards.checkRateLimit(subKey, baseLimit, BASE_NOW + 4 * MIN).allowed).toBe(true);
			guards.recordSubscriptionRunStart(subKey, BASE_NOW + 12);
			const blockedBefore5m = guards.checkRateLimit(subKey, baseLimit, BASE_NOW + 4 * MIN);
			expect(blockedBefore5m.allowed).toBe(false);
			expect(blockedBefore5m.code).toBe('RATE_LIMIT_EXCEEDED');
			expect(blockedBefore5m.reason).toContain('13/13');

			// After 5m (before 60m): short +10 grant expired, only long +1 remains (effective limit = 3).
			const afterShortExpiry = BASE_NOW + 5 * MIN;
			const blockedAfter5m = guards.checkRateLimit(subKey, baseLimit, afterShortExpiry);
			expect(blockedAfter5m.allowed).toBe(false);
			expect(blockedAfter5m.code).toBe('RATE_LIMIT_EXCEEDED');
			expect(blockedAfter5m.reason).toContain('13/3');

			// Verify with a fresh key that 2 runs are still allowed (2 < 2 + 1) and 3rd is blocked after 5m.
			const subKey2 = 's1\u0000hourly-sub-2';
			if (order === 'long-then-short') {
				guards.grantRateLimitBump(subKey2, 1, 60 * MIN, BASE_NOW);
				guards.grantRateLimitBump(subKey2, 10, 5 * MIN, BASE_NOW);
			} else {
				guards.grantRateLimitBump(subKey2, 10, 5 * MIN, BASE_NOW);
				guards.grantRateLimitBump(subKey2, 1, 60 * MIN, BASE_NOW);
			}
			guards.recordSubscriptionRunStart(subKey2, BASE_NOW + 1 * MIN);
			guards.recordSubscriptionRunStart(subKey2, BASE_NOW + 2 * MIN);
			expect(guards.checkRateLimit(subKey2, baseLimit, afterShortExpiry).allowed).toBe(true);
			guards.recordSubscriptionRunStart(subKey2, afterShortExpiry + 1_000);
			const hitLongCap = guards.checkRateLimit(subKey2, baseLimit, afterShortExpiry + 2_000);
			expect(hitLongCap.allowed).toBe(false);
			expect(hitLongCap.reason).toContain('3/3');

			// After 60m: long +1 grant also expired, effective limit drops back to base (2).
			const afterLongExpiry = BASE_NOW + 60 * MIN;
			guards.recordSubscriptionRunStart(subKey2, afterLongExpiry - 2 * MIN);
			guards.recordSubscriptionRunStart(subKey2, afterLongExpiry - 1 * MIN);
			const hitBaseCap = guards.checkRateLimit(subKey2, baseLimit, afterLongExpiry);
			expect(hitBaseCap.allowed).toBe(false);
			expect(hitBaseCap.reason).toContain('/2 runs');
		}
	);

	it.each(['long-then-short', 'short-then-long'] as const)(
		'tracks daily USD budget bump expiries independently (%s)',
		(order) => {
			const baseUsd = 5;
			const applyGrants = (g: CueRuntimeGuards) => {
				if (order === 'long-then-short') {
					g.grantDailyBudgetBump({ extraCostUsd: 1, ttlMs: 60 * MIN }, BASE_NOW);
					g.grantDailyBudgetBump({ extraCostUsd: 10, ttlMs: 5 * MIN }, BASE_NOW);
				} else {
					g.grantDailyBudgetBump({ extraCostUsd: 10, ttlMs: 5 * MIN }, BASE_NOW);
					g.grantDailyBudgetBump({ extraCostUsd: 1, ttlMs: 60 * MIN }, BASE_NOW);
				}
			};

			// 1. Spend $10.50: allowed before 5m ($10.50 < $5 + $11), blocked at 5m ($10.50 >= $5 + $1).
			const guards = new CueRuntimeGuards();
			applyGrants(guards);
			guards.recordUsage({ costUsd: 10.5, totalTokens: 100, timestamp: BASE_NOW }, BASE_NOW);
			expect(
				guards.checkDailyBudget({ maxCostUsdPerDay: baseUsd, now: BASE_NOW + 4 * MIN }).allowed
			).toBe(true);

			const blockedAfter5m = guards.checkDailyBudget({
				maxCostUsdPerDay: baseUsd,
				now: BASE_NOW + 5 * MIN,
			});
			expect(blockedAfter5m.allowed).toBe(false);
			expect(blockedAfter5m.code).toBe('DAILY_COST_CAP_EXCEEDED');
			expect(blockedAfter5m.reason).toContain('$10.50 / $6.00');

			// 2. Spend $5.50: still allowed at 5m ($5.50 < $5 + $1), then blocked at 60m ($5.50 >= $5).
			const guardsLongOnly = new CueRuntimeGuards();
			applyGrants(guardsLongOnly);
			guardsLongOnly.recordUsage({ costUsd: 5.5, totalTokens: 100, timestamp: BASE_NOW }, BASE_NOW);
			expect(
				guardsLongOnly.checkDailyBudget({ maxCostUsdPerDay: baseUsd, now: BASE_NOW + 5 * MIN })
					.allowed
			).toBe(true);

			const blockedAfter60m = guardsLongOnly.checkDailyBudget({
				maxCostUsdPerDay: baseUsd,
				now: BASE_NOW + 60 * MIN,
			});
			expect(blockedAfter60m.allowed).toBe(false);
			expect(blockedAfter60m.code).toBe('DAILY_COST_CAP_EXCEEDED');
			expect(blockedAfter60m.reason).toContain('$5.50 / $5.00');
		}
	);

	it.each(['long-then-short', 'short-then-long'] as const)(
		'tracks daily token budget bump expiries independently (%s)',
		(order) => {
			const baseTokens = 5_000;
			const applyGrants = (g: CueRuntimeGuards) => {
				if (order === 'long-then-short') {
					g.grantDailyBudgetBump({ extraTokens: 1_000, ttlMs: 60 * MIN }, BASE_NOW);
					g.grantDailyBudgetBump({ extraTokens: 10_000, ttlMs: 5 * MIN }, BASE_NOW);
				} else {
					g.grantDailyBudgetBump({ extraTokens: 10_000, ttlMs: 5 * MIN }, BASE_NOW);
					g.grantDailyBudgetBump({ extraTokens: 1_000, ttlMs: 60 * MIN }, BASE_NOW);
				}
			};

			// 1. Record 10,500 tokens: allowed before 5m (10,500 < 16,000), blocked at 5m (10,500 >= 6,000).
			const guards = new CueRuntimeGuards();
			applyGrants(guards);
			guards.recordUsage({ costUsd: null, totalTokens: 10_500, timestamp: BASE_NOW }, BASE_NOW);
			expect(
				guards.checkDailyBudget({ maxTokensPerDay: baseTokens, now: BASE_NOW + 4 * MIN }).allowed
			).toBe(true);

			const blockedAfter5m = guards.checkDailyBudget({
				maxTokensPerDay: baseTokens,
				now: BASE_NOW + 5 * MIN,
			});
			expect(blockedAfter5m.allowed).toBe(false);
			expect(blockedAfter5m.code).toBe('DAILY_TOKEN_CAP_EXCEEDED');
			expect(blockedAfter5m.reason).toContain((10_500).toLocaleString());
			expect(blockedAfter5m.reason).toContain((6_000).toLocaleString());

			// 2. Record 5,500 tokens: still allowed at 5m (5,500 < 6,000), then blocked at 60m (5,500 >= 5,000).
			const guardsLongOnly = new CueRuntimeGuards();
			applyGrants(guardsLongOnly);
			guardsLongOnly.recordUsage(
				{ costUsd: null, totalTokens: 5_500, timestamp: BASE_NOW },
				BASE_NOW
			);
			expect(
				guardsLongOnly.checkDailyBudget({ maxTokensPerDay: baseTokens, now: BASE_NOW + 5 * MIN })
					.allowed
			).toBe(true);

			const blockedAfter60m = guardsLongOnly.checkDailyBudget({
				maxTokensPerDay: baseTokens,
				now: BASE_NOW + 60 * MIN,
			});
			expect(blockedAfter60m.allowed).toBe(false);
			expect(blockedAfter60m.code).toBe('DAILY_TOKEN_CAP_EXCEEDED');
			expect(blockedAfter60m.reason).toContain((5_500).toLocaleString());
			expect(blockedAfter60m.reason).toContain((5_000).toLocaleString());
		}
	);

	it('coalesces identical-expiry grants, prunes expired grants, and clears grants on reset()', () => {
		const guards = new CueRuntimeGuards();
		const subKey = 's1\u0000same-expiry';
		const expiry = BASE_NOW + 10 * MIN;

		// Two grants with the exact same expiresAt sum cleanly.
		guards.grantRateLimitBump(subKey, 2, 0, BASE_NOW, expiry);
		guards.grantRateLimitBump(subKey, 3, 0, BASE_NOW, expiry);
		guards.grantDailyBudgetBump({ extraCostUsd: 2, extraTokens: 200, expiresAt: expiry }, BASE_NOW);
		guards.grantDailyBudgetBump({ extraCostUsd: 3, extraTokens: 300, expiresAt: expiry }, BASE_NOW);

		for (let i = 0; i < 5; i++) {
			guards.recordSubscriptionRunStart(subKey, BASE_NOW + i);
		}
		guards.recordUsage({ costUsd: 5.5, totalTokens: 550, timestamp: BASE_NOW }, BASE_NOW);

		// Base 1 + 5 = 6 runs allowed; base $1 + $5 = $6 allowed; base 100 + 500 = 600 tokens allowed.
		expect(guards.checkRateLimit(subKey, 1, BASE_NOW + MIN).allowed).toBe(true);
		expect(
			guards.checkDailyBudget({ maxCostUsdPerDay: 1, maxTokensPerDay: 100, now: BASE_NOW + MIN })
				.allowed
		).toBe(true);

		// After reset(), all active grants and recorded counters/usage are cleared.
		guards.reset();
		guards.recordSubscriptionRunStart(subKey, BASE_NOW + MIN);
		expect(guards.checkRateLimit(subKey, 1, BASE_NOW + MIN).allowed).toBe(false);

		guards.recordUsage(
			{ costUsd: 1.5, totalTokens: 150, timestamp: BASE_NOW + MIN },
			BASE_NOW + MIN
		);
		expect(guards.checkDailyBudget({ maxCostUsdPerDay: 1, now: BASE_NOW + MIN }).allowed).toBe(
			false
		);
		expect(guards.checkDailyBudget({ maxTokensPerDay: 100, now: BASE_NOW + MIN }).allowed).toBe(
			false
		);
	});

	it('excludes revoked waiver rate-limit grants independently even when expiries match', () => {
		const activeWaivers = new Set(['w1', 'w2']);
		const guards = new CueRuntimeGuards({
			isWaiverActive: (waiverId) => activeWaivers.has(waiverId),
		});
		const subKey = 's1\u0000waiver-rate-sub';
		const sharedExpiry = BASE_NOW + 30 * MIN;

		// Two distinct waivers with IDENTICAL expiry must not coalesce together
		guards.grantRateLimitBump(subKey, 4, 0, BASE_NOW, sharedExpiry, 'w1');
		guards.grantRateLimitBump(subKey, 2, 0, BASE_NOW, sharedExpiry, 'w2');

		// Base limit = 1; combined effective limit = 1 + 4 + 2 = 7
		for (let i = 0; i < 4; i++) {
			guards.recordSubscriptionRunStart(subKey, BASE_NOW + i);
		}
		expect(guards.checkRateLimit(subKey, 1, BASE_NOW + MIN).allowed).toBe(true);

		// Revoke w1: ONLY w1 (+4) stops counting; w2 (+2) remains active -> effective limit = 1 + 2 = 3
		activeWaivers.delete('w1');
		const blockedAfterW1 = guards.checkRateLimit(subKey, 1, BASE_NOW + MIN);
		expect(blockedAfterW1.allowed).toBe(false);
		expect(blockedAfterW1.code).toBe('RATE_LIMIT_EXCEEDED');
		expect(blockedAfterW1.reason).toContain('4/3');

		// Fresh key with 2 runs: allowed with w2 (+2 -> limit 3), blocked once w2 is also revoked (limit 1)
		const subKey2 = 's1\u0000waiver-rate-sub-2';
		guards.grantRateLimitBump(subKey2, 4, 0, BASE_NOW, sharedExpiry, 'w1');
		guards.grantRateLimitBump(subKey2, 2, 0, BASE_NOW, sharedExpiry, 'w2');
		guards.recordSubscriptionRunStart(subKey2, BASE_NOW + 1);
		guards.recordSubscriptionRunStart(subKey2, BASE_NOW + 2);
		expect(guards.checkRateLimit(subKey2, 1, BASE_NOW + MIN).allowed).toBe(true);

		activeWaivers.delete('w2');
		const blockedAfterW2 = guards.checkRateLimit(subKey2, 1, BASE_NOW + MIN);
		expect(blockedAfterW2.allowed).toBe(false);
		expect(blockedAfterW2.code).toBe('RATE_LIMIT_EXCEEDED');
		expect(blockedAfterW2.reason).toContain('2/1');
	});

	it('excludes revoked waiver daily USD and token budget grants independently even when expiries match', () => {
		const activeWaivers = new Set(['w1', 'w2']);
		const guards = new CueRuntimeGuards({
			isWaiverActive: (waiverId) => activeWaivers.has(waiverId),
		});
		const sharedExpiry = BASE_NOW + 30 * MIN;

		// Two distinct waivers with IDENTICAL expiry for both USD and token bumps
		guards.grantDailyBudgetBump(
			{ extraCostUsd: 10, extraTokens: 10_000, expiresAt: sharedExpiry, waiverId: 'w1' },
			BASE_NOW
		);
		guards.grantDailyBudgetBump(
			{ extraCostUsd: 3, extraTokens: 3_000, expiresAt: sharedExpiry, waiverId: 'w2' },
			BASE_NOW
		);

		// Base limits: $5 USD, 5,000 tokens. Combined: $18 USD, 18,000 tokens.
		// Usage: $10 USD, 10,000 tokens -> allowed while both waivers are active.
		guards.recordUsage({ costUsd: 10, totalTokens: 10_000, timestamp: BASE_NOW }, BASE_NOW);
		expect(
			guards.checkDailyBudget({
				maxCostUsdPerDay: 5,
				maxTokensPerDay: 5_000,
				now: BASE_NOW + MIN,
			}).allowed
		).toBe(true);

		// Revoke w1: ONLY w1 stops counting; w2 remains active -> effective caps become $8 USD and 8,000 tokens.
		activeWaivers.delete('w1');
		const usdBlockedAfterW1 = guards.checkDailyBudget({
			maxCostUsdPerDay: 5,
			now: BASE_NOW + MIN,
		});
		expect(usdBlockedAfterW1.allowed).toBe(false);
		expect(usdBlockedAfterW1.code).toBe('DAILY_COST_CAP_EXCEEDED');
		expect(usdBlockedAfterW1.reason).toContain('$10.00 / $8.00');

		const tokensBlockedAfterW1 = guards.checkDailyBudget({
			maxTokensPerDay: 5_000,
			now: BASE_NOW + MIN,
		});
		expect(tokensBlockedAfterW1.allowed).toBe(false);
		expect(tokensBlockedAfterW1.code).toBe('DAILY_TOKEN_CAP_EXCEEDED');
		expect(tokensBlockedAfterW1.reason).toContain((10_000).toLocaleString());
		expect(tokensBlockedAfterW1.reason).toContain((8_000).toLocaleString());

		// Usage below w2's remaining effective caps ($7 < $8, 7,000 < 8,000) is still allowed until w2 is revoked
		const guardsW2Only = new CueRuntimeGuards({
			isWaiverActive: (waiverId) => activeWaivers.has(waiverId),
		});
		guardsW2Only.grantDailyBudgetBump(
			{ extraCostUsd: 10, extraTokens: 10_000, expiresAt: sharedExpiry, waiverId: 'w1' },
			BASE_NOW
		);
		guardsW2Only.grantDailyBudgetBump(
			{ extraCostUsd: 3, extraTokens: 3_000, expiresAt: sharedExpiry, waiverId: 'w2' },
			BASE_NOW
		);
		guardsW2Only.recordUsage({ costUsd: 7, totalTokens: 7_000, timestamp: BASE_NOW }, BASE_NOW);
		expect(
			guardsW2Only.checkDailyBudget({
				maxCostUsdPerDay: 5,
				maxTokensPerDay: 5_000,
				now: BASE_NOW + MIN,
			}).allowed
		).toBe(true);

		// Revoke w2 -> effective caps drop to base ($5 USD, 5,000 tokens)
		activeWaivers.delete('w2');
		const usdBlockedAfterW2 = guardsW2Only.checkDailyBudget({
			maxCostUsdPerDay: 5,
			now: BASE_NOW + MIN,
		});
		expect(usdBlockedAfterW2.allowed).toBe(false);
		expect(usdBlockedAfterW2.reason).toContain('$7.00 / $5.00');

		const tokensBlockedAfterW2 = guardsW2Only.checkDailyBudget({
			maxTokensPerDay: 5_000,
			now: BASE_NOW + MIN,
		});
		expect(tokensBlockedAfterW2.allowed).toBe(false);
		expect(tokensBlockedAfterW2.reason).toContain((7_000).toLocaleString());
		expect(tokensBlockedAfterW2.reason).toContain((5_000).toLocaleString());
	});
});

describe('PR #2270 runtime boundary preset fallbacks, circuit breaker cooldown, and validator cap', () => {
	it('falls back to host boundary preset for daily USD/token budgets when unset while honoring explicit overrides', async () => {
		const strictPreset = getCueBoundaryPresetConfig('strict'); // $10/day, 500_000 tokens/day
		const balancedPreset = getCueBoundaryPresetConfig('balanced'); // no daily USD or token cap

		// 1. Strict preset fallback on unset settings enforces $10 USD cap
		const strictUsdGuards = new CueRuntimeGuards();
		const strictUsdLog = vi.fn();
		const strictUsdMgr = createCueRunManager({
			getSessions: () => [{ id: 's1', name: 'S1' }],
			getSessionSettings: () => ({ max_concurrent: 1, queue_size: 5 }),
			getBoundaryPresetConfig: () => strictPreset,
			runtimeGuards: strictUsdGuards,
			onCueRun: vi.fn(async (req) =>
				makeRunResult({
					runId: req.runId,
					usage: { inputTokens: 100, outputTokens: 100, totalCostUsd: 10.5 },
				})
			),
			onLog: strictUsdLog,
			onRunCompleted: vi.fn(),
			onRunStopped: vi.fn(),
		});
		const ev = createCueEvent('time.heartbeat', 'budget-sub', {});
		expect(strictUsdMgr.execute('s1', 'p', ev, 'budget-sub')).toBe(true);
		await strictUsdMgr.whenIdle();
		expect(strictUsdMgr.execute('s1', 'p', ev, 'budget-sub')).toBe(false);
		expect(strictUsdLog).toHaveBeenCalledWith(
			'warn',
			expect.stringContaining('Daily Cue spend cap reached ($10.50 / $10.00)')
		);

		// 2. Balanced ships no daily cap: estimated cost past the old $25 default never blocks
		const balancedUsdGuards = new CueRuntimeGuards();
		const balancedUsdMgr = createCueRunManager({
			getSessions: () => [{ id: 's1', name: 'S1' }],
			getSessionSettings: () => ({ max_concurrent: 1, queue_size: 5 }),
			getBoundaryPresetConfig: () => balancedPreset,
			runtimeGuards: balancedUsdGuards,
			onCueRun: vi.fn(async (req) =>
				makeRunResult({
					runId: req.runId,
					usage: { inputTokens: 100, outputTokens: 100, totalCostUsd: 15.0 },
				})
			),
			onLog: vi.fn(),
			onRunCompleted: vi.fn(),
			onRunStopped: vi.fn(),
		});
		expect(balancedUsdMgr.execute('s1', 'p', ev, 'budget-sub')).toBe(true);
		await balancedUsdMgr.whenIdle();
		// $30 and then $45 of estimated cost: every run still starts
		expect(balancedUsdMgr.execute('s1', 'p', ev, 'budget-sub')).toBe(true);
		await balancedUsdMgr.whenIdle();
		expect(balancedUsdMgr.execute('s1', 'p', ev, 'budget-sub')).toBe(true);
		await balancedUsdMgr.whenIdle();

		// 3. Explicit max_cost_usd_per_day: 50 is NOT clamped to Strict ($10),
		//    while unset max_tokens_per_day independently falls back to Strict (500,000 tokens).
		const overrideGuards = new CueRuntimeGuards();
		const overrideLog = vi.fn();
		const overrideMgr = createCueRunManager({
			getSessions: () => [{ id: 's1', name: 'S1' }],
			getSessionSettings: () => ({
				max_concurrent: 1,
				queue_size: 5,
				max_cost_usd_per_day: 50,
			}),
			getBoundaryPresetConfig: () => strictPreset,
			runtimeGuards: overrideGuards,
			onCueRun: vi.fn(async (req) =>
				makeRunResult({
					runId: req.runId,
					usage: { inputTokens: 250_000, outputTokens: 50_000, totalCostUsd: 30 },
				})
			),
			onLog: overrideLog,
			onRunCompleted: vi.fn(),
			onRunStopped: vi.fn(),
		});
		// Run 1: $30 (< $50) and 300k tokens (< 500k) -> Run 2 still allowed!
		expect(overrideMgr.execute('s1', 'p', ev, 'budget-sub')).toBe(true);
		await overrideMgr.whenIdle();
		expect(overrideMgr.execute('s1', 'p', ev, 'budget-sub')).toBe(true);
		await overrideMgr.whenIdle();
		// Now at $60 >= $50 AND 600k >= 500k -> blocked
		expect(overrideMgr.execute('s1', 'p', ev, 'budget-sub')).toBe(false);
		expect(overrideLog).toHaveBeenCalledWith(
			'warn',
			expect.stringContaining('Daily Cue spend cap reached ($60.00 / $50.00)')
		);

		// 4. Token-only fallback under Strict (500k tokens) when USD is omitted by provider
		const tokenGuards = new CueRuntimeGuards();
		const tokenLog = vi.fn();
		const tokenMgr = createCueRunManager({
			getSessions: () => [{ id: 's1', name: 'S1' }],
			getSessionSettings: () => ({ max_concurrent: 1, queue_size: 5 }),
			getBoundaryPresetConfig: () => strictPreset,
			runtimeGuards: tokenGuards,
			onCueRun: vi.fn(async (req) =>
				makeRunResult({
					runId: req.runId,
					usage: { inputTokens: 400_000, outputTokens: 150_000 },
				})
			),
			onLog: tokenLog,
			onRunCompleted: vi.fn(),
			onRunStopped: vi.fn(),
		});
		expect(tokenMgr.execute('s1', 'p', ev, 'local-sub')).toBe(true);
		await tokenMgr.whenIdle();
		expect(tokenMgr.execute('s1', 'p', ev, 'local-sub')).toBe(false);
		expect(tokenLog).toHaveBeenCalledWith(
			'warn',
			expect.stringContaining('Daily Cue token budget cap reached')
		);
	});

	it('falls back to host boundary preset for max_global_concurrent when unset and honors explicit higher or lower overrides', async () => {
		const strictPreset = getCueBoundaryPresetConfig('strict'); // max_global_concurrent = 3
		let currentSettings: CueSettings = { max_concurrent: 16, queue_size: 20 };
		let currentPreset = strictPreset;
		const resolvers: Array<() => void> = [];
		const started: string[] = [];

		const mgr = createCueRunManager({
			getSessions: () => [
				{ id: 's1', name: 'S1' },
				{ id: 's2', name: 'S2' },
			],
			getSessionSettings: () => currentSettings,
			getBoundaryPresetConfig: () => currentPreset,
			runtimeGuards: new CueRuntimeGuards(),
			onCueRun: vi.fn(async (req) => {
				started.push(req.subscriptionName);
				await new Promise<void>((resolve) => resolvers.push(resolve));
				return makeRunResult({ runId: req.runId, sessionId: req.sessionId });
			}),
			onLog: vi.fn(),
			onRunCompleted: vi.fn(),
			onRunStopped: vi.fn(),
		});

		const ev = createCueEvent('file.changed', 'sub', {});
		// Strict preset (3): first 3 start, 4th queues
		mgr.execute('s1', 'p', ev, 'sub-1');
		mgr.execute('s1', 'p', ev, 'sub-2');
		mgr.execute('s1', 'p', ev, 'sub-3');
		mgr.execute('s2', 'p', ev, 'sub-4');

		await vi.waitFor(() => expect(started).toHaveLength(3));
		expect(mgr.getQueueStatus().get('s2')).toBe(1);

		// Raising preset to Balanced (6) and draining admits the 4th run
		currentPreset = getCueBoundaryPresetConfig('balanced');
		mgr.drainAllQueues();
		await vi.waitFor(() => expect(started).toHaveLength(4));

		// Explicit override higher than Balanced (12) is honored, not clamped to 6
		currentSettings = { max_concurrent: 16, max_global_concurrent: 12, queue_size: 20 };
		for (let i = 5; i <= 8; i++) {
			mgr.execute('s2', 'p', ev, `sub-${i}`);
		}
		await vi.waitFor(() => expect(started).toHaveLength(8));

		for (const r of resolvers) r();
		await mgr.whenIdle();
	});

	it('falls back to host boundary preset for max_chain_runs, max_runs_per_hour, circuit_breaker_failures, and max_chain_depth', async () => {
		const strictPreset = getCueBoundaryPresetConfig('strict');
		// Strict: max_chain_runs=10, max_runs_per_hour=20, circuit_breaker_failures=3, max_chain_depth=5

		// 1. max_chain_runs fallback (10 under Strict)
		const chainGuards = new CueRuntimeGuards();
		const chainLog = vi.fn();
		const chainMgr = createCueRunManager({
			getSessions: () => [{ id: 's1', name: 'S1' }],
			getSessionSettings: () => ({ max_concurrent: 16, queue_size: 20 }),
			getBoundaryPresetConfig: () => strictPreset,
			runtimeGuards: chainGuards,
			onCueRun: vi.fn(async (req) => makeRunResult({ runId: req.runId })),
			onLog: chainLog,
			onRunCompleted: vi.fn(),
			onRunStopped: vi.fn(),
		});
		const chainEv = createCueEvent('agent.completed', 'hop', {});
		for (let i = 1; i <= 10; i++) {
			expect(
				chainMgr.execute(
					's1',
					`hop-${i}`,
					chainEv,
					`chain-sub-${i}`,
					undefined,
					1,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					'chain-root-strict'
				)
			).toBe(true);
		}
		expect(
			chainMgr.execute(
				's1',
				'hop-11',
				chainEv,
				'chain-sub-11',
				undefined,
				1,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				'chain-root-strict'
			)
		).toBe(false);
		expect(chainLog).toHaveBeenCalledWith('error', expect.stringContaining('max_chain_runs (10)'));
		await chainMgr.whenIdle();

		// 2. max_runs_per_hour fallback (20 under Strict) in CueRunManager & CueDispatchService
		const rateGuards = new CueRuntimeGuards();
		const rateLog = vi.fn();
		const rateMgr = createCueRunManager({
			getSessions: () => [{ id: 's1', name: 'S1' }],
			getSessionSettings: () => ({ max_concurrent: 4, queue_size: 5 }),
			getBoundaryPresetConfig: () => strictPreset,
			runtimeGuards: rateGuards,
			onCueRun: vi.fn(async (req) => makeRunResult({ runId: req.runId })),
			onLog: rateLog,
			onRunCompleted: vi.fn(),
			onRunStopped: vi.fn(),
		});
		const rateEv = createCueEvent('time.heartbeat', 'hourly-sub', {});
		for (let i = 0; i < 20; i++) {
			expect(rateMgr.execute('s1', 'p', rateEv, 'hourly-sub')).toBe(true);
			await rateMgr.whenIdle();
		}
		expect(rateMgr.execute('s1', 'p', rateEv, 'hourly-sub')).toBe(false);
		expect(rateLog).toHaveBeenCalledWith('warn', expect.stringContaining('20/20'));

		const capturedPolicies: Array<{ maxRunsPerHour?: number } | undefined> = [];
		const dispatcher = createCueDispatchService({
			getSessions: () => [{ id: 's1', name: 'S1', projectRoot: '/tmp/p1' }],
			getSessionSettings: () => ({}),
			executeRun: (...args) => {
				capturedPolicies.push(args[15]);
				return true;
			},
			onLog: vi.fn(),
		});
		// Unset max_runs_per_hour must NOT bake a host preset into dispatchPolicy.maxRunsPerHour.
		dispatcher.dispatchSubscription(
			's1',
			{ name: 'hourly-sub', event: 'time.heartbeat', enabled: true, prompt: 'go' },
			rateEv,
			'S1'
		);
		expect(capturedPolicies[0]?.maxRunsPerHour).toBeUndefined();
		// Explicit positive finite max_runs_per_hour IS captured; hostile values (0, -1, NaN, Infinity) are ignored.
		dispatcher.dispatchSubscription(
			's1',
			{
				name: 'hourly-sub',
				event: 'time.heartbeat',
				enabled: true,
				prompt: 'go',
				max_runs_per_hour: 12,
			},
			rateEv,
			'S1'
		);
		expect(capturedPolicies[1]?.maxRunsPerHour).toBe(12);
		for (const badVal of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
			capturedPolicies.length = 0;
			dispatcher.dispatchSubscription(
				's1',
				{
					name: 'hourly-sub',
					event: 'time.heartbeat',
					enabled: true,
					prompt: 'go',
					max_runs_per_hour: badVal,
				},
				rateEv,
				'S1'
			);
			expect(capturedPolicies[0]?.maxRunsPerHour).toBeUndefined();
		}

		// 3. circuit_breaker_failures fallback (3 under Strict)
		const breakerGuards = new CueRuntimeGuards();
		const onTripped = vi.fn();
		const breakerMgr = createCueRunManager({
			getSessions: () => [{ id: 's1', name: 'S1' }],
			getSessionSettings: () => ({ max_concurrent: 1, queue_size: 5 }),
			getBoundaryPresetConfig: () => strictPreset,
			runtimeGuards: breakerGuards,
			onCueRun: vi.fn(async (req) =>
				makeRunResult({ runId: req.runId, status: 'failed', exitCode: 1 })
			),
			onLog: vi.fn(),
			onRunCompleted: vi.fn(),
			onRunStopped: vi.fn(),
			onCircuitBreakerTripped: onTripped,
		});
		const flakyEv = createCueEvent('time.heartbeat', 'flaky-strict', {});
		for (let i = 0; i < 3; i++) {
			expect(breakerMgr.execute('s1', 'p', flakyEv, 'flaky-strict')).toBe(true);
			await breakerMgr.whenIdle();
		}
		expect(onTripped).toHaveBeenCalledTimes(1);
		expect(onTripped).toHaveBeenCalledWith(expect.objectContaining({ consecutiveFailures: 3 }));
		expect(breakerMgr.execute('s1', 'p', flakyEv, 'flaky-strict')).toBe(false);

		// 4. max_chain_depth fallback in CueCompletionService (5 under Strict vs explicit override 12)
		const onDispatch = vi.fn();
		const completionLog = vi.fn();
		let completionSettings: CueSettings = {};
		const completionSvc = createCueCompletionService({
			enabled: () => true,
			getSessions: () => [
				{ id: 's1', name: 'S1' },
				{ id: 's2', name: 'S2' },
			],
			getSessionConfigs: () =>
				new Map([
					[
						's2',
						{
							config: {
								settings: completionSettings,
								subscriptions: [
									{
										name: 'next-hop',
										event: 'agent.completed',
										enabled: true,
										source_session: 's1',
										prompt: 'continue',
									},
								],
							},
						},
					],
				]),
			fanInTracker: createCueFanInTracker({
				onLog: vi.fn(),
				getSessions: () => [],
				dispatchSubscription: vi.fn(() => 0),
			}),
			onDispatch,
			onLog: completionLog,
			maxChainDepth: 10,
			getBoundaryPresetConfig: () => strictPreset,
		});

		completionSvc.notifyAgentCompleted('s1', {
			status: 'completed',
			exitCode: 0,
			durationMs: 10,
			stdout: 'done',
			chainDepth: 5,
		});
		expect(onDispatch).not.toHaveBeenCalled();
		expect(completionLog).toHaveBeenCalledWith(
			'error',
			expect.stringContaining('Max chain depth (5) exceeded')
		);

		// Explicit max_chain_depth: 12 overrides Strict preset (5)
		completionSettings = { max_chain_depth: 12 };
		completionSvc.notifyAgentCompleted('s1', {
			status: 'completed',
			exitCode: 0,
			durationMs: 10,
			stdout: 'done',
			chainDepth: 5,
		});
		expect(onDispatch).toHaveBeenCalledTimes(1);
	});

	it('wires desktop policy service preset into CueEngine fallback for unset settings', async () => {
		const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-engine-preset-userdata-'));
		const prevUserData = process.env.MAESTRO_USER_DATA;
		process.env.MAESTRO_USER_DATA = userDataDir;
		const sessions = [createMockSession({ id: 's1', name: 'Agent 1', projectRoot: '/tmp/preset' })];
		const config: CueConfig = {
			settings: { max_concurrent: 2, queue_size: 5 },
			subscriptions: [
				{
					name: 'next-hop',
					event: 'agent.completed',
					enabled: true,
					source_session: 's1',
					prompt: 'continue',
				},
			],
		};

		const loadSpy = vi
			.spyOn(yamlLoader, 'loadCueConfigDetailed')
			.mockReturnValue({ ok: true, config, warnings: [] });
		const watchSpy = vi.spyOn(yamlLoader, 'watchCueYaml').mockReturnValue(() => {});
		const onLog = vi.fn();
		const onCueRun = vi.fn(async (req) => makeRunResult({ runId: req.runId }));

		const fakePolicyService = {
			getPreset: () => ({
				preset: 'strict',
				requestedPreset: 'strict',
				enterpriseMaxPreset: 'power-user',
				clamped: false,
				config: getCueBoundaryPresetConfig('strict'),
			}),
		} as unknown as CuePolicyService;
		setDesktopCuePolicyService(fakePolicyService);

		const engine = new CueEngine(createMockDeps({ getSessions: () => sessions, onCueRun, onLog }));
		try {
			await engine.start();
			engine.notifyAgentCompleted('s1', {
				status: 'completed',
				exitCode: 0,
				durationMs: 10,
				stdout: 'ok',
				chainDepth: 5,
			});
			expect(onCueRun).not.toHaveBeenCalled();
			expect(onLog).toHaveBeenCalledWith(
				'error',
				expect.stringContaining('Max chain depth (5) exceeded')
			);
		} finally {
			engine.stop();
			setDesktopCuePolicyService(null);
			loadSpy.mockRestore();
			watchSpy.mockRestore();
			if (prevUserData === undefined) {
				delete process.env.MAESTRO_USER_DATA;
			} else {
				process.env.MAESTRO_USER_DATA = prevUserData;
			}
			fs.rmSync(userDataDir, { recursive: true, force: true });
		}
	});

	it('wires circuit_breaker_cooldown_minutes into recordRunOutcome cooldownMs and falls back to default when absent', async () => {
		vi.useFakeTimers();
		try {
			const baseNow = new Date('2026-06-01T12:00:00Z').getTime();
			vi.setSystemTime(baseNow);

			// 1. Custom 3-minute cooldown
			const customGuards = new CueRuntimeGuards();
			const customMgr = createCueRunManager({
				getSessions: () => [{ id: 's1', name: 'S1' }],
				getSessionSettings: () => ({
					max_concurrent: 1,
					queue_size: 5,
					circuit_breaker_failures: 2,
					circuit_breaker_cooldown_minutes: 3,
				}),
				runtimeGuards: customGuards,
				onCueRun: vi.fn(async (req) =>
					makeRunResult({ runId: req.runId, status: 'failed', exitCode: 1 })
				),
				onLog: vi.fn(),
				onRunCompleted: vi.fn(),
				onRunStopped: vi.fn(),
			});
			const ev = createCueEvent('time.heartbeat', 'cooldown-sub', {});
			expect(customMgr.execute('s1', 'p', ev, 'cooldown-sub')).toBe(true);
			await customMgr.whenIdle();
			expect(customMgr.execute('s1', 'p', ev, 'cooldown-sub')).toBe(true);
			await customMgr.whenIdle();

			const customState = customGuards.getCircuitBreakerState('s1\u0000cooldown-sub');
			expect(customState?.openUntil).toBe(baseNow + 3 * 60_000);

			// Blocked just before 3 minutes, allowed for half-open probe at 3 minutes
			vi.setSystemTime(baseNow + 3 * 60_000 - 1_000);
			expect(customMgr.execute('s1', 'p', ev, 'cooldown-sub')).toBe(false);
			vi.setSystemTime(baseNow + 3 * 60_000);
			expect(customMgr.execute('s1', 'p', ev, 'cooldown-sub')).toBe(true);
			await customMgr.whenIdle();

			// 2. Omitted cooldown falls back to default 15 minutes
			vi.setSystemTime(baseNow);
			const defaultGuards = new CueRuntimeGuards();
			const defaultMgr = createCueRunManager({
				getSessions: () => [{ id: 's1', name: 'S1' }],
				getSessionSettings: () => ({
					max_concurrent: 1,
					queue_size: 5,
					circuit_breaker_failures: 1,
				}),
				runtimeGuards: defaultGuards,
				onCueRun: vi.fn(async (req) =>
					makeRunResult({ runId: req.runId, status: 'failed', exitCode: 1 })
				),
				onLog: vi.fn(),
				onRunCompleted: vi.fn(),
				onRunStopped: vi.fn(),
			});
			expect(defaultMgr.execute('s1', 'p', ev, 'default-cooldown-sub')).toBe(true);
			await defaultMgr.whenIdle();

			const defaultState = defaultGuards.getCircuitBreakerState('s1\u0000default-cooldown-sub');
			expect(defaultState?.openUntil).toBe(baseNow + 15 * 60_000);
		} finally {
			vi.useRealTimers();
		}
	});

	it('accepts positive finite integers for susfactor_max_chars in validateSettings (runtime clamps > 100000)', () => {
		expect(validateSettings({ susfactor_max_chars: 1 })).toEqual([]);
		expect(validateSettings({ susfactor_max_chars: 999 })).toEqual([]);
		expect(validateSettings({ susfactor_max_chars: 1_000 })).toEqual([]);
		expect(validateSettings({ susfactor_max_chars: 100_000 })).toEqual([]);
		// Legacy cue.yaml values above 100,000 must still load and clamp at runtime.
		expect(validateSettings({ susfactor_max_chars: 100_001 })).toEqual([]);
		expect(resolveSusFactorMaxChars(100_001)).toBe(100_000);

		expect(validateSettings({ susfactor_max_chars: 0 })).toHaveLength(1);
		expect(validateSettings({ susfactor_max_chars: -5 })).toHaveLength(1);
		expect(validateSettings({ susfactor_max_chars: 10_000.5 })).toHaveLength(1);
		expect(validateSettings({ susfactor_max_chars: Number.POSITIVE_INFINITY })).toHaveLength(1);
		expect(validateSettings({ susfactor_max_chars: Number.NaN })).toHaveLength(1);
	});

	it('enforces live power-user -> strict preset downgrade and cleared max_runs_per_hour on queued runs at drain time', async () => {
		const powerUserPreset = getCueBoundaryPresetConfig('power-user'); // 300/hr
		const strictPreset = getCueBoundaryPresetConfig('strict'); // 20/hr

		// Case 1: unset max_runs_per_hour queued under power-user (300/hr), then downgraded to strict (20/hr) before drain
		const guards1 = new CueRuntimeGuards();
		const log1 = vi.fn();
		let activePreset = powerUserPreset;
		let finishFirstRun!: () => void;
		const started1: string[] = [];

		const mgr1 = createCueRunManager({
			getSessions: () => [{ id: 's1', name: 'S1' }],
			getSessionSettings: () => ({ max_concurrent: 1, queue_size: 5 }),
			getBoundaryPresetConfig: () => activePreset,
			runtimeGuards: guards1,
			onCueRun: vi.fn(async (req) => {
				started1.push(req.prompt);
				if (req.prompt === 'run-20') {
					await new Promise<void>((resolve) => {
						finishFirstRun = resolve;
					});
				}
				return makeRunResult({ runId: req.runId, sessionId: req.sessionId });
			}),
			onLog: log1,
			onRunCompleted: vi.fn(),
			onRunStopped: vi.fn(),
		});

		const ev1 = createCueEvent('time.heartbeat', 'queued-rate-sub', {});
		// Pre-record 19 prior starts in the current hour, start #20 (occupies sole slot), queue #21 under power-user (300/hr).
		for (let i = 0; i < 19; i++) {
			guards1.recordSubscriptionRunStart('s1\u0000queued-rate-sub');
		}
		expect(mgr1.execute('s1', 'run-20', ev1, 'queued-rate-sub')).toBe(true);
		expect(mgr1.execute('s1', 'run-21', ev1, 'queued-rate-sub')).toBe(true);
		expect(mgr1.getQueueStatus().get('s1')).toBe(1);

		// Downgrade live host preset from power-user (300/hr) -> strict (20/hr) before run-20 completes.
		activePreset = strictPreset;
		finishFirstRun();
		await mgr1.whenIdle();

		// run-21 must remain queued (rate-limited at 20/20 under strict), NOT executed.
		expect(started1).toEqual(['run-20']);
		expect(mgr1.getQueueStatus().get('s1')).toBe(1);
		expect(log1).toHaveBeenCalledWith('warn', expect.stringContaining('20/20'));
		mgr1.reset();

		// Case 2: queued run carrying stale dispatchPolicy.maxRunsPerHour=180 after ownerSettings.max_runs_per_hour is cleared
		const guards2 = new CueRuntimeGuards();
		const log2 = vi.fn();
		let liveOwnerSettings: CueSettings = {
			max_concurrent: 1,
			queue_size: 5,
			max_runs_per_hour: 180,
		};
		let finishClearedFirst!: () => void;
		const started2: string[] = [];

		const mgr2 = createCueRunManager({
			getSessions: () => [{ id: 's1', name: 'S1' }],
			getSessionSettings: () => liveOwnerSettings,
			getBoundaryPresetConfig: () => strictPreset,
			runtimeGuards: guards2,
			onCueRun: vi.fn(async (req) => {
				started2.push(req.prompt);
				if (req.prompt === 'c-20') {
					await new Promise<void>((resolve) => {
						finishClearedFirst = resolve;
					});
				}
				return makeRunResult({ runId: req.runId, sessionId: req.sessionId });
			}),
			onLog: log2,
			onRunCompleted: vi.fn(),
			onRunStopped: vi.fn(),
		});

		const ev2 = createCueEvent('time.heartbeat', 'cleared-rate-sub', {});
		for (let i = 0; i < 19; i++) {
			guards2.recordSubscriptionRunStart('s1\u0000cleared-rate-sub');
		}
		expect(
			mgr2.execute(
				's1',
				'c-20',
				ev2,
				'cleared-rate-sub',
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				{ sourceSessionId: 's1', maxRunsPerHour: 180 }
			)
		).toBe(true);
		expect(
			mgr2.execute(
				's1',
				'c-21',
				ev2,
				'cleared-rate-sub',
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				{ sourceSessionId: 's1', maxRunsPerHour: 180 }
			)
		).toBe(true);

		// Reset to preset clears max_runs_per_hour from live session settings while c-21 is queued.
		liveOwnerSettings = { max_concurrent: 1, queue_size: 5 };
		finishClearedFirst();
		await mgr2.whenIdle();

		// Stale dispatchPolicy.maxRunsPerHour=180 must NOT bypass strict (20/20) once live settings are cleared.
		expect(started2).toEqual(['c-20']);
		expect(mgr2.getQueueStatus().get('s1')).toBe(1);
		expect(log2).toHaveBeenCalledWith('warn', expect.stringContaining('20/20'));
		mgr2.reset();

		// Case 3: orphaned snapshot (policySettings === undefined) still honors explicit dispatchPolicy.maxRunsPerHour
		const guards3 = new CueRuntimeGuards();
		const log3 = vi.fn();
		const mgr3 = createCueRunManager({
			getSessions: () => [{ id: 's-target', name: 'Target' }],
			getSessionSettings: (id) =>
				id === 's-target' ? { max_concurrent: 2, queue_size: 5 } : undefined,
			getBoundaryPresetConfig: () => strictPreset,
			runtimeGuards: guards3,
			onCueRun: vi.fn(async (req) => makeRunResult({ runId: req.runId })),
			onLog: log3,
			onRunCompleted: vi.fn(),
			onRunStopped: vi.fn(),
		});
		const ev3 = createCueEvent('time.heartbeat', 'orphan-sub', {});
		expect(
			mgr3.execute(
				's-target',
				'p1',
				ev3,
				'orphan-sub',
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				{ sourceSessionId: 's-unloaded-owner', maxRunsPerHour: 1 }
			)
		).toBe(true);
		await mgr3.whenIdle();
		expect(
			mgr3.execute(
				's-target',
				'p2',
				ev3,
				'orphan-sub',
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				{ sourceSessionId: 's-unloaded-owner', maxRunsPerHour: 1 }
			)
		).toBe(false);
		expect(log3).toHaveBeenCalledWith('warn', expect.stringContaining('1/1'));
	});

	it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
		'fails closed to active strict preset when runtime limits contain hostile value %s',
		async (badValue) => {
			const strictPreset = getCueBoundaryPresetConfig('strict');
			// Strict: max_chain_runs=10, max_runs_per_hour=20, circuit_breaker_failures=3,
			// max_global_concurrent=3, max_cost_usd_per_day=10, max_tokens_per_day=500_000

			// 1. max_chain_runs falls back to strict (10) instead of failing open
			const chainGuards = new CueRuntimeGuards();
			const chainLog = vi.fn();
			const chainMgr = createCueRunManager({
				getSessions: () => [{ id: 's1', name: 'S1' }],
				getSessionSettings: () => ({
					max_concurrent: 16,
					queue_size: 20,
					max_chain_runs: badValue,
				}),
				getBoundaryPresetConfig: () => strictPreset,
				runtimeGuards: chainGuards,
				onCueRun: vi.fn(async (req) => makeRunResult({ runId: req.runId })),
				onLog: chainLog,
				onRunCompleted: vi.fn(),
				onRunStopped: vi.fn(),
			});
			const chainEv = createCueEvent('agent.completed', 'hop', {});
			for (let i = 1; i <= 10; i++) {
				expect(
					chainMgr.execute(
						's1',
						`h-${i}`,
						chainEv,
						`sub-${i}`,
						undefined,
						1,
						undefined,
						undefined,
						undefined,
						undefined,
						undefined,
						'hostile-root'
					)
				).toBe(true);
			}
			expect(
				chainMgr.execute(
					's1',
					'h-11',
					chainEv,
					'sub-11',
					undefined,
					1,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					'hostile-root'
				)
			).toBe(false);
			expect(chainLog).toHaveBeenCalledWith(
				'error',
				expect.stringContaining('max_chain_runs (10)')
			);
			await chainMgr.whenIdle();

			// 2. max_runs_per_hour falls back to strict (20) instead of failing open
			const rateGuards = new CueRuntimeGuards();
			const rateLog = vi.fn();
			const rateMgr = createCueRunManager({
				getSessions: () => [{ id: 's1', name: 'S1' }],
				getSessionSettings: () => ({
					max_concurrent: 4,
					queue_size: 5,
					max_runs_per_hour: badValue,
				}),
				getBoundaryPresetConfig: () => strictPreset,
				runtimeGuards: rateGuards,
				onCueRun: vi.fn(async (req) => makeRunResult({ runId: req.runId })),
				onLog: rateLog,
				onRunCompleted: vi.fn(),
				onRunStopped: vi.fn(),
			});
			for (let i = 0; i < 20; i++) {
				rateGuards.recordSubscriptionRunStart('s1\u0000hostile-rate');
			}
			expect(
				rateMgr.execute(
					's1',
					'p',
					createCueEvent('time.heartbeat', 'hostile-rate', {}),
					'hostile-rate'
				)
			).toBe(false);
			expect(rateLog).toHaveBeenCalledWith('warn', expect.stringContaining('20/20'));

			// 3. circuit_breaker_failures falls back to strict (3) instead of DEFAULT_CIRCUIT_BREAKER_FAILURES (5)
			const breakerGuards = new CueRuntimeGuards();
			const onTripped = vi.fn();
			const breakerMgr = createCueRunManager({
				getSessions: () => [{ id: 's1', name: 'S1' }],
				getSessionSettings: () => ({
					max_concurrent: 1,
					queue_size: 5,
					circuit_breaker_failures: badValue,
				}),
				getBoundaryPresetConfig: () => strictPreset,
				runtimeGuards: breakerGuards,
				onCueRun: vi.fn(async (req) =>
					makeRunResult({ runId: req.runId, status: 'failed', exitCode: 1 })
				),
				onLog: vi.fn(),
				onRunCompleted: vi.fn(),
				onRunStopped: vi.fn(),
				onCircuitBreakerTripped: onTripped,
			});
			const flakyEv = createCueEvent('time.heartbeat', 'hostile-breaker', {});
			for (let i = 0; i < 3; i++) {
				expect(breakerMgr.execute('s1', 'p', flakyEv, 'hostile-breaker')).toBe(true);
				await breakerMgr.whenIdle();
			}
			expect(onTripped).toHaveBeenCalledTimes(1);
			expect(onTripped).toHaveBeenCalledWith(expect.objectContaining({ consecutiveFailures: 3 }));
		}
	);

	it('applies preset max_tokens_per_day fallback ONLY when usage lacks USD pricing while preserving explicit max_tokens_per_day', async () => {
		const strictPreset = getCueBoundaryPresetConfig('strict'); // $10/day, 500_000 tokens/day
		const ev = createCueEvent('time.heartbeat', 'priced-token-sub', {});

		// 1. Fully priced usage ($2 < $10) exceeding Strict's 500k preset token fallback
		//    must NOT be blocked when max_tokens_per_day is unset.
		const pricedGuards = new CueRuntimeGuards();
		const pricedMgr = createCueRunManager({
			getSessions: () => [{ id: 's1', name: 'S1' }],
			getSessionSettings: () => ({ max_concurrent: 1, queue_size: 5 }),
			getBoundaryPresetConfig: () => strictPreset,
			runtimeGuards: pricedGuards,
			onCueRun: vi.fn(async (req) =>
				makeRunResult({
					runId: req.runId,
					usage: { inputTokens: 600_000, outputTokens: 100_000, totalCostUsd: 2.0 },
				})
			),
			onLog: vi.fn(),
			onRunCompleted: vi.fn(),
			onRunStopped: vi.fn(),
		});
		expect(pricedMgr.execute('s1', 'p1', ev, 'priced-token-sub')).toBe(true);
		await pricedMgr.whenIdle();
		// 700k tokens > 500k preset fallback, but all usage has USD pricing ($2 < $10) -> allowed!
		expect(pricedMgr.execute('s1', 'p2', ev, 'priced-token-sub')).toBe(true);
		await pricedMgr.whenIdle();

		// 2. Explicit user-configured max_tokens_per_day IS still enforced on priced usage.
		const explicitGuards = new CueRuntimeGuards();
		const explicitLog = vi.fn();
		const explicitMgr = createCueRunManager({
			getSessions: () => [{ id: 's1', name: 'S1' }],
			getSessionSettings: () => ({
				max_concurrent: 1,
				queue_size: 5,
				max_tokens_per_day: 500_000,
			}),
			getBoundaryPresetConfig: () => strictPreset,
			runtimeGuards: explicitGuards,
			onCueRun: vi.fn(async (req) =>
				makeRunResult({
					runId: req.runId,
					usage: { inputTokens: 600_000, outputTokens: 100_000, totalCostUsd: 2.0 },
				})
			),
			onLog: explicitLog,
			onRunCompleted: vi.fn(),
			onRunStopped: vi.fn(),
		});
		expect(explicitMgr.execute('s1', 'p1', ev, 'priced-token-sub')).toBe(true);
		await explicitMgr.whenIdle();
		expect(explicitMgr.execute('s1', 'p2', ev, 'priced-token-sub')).toBe(false);
		expect(explicitLog).toHaveBeenCalledWith(
			'warn',
			expect.stringContaining('Daily Cue token budget cap reached')
		);
	});

	it('rechecks live max_chain_runs on queue drain for reserved slots without double-counting the entry or later queued entries', async () => {
		let liveMaxChainRuns = 10;
		const guards = new CueRuntimeGuards();
		const log = vi.fn();
		const started: string[] = [];
		const resolvers: Array<() => void> = [];

		const mgr = createCueRunManager({
			getSessions: () => [{ id: 's1', name: 'S1' }],
			getSessionSettings: () => ({
				max_concurrent: 1,
				queue_size: 10,
				max_chain_runs: liveMaxChainRuns,
			}),
			runtimeGuards: guards,
			onCueRun: vi.fn(async (req) => {
				started.push(req.prompt);
				await new Promise<void>((resolve) => resolvers.push(resolve));
				return makeRunResult({ runId: req.runId, sessionId: req.sessionId });
			}),
			onLog: log,
			onRunCompleted: vi.fn(),
			onRunStopped: vi.fn(),
		});

		const ev = createCueEvent('agent.completed', 'chain-sub', {});
		const chainRoot = 'chain-live-recheck';
		// Under max_chain_runs=10: hop-1 starts, hop-2/hop-3/hop-4 queue with reserved slots (count=4).
		for (const hop of ['hop-1', 'hop-2', 'hop-3', 'hop-4']) {
			expect(
				mgr.execute(
					's1',
					hop,
					ev,
					hop,
					undefined,
					1,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					chainRoot
				)
			).toBe(true);
		}
		expect(started).toEqual(['hop-1']);
		expect(mgr.getQueueStatus().get('s1')).toBe(3);

		// Lower live max_chain_runs to 2 before hop-1 finishes: hop-2 fits (2nd run), hop-3 & hop-4 exceed cap.
		liveMaxChainRuns = 2;
		resolvers.shift()!();
		await vi.waitFor(() => expect(started).toEqual(['hop-1', 'hop-2']));

		// Finish hop-2 -> hop-3 and hop-4 must both be blocked on drain.
		resolvers.shift()!();
		await mgr.whenIdle();

		expect(started).toEqual(['hop-1', 'hop-2']);
		expect(mgr.getQueueStatus().size).toBe(0);
		expect(log).toHaveBeenCalledWith('error', expect.stringContaining('max_chain_runs (2)'));
	});

	it('reads current circuit breaker settings at run completion rather than stale run-start snapshot', async () => {
		vi.useFakeTimers();
		try {
			const baseNow = new Date('2026-06-01T12:00:00Z').getTime();
			vi.setSystemTime(baseNow);

			let liveSettings: CueSettings = {
				max_concurrent: 1,
				queue_size: 5,
				circuit_breaker_failures: 5,
				circuit_breaker_cooldown_minutes: 30,
			};
			let finishRun!: () => void;
			const guards = new CueRuntimeGuards();
			const onTripped = vi.fn();

			const mgr = createCueRunManager({
				getSessions: () => [{ id: 's1', name: 'S1' }],
				getSessionSettings: () => liveSettings,
				runtimeGuards: guards,
				onCueRun: vi.fn(async (req) => {
					await new Promise<void>((resolve) => {
						finishRun = resolve;
					});
					return makeRunResult({ runId: req.runId, status: 'failed', exitCode: 1 });
				}),
				onLog: vi.fn(),
				onRunCompleted: vi.fn(),
				onRunStopped: vi.fn(),
				onCircuitBreakerTripped: onTripped,
			});

			const ev = createCueEvent('time.heartbeat', 'dynamic-breaker', {});
			expect(mgr.execute('s1', 'p', ev, 'dynamic-breaker')).toBe(true);

			// Tighten circuit breaker settings WHILE the run is still in flight.
			liveSettings = {
				max_concurrent: 1,
				queue_size: 5,
				circuit_breaker_failures: 1,
				circuit_breaker_cooldown_minutes: 4,
			};
			finishRun();
			await mgr.whenIdle();

			expect(onTripped).toHaveBeenCalledTimes(1);
			expect(onTripped).toHaveBeenCalledWith(expect.objectContaining({ consecutiveFailures: 1 }));
			expect(guards.getCircuitBreakerState('s1\u0000dynamic-breaker')?.openUntil).toBe(
				baseNow + 4 * 60_000
			);
		} finally {
			vi.useRealTimers();
		}
	});

	it('resolves saved desktop preset and enterprise ceiling in CueEngine before policy UI initializes', async () => {
		const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-engine-startup-preset-'));
		const prevUserData = process.env.MAESTRO_USER_DATA;
		process.env.MAESTRO_USER_DATA = userDataDir;
		fs.writeFileSync(
			path.join(userDataDir, 'maestro-settings.json'),
			JSON.stringify({ cueBoundaryPreset: 'power-user' }),
			'utf8'
		);

		const sessions = [
			createMockSession({ id: 's1', name: 'Agent 1', projectRoot: '/tmp/startup' }),
		];
		const config: CueConfig = {
			settings: { max_concurrent: 2, queue_size: 5 },
			subscriptions: [
				{
					name: 'next-hop',
					event: 'agent.completed',
					enabled: true,
					source_session: 's1',
					prompt: 'continue',
				},
			],
		};
		const loadSpy = vi
			.spyOn(yamlLoader, 'loadCueConfigDetailed')
			.mockReturnValue({ ok: true, config, warnings: [] });
		const watchSpy = vi.spyOn(yamlLoader, 'watchCueYaml').mockReturnValue(() => {});
		const onLog = vi.fn();
		const onCueRun = vi.fn(async (req) => makeRunResult({ runId: req.runId }));

		setDesktopCuePolicyService(null);
		setInstalledCueEnterprisePolicyProvider(null);

		const engine = new CueEngine(createMockDeps({ getSessions: () => sessions, onCueRun, onLog }));
		try {
			await engine.start();

			// 1. Saved 'power-user' (max_chain_depth=12) allows depth 10 even with policyService === null.
			engine.notifyAgentCompleted('s1', {
				status: 'completed',
				exitCode: 0,
				durationMs: 10,
				stdout: 'ok',
				chainDepth: 10,
			});
			await vi.waitFor(() => expect(onCueRun).toHaveBeenCalledTimes(1));

			// 2. Enterprise ceiling 'strict' (max_chain_depth=5) clamps saved 'power-user' down to 5.
			setInstalledCueEnterprisePolicyProvider({
				getStatus: () => ({
					appliedRevision: 1,
					connectivity: 'online',
					management: 'managed',
					admission: { possible: true },
				}),
				getInstalledCeiling: () => ({
					policyRevision: 1,
					maxPreset: 'strict',
					rules: {},
				}),
			});
			engine.notifyAgentCompleted('s1', {
				status: 'completed',
				exitCode: 0,
				durationMs: 10,
				stdout: 'ok',
				chainDepth: 5,
			});
			expect(onCueRun).toHaveBeenCalledTimes(1);
			expect(onLog).toHaveBeenCalledWith(
				'error',
				expect.stringContaining('Max chain depth (5) exceeded')
			);
		} finally {
			engine.stop();
			setInstalledCueEnterprisePolicyProvider(null);
			setDesktopCuePolicyService(null);
			loadSpy.mockRestore();
			watchSpy.mockRestore();
			if (prevUserData === undefined) {
				delete process.env.MAESTRO_USER_DATA;
			} else {
				process.env.MAESTRO_USER_DATA = prevUserData;
			}
			fs.rmSync(userDataDir, { recursive: true, force: true });
		}
	});

	it('guards CueEngine boundary preset read failures so run finalization and queue draining never abort', async () => {
		const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-engine-preset-throw-'));
		const prevUserData = process.env.MAESTRO_USER_DATA;
		process.env.MAESTRO_USER_DATA = userDataDir;

		const sessions = [createMockSession({ id: 's1', name: 'Agent 1', projectRoot: '/tmp/throw' })];
		const config: CueConfig = {
			settings: { max_concurrent: 1, queue_size: 5 },
			subscriptions: [
				{
					name: 'flaky-run',
					event: 'cli.trigger',
					enabled: true,
					prompt: 'run',
				},
			],
		};
		const loadSpy = vi
			.spyOn(yamlLoader, 'loadCueConfigDetailed')
			.mockReturnValue({ ok: true, config, warnings: [] });
		const watchSpy = vi.spyOn(yamlLoader, 'watchCueYaml').mockReturnValue(() => {});
		const onLog = vi.fn();
		let throwOnPreset = false;
		let finishFirst!: () => void;
		const completedRunIds: string[] = [];
		const onCueRun = vi.fn(async (req) => {
			if (completedRunIds.length === 0) {
				await new Promise<void>((resolve) => {
					finishFirst = resolve;
				});
			}
			completedRunIds.push(req.runId);
			return makeRunResult({ runId: req.runId, status: 'failed', exitCode: 1 });
		});

		const flakyPolicyService = {
			getPreset: () => {
				if (throwOnPreset) {
					throw new Error('simulated corrupt settings store');
				}
				return {
					preset: 'strict',
					requestedPreset: 'strict',
					enterpriseMaxPreset: 'power-user',
					clamped: false,
					config: getCueBoundaryPresetConfig('strict'),
				};
			},
		} as unknown as CuePolicyService;
		setDesktopCuePolicyService(flakyPolicyService);

		const engine = new CueEngine(createMockDeps({ getSessions: () => sessions, onCueRun, onLog }));
		try {
			await engine.start();
			expect(engine.triggerSubscription('flaky-run')).toBe(true);
			expect(engine.triggerSubscription('flaky-run')).toBe(true);
			await vi.waitFor(() => expect(onCueRun).toHaveBeenCalledTimes(1));

			// Corrupt the preset store right before run 1 finishes: finalization must still
			// log the fallback warning, complete activity bookkeeping, and drain queued run 2.
			throwOnPreset = true;
			finishFirst();
			await vi.waitFor(() => expect(onCueRun).toHaveBeenCalledTimes(2));
			await vi.waitFor(() => expect(engine.getActivityLog()).toHaveLength(2));
			expect(onLog).toHaveBeenCalledWith(
				'warn',
				expect.stringContaining('Failed to resolve boundary preset')
			);
		} finally {
			engine.stop();
			setDesktopCuePolicyService(null);
			loadSpy.mockRestore();
			watchSpy.mockRestore();
			if (prevUserData === undefined) {
				delete process.env.MAESTRO_USER_DATA;
			} else {
				process.env.MAESTRO_USER_DATA = prevUserData;
			}
			fs.rmSync(userDataDir, { recursive: true, force: true });
		}
	});

	it('warns and loads legacy cue.yaml with cooldown > 1440, susfactor_max_chars: 0, or unknown susfactor_fail_mode while strict validateSettings still rejects them', () => {
		expect(validateSettings({ circuit_breaker_cooldown_minutes: 1441 })).toHaveLength(1);
		expect(validateSettings({ susfactor_max_chars: 0 })).toHaveLength(1);
		expect(validateSettings({ susfactor_fail_mode: 'legacy-unknown' })).toHaveLength(1);

		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-legacy-yaml-load-'));
		try {
			const maestroDir = path.join(tmpRoot, '.maestro');
			fs.mkdirSync(maestroDir, { recursive: true });
			fs.writeFileSync(
				path.join(maestroDir, 'cue.yaml'),
				[
					'settings:',
					'  circuit_breaker_cooldown_minutes: 1441',
					'  timeout_minutes: 600',
					'  queue_size: 8000',
					'  susfactor_max_chars: 0',
					'  susfactor_fail_mode: legacy-unknown',
					'subscriptions:',
					'  - name: heartbeat-ok',
					'    event: time.heartbeat',
					'    interval_minutes: 15',
					'    prompt: check health',
				].join('\n'),
				'utf8'
			);

			const loaded = yamlLoader.loadCueConfigDetailed(tmpRoot);
			expect(loaded.ok).toBe(true);
			if (!loaded.ok) return;
			expect(loaded.config.subscriptions).toHaveLength(1);
			expect(loaded.config.subscriptions[0]?.name).toBe('heartbeat-ok');
			// Cooldown is clamped into the 1-1440 range; invalid SusFactor values fall back to defaults.
			expect(loaded.config.settings.circuit_breaker_cooldown_minutes).toBe(1440);
			// Timeout and queue above the policy ceilings run at the ceilings.
			expect(loaded.config.settings.timeout_minutes).toBe(480);
			expect(loaded.config.settings.queue_size).toBe(5000);
			expect(loaded.warnings.some((w) => w.includes('timeout_minutes'))).toBe(true);
			expect(loaded.warnings.some((w) => w.includes('queue_size'))).toBe(true);
			expect(loaded.config.settings.susfactor_max_chars).toBeUndefined();
			expect(loaded.config.settings.susfactor_fail_mode).toBeUndefined();
			expect(loaded.warnings.some((w) => w.includes('circuit_breaker_cooldown_minutes'))).toBe(
				true
			);
			expect(loaded.warnings.some((w) => w.includes('susfactor_max_chars'))).toBe(true);
			expect(loaded.warnings.some((w) => w.includes('susfactor_fail_mode'))).toBe(true);
		} finally {
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it('counts only unpriced tokens against preset max_tokens_per_day fallback while explicit max_tokens_per_day counts all tokens', () => {
		vi.useFakeTimers();
		try {
			const guards = new CueRuntimeGuards();
			const baseNow = new Date('2026-06-01T12:00:00Z').getTime();
			vi.setSystemTime(baseNow);
			// 700,000 priced tokens costing $2 (well under Strict's $10/day cap) + 1 unpriced token.
			guards.recordUsage(
				{ costUsd: 2.0, totalTokens: 700_000, timestamp: baseNow - 10_000 },
				baseNow
			);
			guards.recordUsage({ costUsd: null, totalTokens: 1, timestamp: baseNow - 5_000 }, baseNow);

			let liveSettings: CueSettings = { max_concurrent: 1, queue_size: 5 };
			const onCueRun = vi.fn(async (req) => makeRunResult({ runId: req.runId }));
			const onRuntimeGuardHit = vi.fn();

			const mgr = createCueRunManager({
				getSessions: () => [{ id: 's1', name: 'S1' }],
				getSessionSettings: () => liveSettings,
				getBoundaryPresetConfig: () => getCueBoundaryPresetConfig('strict'),
				runtimeGuards: guards,
				onCueRun,
				onLog: vi.fn(),
				onRunCompleted: vi.fn(),
				onRunStopped: vi.fn(),
				onRuntimeGuardHit,
			});

			const ev = createCueEvent('time.heartbeat', 'mixed-budget', {});
			// Strict preset fallback (500,000) only compares against unpricedTokens (1 < 500,000) -> allowed!
			expect(mgr.execute('s1', 'p', ev, 'mixed-budget')).toBe(true);
			expect(onRuntimeGuardHit).not.toHaveBeenCalled();

			// Retry time for preset unpriced token fallback uses the oldest UNPRICED sample, not the older priced sample.
			guards.recordUsage(
				{ costUsd: null, totalTokens: 500_000, timestamp: baseNow - 2_000 },
				baseNow
			);
			const unpricedDecision = guards.checkDailyBudget({
				maxCostUsdPerDay: 10,
				maxUnpricedTokensPerDay: 500_000,
				now: baseNow,
			});
			expect(unpricedDecision.allowed).toBe(false);
			expect(unpricedDecision.code).toBe('DAILY_TOKEN_CAP_EXCEEDED');
			expect(unpricedDecision.cooldownUntil).toBe(baseNow - 5_000 + 24 * 60 * 60 * 1000);

			// Explicit user max_tokens_per_day still compares against ALL tokens (priced + unpriced).
			liveSettings = { max_concurrent: 1, queue_size: 5, max_tokens_per_day: 600_000 };
			const explicitGuards = new CueRuntimeGuards();
			explicitGuards.recordUsage(
				{ costUsd: 2.0, totalTokens: 700_000, timestamp: baseNow },
				baseNow
			);
			const explicitHit = vi.fn();
			const explicitMgr = createCueRunManager({
				getSessions: () => [{ id: 's1', name: 'S1' }],
				getSessionSettings: () => liveSettings,
				getBoundaryPresetConfig: () => getCueBoundaryPresetConfig('strict'),
				runtimeGuards: explicitGuards,
				onCueRun: vi.fn(async (req) => makeRunResult({ runId: req.runId })),
				onLog: vi.fn(),
				onRunCompleted: vi.fn(),
				onRunStopped: vi.fn(),
				onQueuedGuardHold: explicitHit,
			});
			expect(explicitMgr.execute('s1', 'p', ev, 'explicit-budget')).toBe(false);
			expect(explicitHit).toHaveBeenCalledWith(
				expect.objectContaining({
					guardKind: 'cost_cap',
					reason: expect.stringContaining('700,000 / 600,000 tokens'),
				})
			);
		} finally {
			vi.useRealTimers();
		}
	});

	it('enforces live max_chain_depth before launching queued descendants and direct fan-in dispatches', async () => {
		let preset = getCueBoundaryPresetConfig('power-user'); // max_chain_depth = 12
		let liveSettings: CueSettings = { max_concurrent: 1, queue_size: 10 };
		let finishFirst!: () => void;
		const started: string[] = [];
		const onLog = vi.fn();

		const mgr = createCueRunManager({
			getSessions: () => [{ id: 's1', name: 'S1' }],
			getSessionSettings: () => liveSettings,
			getBoundaryPresetConfig: () => preset,
			maxChainDepth: 10,
			onCueRun: vi.fn(async (req) => {
				started.push(req.subscriptionName);
				if (req.subscriptionName === 'root-run') {
					await new Promise<void>((resolve) => {
						finishFirst = resolve;
					});
				}
				return makeRunResult({ runId: req.runId, subscriptionName: req.subscriptionName });
			}),
			onLog,
			onRunCompleted: vi.fn(),
			onRunStopped: vi.fn(),
		});

		// Start a root run and queue two descendants under Power User: depth 2 (still valid under Strict) and depth 5 (blocked under Strict).
		expect(
			mgr.execute('s1', 'p', createCueEvent('time.heartbeat', 'root-run', {}), 'root-run')
		).toBe(true);
		expect(
			mgr.execute(
				's1',
				'p',
				createCueEvent('agent.completed', 'hop-depth-2', {}),
				'hop-depth-2',
				undefined,
				2
			)
		).toBe(true);
		expect(
			mgr.execute(
				's1',
				'p',
				createCueEvent('agent.completed', 'hop-depth-5', {}),
				'hop-depth-5',
				undefined,
				5
			)
		).toBe(true);

		// Tighten preset to Strict (max_chain_depth = 5) before draining the queue.
		preset = getCueBoundaryPresetConfig('strict');
		finishFirst();
		await mgr.whenIdle();

		expect(started).toEqual(['root-run', 'hop-depth-2']);
		expect(onLog).toHaveBeenCalledWith('error', expect.stringContaining('Max chain depth (5)'));

		// Direct fan-in dispatch at depth 5 under Strict is also blocked, unless owner explicitly overrides max_chain_depth.
		expect(
			mgr.execute(
				's1',
				'p',
				createCueEvent('agent.completed', 'fan-in-depth-5', {}),
				'fan-in-depth-5',
				undefined,
				5
			)
		).toBe(false);

		liveSettings = { max_concurrent: 1, queue_size: 10, max_chain_depth: 8 };
		expect(
			mgr.execute(
				's1',
				'p',
				createCueEvent('agent.completed', 'fan-in-override', {}),
				'fan-in-override',
				undefined,
				5
			)
		).toBe(true);
		await mgr.whenIdle();
		expect(started).toEqual(['root-run', 'hop-depth-2', 'fan-in-override']);
	});
});
