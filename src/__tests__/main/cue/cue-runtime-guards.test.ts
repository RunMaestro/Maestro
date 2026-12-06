/**
 * Unit tests for CB-03-02 (PR-2B): runtime runaway/cost/rate/file-watcher guards,
 * outbound notify webhook SSRF + DNS IP pinning, and fan-in/filter/manual-trigger/poller fixes
 * (F-05, F-10, F-12, F-14, F-15, F-16, PM-08).
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CueRuntimeGuards } from '../../../main/cue/policy/cue-runtime-guards';
import { createCueRunManager, type CueRunManagerDeps } from '../../../main/cue/cue-run-manager';
import { extractRunBudgetContribution } from '../../../main/cue/stats/cue-token-accessor';
import {
	detectCueSubscriptionCycles,
	validateCueConfigDocument,
} from '../../../main/cue/config/cue-config-validator';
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
import { createMockSession, createMockDeps } from './cue-test-helpers';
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
